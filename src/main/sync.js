/**
 * Synchronisation du coffre via un dossier synchronise (OneDrive, Google Drive,
 * Dropbox, iCloud, cle USB...).
 *
 * Principe :
 * - L'application ne travaille JAMAIS directement sur le fichier du dossier cloud.
 *   Elle utilise une copie locale (userData/sync/vault_V2.db), toujours disponible,
 *   meme hors ligne ou cle USB debranchee.
 * - Le fichier du dossier cloud n'est ouvert que le temps d'une copie : le client
 *   cloud peut donc toujours le remplacer quand un autre PC le modifie.
 * - Quand le fichier distant change, il est FUSIONNE ligne par ligne dans la copie
 *   locale (la modification la plus recente gagne, suppressions comprises), puis le
 *   resultat est republie. Les copies de conflit creees par le client cloud sont
 *   fusionnees puis supprimees : aucun mot de passe n'est perdu.
 *
 * Les valeurs sont fusionnees telles quelles (chiffrees) : aucune cle n'est
 * necessaire, la sync fonctionne aussi coffre verrouille.
 */
import Database from 'better-sqlite3'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getDb, openDatabase, closeDatabase, getDefaultDbPath } from './database.js'
import { lockVault } from './auth.js'

export const VAULT_FILENAME = 'vault_V2.db'
const SYNC_TABLES = [
  ['accounts', 'account'],
  ['folders', 'folder']
]
const POLL_INTERVAL_MS = 3000
const LOCAL_DEBOUNCE_MS = 1500
const FULL_CHECK_INTERVAL_MS = 60_000

// ─── Fusion (pure, testable) ─────────────────────────────────────────────

function tableColumns(db, table) {
  try {
    return new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name)
    )
  } catch {
    return new Set()
  }
}

function rowStamp(row) {
  return row?.updated_at || row?.password_updated_at || row?.created_at || ''
}

function readMaster(db) {
  if (!tableColumns(db, 'master_check').size) return null
  return db.prepare('SELECT * FROM master_check WHERE id = 1').get() ?? null
}

function readAll(db, table) {
  if (!tableColumns(db, table).size) return []
  return db.prepare(`SELECT * FROM ${table}`).all()
}

/**
 * Fusionne `remote` dans `local` (les deux sont des connexions better-sqlite3).
 *
 * @returns {{ status: 'merged', localChanged: boolean, remoteBehind: boolean }
 *   | { status: 'adopt-remote' } | { status: 'overwrite-remote' } | { status: 'remote-empty' }}
 *   - adopt-remote : le distant est un autre coffre (ou le mot de passe maitre y a ete
 *     change plus recemment) -> il faut remplacer le local par le distant
 *   - overwrite-remote : le mot de passe maitre a ete change localement -> publier le local
 */
export function mergeVaults(local, remote) {
  const rm = readMaster(remote)
  if (!rm) return { status: 'remote-empty' }
  const lm = readMaster(local)
  if (!lm) return { status: 'adopt-remote' }

  if (lm.salt !== rm.salt) {
    return (rm.key_changed_at || '') > (lm.key_changed_at || '')
      ? { status: 'adopt-remote' }
      : { status: 'overwrite-remote' }
  }

  let localChanged = false
  let remoteBehind = false

  const run = local.transaction(() => {
    const localTombs = new Map(readAll(local, 'tombstones').map((t) => [t.id, t]))
    const remoteTombs = new Map(readAll(remote, 'tombstones').map((t) => [t.id, t]))
    const upsertTomb = local.prepare(
      'INSERT OR REPLACE INTO tombstones (id, kind, deleted_at) VALUES (?, ?, ?)'
    )

    for (const [table, kind] of SYNC_TABLES) {
      const localCols = tableColumns(local, table)
      const localRows = new Map(readAll(local, table).map((r) => [r.id, r]))
      const remoteRows = new Map(readAll(remote, table).map((r) => [r.id, r]))
      const deleteRow = local.prepare(`DELETE FROM ${table} WHERE id = ?`)

      const writeRow = (row) => {
        const data = { ...row, updated_at: rowStamp(row) }
        const cols = Object.keys(data).filter((c) => localCols.has(c))
        local
          .prepare(
            `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
          )
          .run(...cols.map((c) => data[c]))
      }

      // 1. Suppressions faites sur l'autre PC
      for (const tomb of remoteTombs.values()) {
        if (tomb.kind !== kind) continue
        const lr = localRows.get(tomb.id)
        if (lr && rowStamp(lr) <= tomb.deleted_at && !remoteRows.has(tomb.id)) {
          deleteRow.run(tomb.id)
          localRows.delete(tomb.id)
          localChanged = true
        }
        const lt = localTombs.get(tomb.id)
        if (!lt || lt.deleted_at < tomb.deleted_at) {
          upsertTomb.run(tomb.id, tomb.kind, tomb.deleted_at)
          localTombs.set(tomb.id, tomb)
        }
      }

      // 2. Ajouts / modifications faits sur l'autre PC
      for (const rr of remoteRows.values()) {
        const lr = localRows.get(rr.id)
        if (!lr) {
          const lt = localTombs.get(rr.id)
          if (lt && lt.deleted_at >= rowStamp(rr)) {
            remoteBehind = true // supprime ici, encore present la-bas
          } else {
            writeRow(rr)
            localChanged = true
          }
        } else if (rowStamp(rr) > rowStamp(lr)) {
          writeRow(rr)
          localChanged = true
        } else if (rowStamp(lr) > rowStamp(rr)) {
          remoteBehind = true
        }
      }

      // 3. Lignes presentes uniquement ici
      for (const id of localRows.keys()) {
        if (!remoteRows.has(id)) remoteBehind = true
      }
    }

    for (const lt of localTombs.values()) {
      const rt = remoteTombs.get(lt.id)
      if (!rt || rt.deleted_at < lt.deleted_at) remoteBehind = true
    }
  })
  run()

  return { status: 'merged', localChanged, remoteBehind }
}

// ─── Fichiers ────────────────────────────────────────────────────────────

function fileSignature(p) {
  try {
    const st = fs.statSync(p)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

function tmpFile(tag) {
  return path.join(os.tmpdir(), `rootpass-${tag}-${crypto.randomBytes(6).toString('hex')}.db`)
}

function safeUnlink(p) {
  try {
    fs.unlinkSync(p)
  } catch {}
}

/**
 * Copie un fichier de coffre (potentiellement en cours d'ecriture par le client
 * cloud) vers un fichier temporaire et l'ouvre en lecture seule.
 * Leve une erreur si la copie n'est pas une base SQLite valide.
 */
export function openSnapshot(srcPath) {
  const tmp = tmpFile('snapshot')
  fs.copyFileSync(srcPath, tmp)
  let db
  try {
    db = new Database(tmp, { readonly: true, fileMustExist: true })
    const check = db.prepare('PRAGMA quick_check').pluck().get()
    if (check !== 'ok') throw new Error('corrupt')
  } catch (e) {
    try {
      db?.close()
    } catch {}
    safeUnlink(tmp)
    throw e
  }
  return {
    db,
    path: tmp,
    close() {
      try {
        db.close()
      } catch {}
      safeUnlink(tmp)
    }
  }
}

export function detectConflictCopies(folder) {
  try {
    return fs
      .readdirSync(folder)
      .filter((f) => f.includes('vault_V2') && f.endsWith('.db') && f !== VAULT_FILENAME)
  } catch {
    return []
  }
}

/** Lit le sel du coffre present dans `folder` (null si absent / illisible). */
export function readRemoteSalt(folder) {
  const remotePath = path.join(folder, VAULT_FILENAME)
  if (!fs.existsSync(remotePath)) return null
  const snap = openSnapshot(remotePath)
  try {
    return readMaster(snap.db)?.salt ?? null
  } finally {
    snap.close()
  }
}

// ─── Moteur de synchronisation ───────────────────────────────────────────

const state = {
  folder: null,
  knownRemoteSig: null,
  lastLocalChanges: -1,
  pollTimer: null,
  debounceTimer: null,
  lastFullCheck: 0,
  running: false,
  rerun: false,
  status: { state: 'disabled', lastSync: null, error: null },
  hooks: {}
}

export function getCachePath() {
  return path.join(path.dirname(getDefaultDbPath()), 'sync', VAULT_FILENAME)
}

export function getSyncFolder() {
  return state.folder
}

export function getRemotePath() {
  return state.folder ? path.join(state.folder, VAULT_FILENAME) : null
}

export function getSyncStatus() {
  return { ...state.status, folder: state.folder }
}

function setStatus(patch) {
  state.status = { ...state.status, ...patch }
  state.hooks.onStatus?.(getSyncStatus())
}

function localChangeCount() {
  try {
    return getDb().prepare('SELECT total_changes()').pluck().get()
  } catch {
    return -1
  }
}

function backupDir() {
  return path.join(path.dirname(getDefaultDbPath()), 'sync-backups')
}

/** Garde une copie de securite avant toute operation destructive. */
export function backupVaultFile(src, label) {
  if (!fs.existsSync(src)) return
  fs.mkdirSync(backupDir(), { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  fs.copyFileSync(src, path.join(backupDir(), `${label}-${stamp}.db`))
  // On ne garde que les 10 dernieres
  const files = fs
    .readdirSync(backupDir())
    .filter((f) => f.endsWith('.db'))
    .sort()
  for (const f of files.slice(0, Math.max(0, files.length - 10))) {
    safeUnlink(path.join(backupDir(), f))
  }
}

/** Ecrit la copie locale dans le dossier cloud (ecriture atomique si possible). */
async function publishLocal(expectedRemoteSig) {
  const remotePath = getRemotePath()
  const tmpLocal = tmpFile('publish')
  try {
    await getDb().backup(tmpLocal)
    // Le distant a change pendant la fusion : on recommencera, sans l'ecraser.
    if (expectedRemoteSig !== undefined && fileSignature(remotePath) !== expectedRemoteSig) {
      return false
    }
    const staging = `${remotePath}.rootpass-tmp`
    fs.copyFileSync(tmpLocal, staging)
    try {
      fs.renameSync(staging, remotePath)
    } catch {
      safeUnlink(staging)
      fs.copyFileSync(tmpLocal, remotePath)
    }
    state.knownRemoteSig = fileSignature(remotePath)
    return true
  } finally {
    safeUnlink(tmpLocal)
  }
}

/** Remplace la copie locale par le coffre distant (autre coffre / mdp maitre change). */
function adoptRemote(snapshotPath) {
  const cache = getCachePath()
  backupVaultFile(cache, 'before-adopt')
  closeDatabase()
  fs.copyFileSync(snapshotPath, cache)
  openDatabase(cache)
  lockVault()
  state.hooks.onVaultReplaced?.()
}

async function syncOnce() {
  const folder = state.folder
  if (!folder) return
  const remotePath = getRemotePath()

  if (!fs.existsSync(folder)) {
    setStatus({ state: 'offline', error: 'folder_missing' })
    return
  }

  const remoteSig = fileSignature(remotePath)
  const localDirty = localChangeCount() !== state.lastLocalChanges
  const remoteChanged = remoteSig !== state.knownRemoteSig
  const conflicts = detectConflictCopies(folder)
  const fullCheckDue = Date.now() - state.lastFullCheck > FULL_CHECK_INTERVAL_MS

  if (!localDirty && !remoteChanged && !conflicts.length && !fullCheckDue) return
  state.lastFullCheck = Date.now()

  setStatus({ state: 'syncing' })
  let needPublish = !remoteSig || localDirty
  let dataChanged = false

  if (remoteSig && (remoteChanged || fullCheckDue)) {
    const snap = openSnapshot(remotePath)
    try {
      const res = mergeVaults(getDb(), snap.db)
      if (res.status === 'adopt-remote') {
        adoptRemote(snap.path)
        state.knownRemoteSig = remoteSig
        state.lastLocalChanges = localChangeCount()
        setStatus({ state: 'ok', lastSync: new Date().toISOString(), error: null })
        return
      }
      if (res.status === 'overwrite-remote' || res.status === 'remote-empty') {
        backupVaultFile(remotePath, 'remote-before-overwrite')
        needPublish = true
      } else {
        dataChanged ||= res.localChanged
        needPublish ||= res.remoteBehind
      }
    } finally {
      snap.close()
    }
  }

  // Copies de conflit creees par le client cloud : on les fusionne puis on les supprime.
  for (const name of conflicts) {
    const p = path.join(folder, name)
    let snap
    try {
      snap = openSnapshot(p)
    } catch {
      continue // en cours de telechargement, on reessaiera
    }
    try {
      const res = mergeVaults(getDb(), snap.db)
      if (res.status !== 'merged') continue // autre coffre : on laisse l'utilisateur decider
      dataChanged ||= res.localChanged
      needPublish = true
    } finally {
      snap.close()
    }
    backupVaultFile(p, 'conflict')
    safeUnlink(p)
  }

  if (dataChanged) state.hooks.onDataChanged?.()

  if (needPublish) {
    const published = await publishLocal(remoteSig ?? null)
    if (!published) {
      state.rerun = true
      return
    }
  } else if (remoteSig) {
    state.knownRemoteSig = remoteSig
  }

  state.lastLocalChanges = localChangeCount()
  setStatus({ state: 'ok', lastSync: new Date().toISOString(), error: null })
}

/** Lance une synchronisation (sans jamais en executer deux en parallele). */
export async function syncNow() {
  if (!state.folder) return getSyncStatus()
  if (state.running) {
    state.rerun = true
    return getSyncStatus()
  }
  state.running = true
  try {
    do {
      state.rerun = false
      try {
        await syncOnce()
      } catch (e) {
        // Fichier en cours d'ecriture par le client cloud, verrouille, etc. : on reessaie au prochain tour.
        console.error('Sync RootPass echouee :', e)
        setStatus({ state: 'error', error: e?.code || e?.message || 'unknown' })
      }
    } while (state.rerun)
  } finally {
    state.running = false
  }
  return getSyncStatus()
}

/** A appeler apres une modification locale : publie rapidement. */
export function notifyLocalChange() {
  if (!state.folder) return
  clearTimeout(state.debounceTimer)
  state.debounceTimer = setTimeout(syncNow, LOCAL_DEBOUNCE_MS)
}

function tick() {
  if (!state.folder) return
  const dirty = localChangeCount() !== state.lastLocalChanges
  if (dirty) return notifyLocalChange()
  syncNow()
}

export function setSyncHooks(hooks) {
  state.hooks = hooks || {}
}

/**
 * Active la synchronisation sur `folder`.
 * @param {string} folder dossier synchronise
 * @param {{ seedFrom?: string }} opts
 *   seedFrom : coffre local a utiliser pour initialiser la copie locale si elle
 *   n'existe pas encore (sinon la copie est initialisee depuis le distant).
 */
export function startSync(folder, { seedFrom, resetCache = false } = {}) {
  stopSync()
  const cache = getCachePath()
  const remotePath = path.join(folder, VAULT_FILENAME)
  fs.mkdirSync(path.dirname(cache), { recursive: true })

  if (resetCache || !fs.existsSync(cache)) {
    closeDatabase()
    if (seedFrom && fs.existsSync(seedFrom)) {
      fs.copyFileSync(seedFrom, cache)
    } else if (fs.existsSync(remotePath)) {
      const snap = openSnapshot(remotePath)
      try {
        fs.copyFileSync(snap.path, cache)
      } finally {
        snap.close()
      }
    }
  }
  // Ni copie locale ni coffre distant : surtout ne pas creer un coffre vide
  // (il ecraserait le vrai coffre a la prochaine sync).
  if (!fs.existsSync(cache)) throw new Error('no_vault_source')

  openDatabase(cache)
  state.folder = folder
  state.knownRemoteSig = null // force une fusion initiale
  state.lastLocalChanges = localChangeCount()
  state.lastFullCheck = 0
  setStatus({ state: 'syncing', error: null })
  state.pollTimer = setInterval(tick, POLL_INTERVAL_MS)
  return cache
}

export function stopSync() {
  clearInterval(state.pollTimer)
  clearTimeout(state.debounceTimer)
  state.pollTimer = null
  state.debounceTimer = null
  state.folder = null
  state.knownRemoteSig = null
  setStatus({ state: 'disabled', error: null })
}

/** Derniere publication avant de quitter (best effort). */
export async function flushSync() {
  if (!state.folder) return
  clearTimeout(state.debounceTimer)
  await syncNow()
}
