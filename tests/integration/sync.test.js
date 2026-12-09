/**
 * Tests integration - moteur de synchronisation (sync.js)
 *
 * "PC A" = l'application (modules RootPass, copie locale dans ROOTPASS_TEST_DIR).
 * "PC B" = un autre PC, simule en ecrivant directement dans le fichier du dossier
 * cloud, comme le ferait le client OneDrive / Google Drive apres une sync.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, copyFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'

let root, cloud, mods, previousTestDir

async function loadModules() {
  vi.resetModules()
  const db = await import('../../src/main/database.js')
  const auth = await import('../../src/main/auth.js')
  const accounts = await import('../../src/main/accounts.js')
  const sync = await import('../../src/main/sync.js')
  return { db, auth, accounts, sync }
}

/** Ouvre le fichier cloud comme le ferait l'autre PC, applique `fn`, referme. */
function onOtherPc(fn) {
  const remote = new Database(join(cloud, 'vault_V2.db'))
  try {
    return fn(remote)
  } finally {
    remote.close()
  }
}

const remoteIds = () =>
  onOtherPc((r) => r.prepare('SELECT id FROM accounts ORDER BY id').pluck().all())

beforeEach(async () => {
  previousTestDir = process.env.ROOTPASS_TEST_DIR
  root = mkdtempSync(join(tmpdir(), 'rootpass-it-'))
  cloud = mkdtempSync(join(tmpdir(), 'rootpass-cloud-'))
  process.env.ROOTPASS_TEST_DIR = root
  mods = await loadModules()

  // PC A : coffre local initialise avec un compte
  mods.db.openDatabase(join(root, 'vault_V2.db'))
  mods.auth.setupMasterPassword('maitre')
  await mods.auth.verifyMasterPassword('maitre')
  mods.accounts.addAccount({ title: 'Netflix', password: 'pw' })
})

afterEach(() => {
  mods.sync.stopSync()
  mods.auth.lockVault()
  mods.db.closeDatabase()
  rmSync(root, { recursive: true, force: true })
  rmSync(cloud, { recursive: true, force: true })
  if (previousTestDir === undefined) delete process.env.ROOTPASS_TEST_DIR
  else process.env.ROOTPASS_TEST_DIR = previousTestDir
})

describe('synchronisation via un dossier cloud', () => {
  it('publie le coffre local dans un dossier cloud vide', async () => {
    mods.sync.startSync(cloud, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()

    expect(existsSync(join(cloud, 'vault_V2.db'))).toBe(true)
    expect(remoteIds()).toHaveLength(1)
    expect(mods.sync.getSyncStatus().state).toBe('ok')
  })

  it('recupere un compte ajoute sur l autre PC, et lui envoie les siens', async () => {
    mods.sync.startSync(cloud, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()

    let changed = 0
    mods.sync.setSyncHooks({ onDataChanged: () => changed++ })

    // PC B ajoute un compte (copie d'une ligne chiffree avec la meme cle)
    onOtherPc((r) => {
      const row = r.prepare('SELECT * FROM accounts LIMIT 1').get()
      r.prepare(
        `INSERT INTO accounts (id, title, password, created_at) VALUES ('from-pc-b', ?, ?, ?)`
      ).run(row.title, row.password, new Date().toISOString())
    })
    // PC A ajoute un compte en parallele
    mods.accounts.addAccount({ title: 'GitHub', password: 'pw2' })

    await mods.sync.syncNow()

    const local = mods.accounts.getAllAccounts()
    expect(local.map((a) => a.id)).toContain('from-pc-b')
    expect(local).toHaveLength(3)
    expect(remoteIds()).toHaveLength(3)
    expect(changed).toBe(1)
  })

  it('applique une suppression faite sur l autre PC', async () => {
    mods.sync.startSync(cloud, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()

    onOtherPc((r) => r.prepare('DELETE FROM accounts').run())
    await mods.sync.syncNow()

    expect(mods.accounts.getAllAccounts()).toHaveLength(0)
  })

  it('fusionne puis supprime une copie de conflit du client cloud', async () => {
    mods.sync.startSync(cloud, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()

    // Le client cloud a cree une copie de conflit contenant un compte en plus
    const conflict = join(cloud, 'vault_V2-AUTRE-PC.db')
    copyFileSync(join(cloud, 'vault_V2.db'), conflict)
    const c = new Database(conflict)
    const row = c.prepare('SELECT * FROM accounts LIMIT 1').get()
    c.prepare(
      `INSERT INTO accounts (id, title, password, created_at) VALUES ('conflit', ?, ?, ?)`
    ).run(row.title, row.password, new Date().toISOString())
    c.close()

    await mods.sync.syncNow()

    expect(existsSync(conflict)).toBe(false)
    expect(mods.accounts.getAllAccounts().map((a) => a.id)).toContain('conflit')
    expect(remoteIds()).toContain('conflit')
    // une sauvegarde de la copie de conflit est conservee
    expect(readdirSync(join(root, 'sync-backups')).some((f) => f.startsWith('conflict-'))).toBe(
      true
    )
  })

  it('nouveau PC : initialise la copie locale depuis le dossier cloud', async () => {
    mods.sync.startSync(cloud, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()
    mods.sync.stopSync()
    mods.auth.lockVault()

    // Simule un PC vierge
    mods.db.closeDatabase()
    rmSync(join(root, 'sync'), { recursive: true, force: true })
    mods = await loadModules()
    mods.sync.startSync(cloud, { resetCache: true })

    expect(mods.auth.isVaultInitialized()).toBe(true)
    expect(await mods.auth.verifyMasterPassword('maitre')).toBe(true)
    expect(mods.accounts.getAllAccounts()).toHaveLength(1)
  })

  it('refuse de demarrer sans copie locale ni coffre distant (pas de coffre vide)', () => {
    expect(() => mods.sync.startSync(cloud, { resetCache: true })).toThrow('no_vault_source')
  })

  it('mot de passe maitre change sur l autre PC : adopte le coffre distant et verrouille', async () => {
    mods.sync.startSync(cloud, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()

    let replaced = 0
    mods.sync.setSyncHooks({ onVaultReplaced: () => replaced++ })

    onOtherPc((r) =>
      r
        .prepare(`UPDATE master_check SET salt = 'autre-sel', key_changed_at = ?`)
        .run(new Date(Date.now() + 1000).toISOString())
    )
    await mods.sync.syncNow()

    expect(replaced).toBe(1)
    expect(mods.auth.isVaultUnlocked()).toBe(false)
    expect(mods.db.getDb().prepare('SELECT salt FROM master_check').pluck().get()).toBe('autre-sel')
  })

  it('dossier indisponible (cle USB retiree) : passe hors ligne sans erreur', async () => {
    const usb = mkdtempSync(join(tmpdir(), 'rootpass-usb-'))
    mods.sync.startSync(usb, { seedFrom: join(root, 'vault_V2.db'), resetCache: true })
    await mods.sync.syncNow()
    rmSync(usb, { recursive: true, force: true })

    mods.accounts.addAccount({ title: 'Hors ligne', password: 'pw' })
    const status = await mods.sync.syncNow()
    expect(status.state).toBe('offline')
    expect(mods.accounts.getAllAccounts()).toHaveLength(2)
  })
})
