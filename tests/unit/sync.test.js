/**
 * Tests unitaires - sync.js
 *
 * Simule deux PC partageant le meme coffre via un dossier cloud et verifie
 * que la fusion converge sans perdre ni ressusciter de donnees.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, copyFileSync, writeFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let Database, mergeVaults, detectConflictCopies, openSnapshot
let dirs = []
let conns = []

beforeEach(async () => {
  vi.resetModules()
  Database = (await import('better-sqlite3')).default
  const sync = await import('../../src/main/sync.js')
  mergeVaults = sync.mergeVaults
  detectConflictCopies = sync.detectConflictCopies
  openSnapshot = sync.openSnapshot
})

afterEach(() => {
  for (const c of conns) {
    try {
      c.close()
    } catch {
      /* deja fermee */
    }
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  conns = []
  dirs = []
})

/** Ouvre une base avec le schema complet de RootPass (via database.js). */
async function makeVault(salt = 'salt-A') {
  const dir = mkdtempSync(join(tmpdir(), 'rootpass-sync-'))
  dirs.push(dir)
  vi.resetModules()
  const { openDatabase } = await import('../../src/main/database.js')
  const db = openDatabase(join(dir, 'vault_V2.db'))
  db.prepare(
    'INSERT INTO master_check (id, salt, canary, iterations, key_changed_at) VALUES (1, ?, ?, 1, ?)'
  ).run(salt, 'canary', '2026-01-01T00:00:00.000Z')
  conns.push(db)
  return db
}

function addAccount(db, id, title, updatedAt) {
  db.prepare(
    `INSERT INTO accounts (id, title, password, created_at, updated_at) VALUES (?, ?, 'pw', ?, ?)`
  ).run(id, title, updatedAt ?? '2026-01-01T00:00:00.000Z', updatedAt ?? null)
}

const titles = (db) => db.prepare('SELECT title FROM accounts ORDER BY title').pluck().all()

describe('schema de sync', () => {
  it('renseigne updated_at automatiquement a l insertion et a la modification', async () => {
    const db = await makeVault()
    db.prepare(
      `INSERT INTO accounts (id, title, password, created_at) VALUES ('a', 't', 'p', 'x')`
    ).run()
    const first = db.prepare(`SELECT updated_at FROM accounts WHERE id='a'`).pluck().get()
    expect(first).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    db.prepare(`UPDATE accounts SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id='a'`).run()
    db.prepare(`UPDATE accounts SET title = 'nouveau' WHERE id='a'`).run()
    const after = db.prepare(`SELECT updated_at FROM accounts WHERE id='a'`).pluck().get()
    expect(after > '2000-01-01T00:00:00.000Z').toBe(true)
  })

  it('enregistre une tombstone a la suppression', async () => {
    const db = await makeVault()
    addAccount(db, 'a', 't')
    db.prepare(`DELETE FROM accounts WHERE id='a'`).run()
    const tomb = db.prepare(`SELECT * FROM tombstones WHERE id='a'`).get()
    expect(tomb.kind).toBe('account')
  })
})

describe('mergeVaults', () => {
  it('ajoute les comptes crees sur l autre PC', async () => {
    const pcA = await makeVault()
    const pcB = await makeVault()
    addAccount(pcA, '1', 'Netflix')
    addAccount(pcB, '2', 'GitHub')

    const res = mergeVaults(pcA, pcB)
    expect(res).toEqual({ status: 'merged', localChanged: true, remoteBehind: true })
    expect(titles(pcA)).toEqual(['GitHub', 'Netflix'])
  })

  it('garde la modification la plus recente', async () => {
    const pcA = await makeVault()
    const pcB = await makeVault()
    addAccount(pcA, '1', 'ancien', '2026-01-01T00:00:00.000Z')
    addAccount(pcB, '1', 'recent', '2026-02-01T00:00:00.000Z')

    mergeVaults(pcA, pcB)
    expect(titles(pcA)).toEqual(['recent'])

    const res = mergeVaults(pcB, pcA)
    expect(res.localChanged).toBe(false)
    expect(titles(pcB)).toEqual(['recent'])
  })

  it('propage une suppression sans la ressusciter', async () => {
    const pcA = await makeVault()
    const pcB = await makeVault()
    addAccount(pcA, '1', 'Netflix')
    addAccount(pcB, '1', 'Netflix')

    pcB.prepare(`DELETE FROM accounts WHERE id='1'`).run()

    // A recoit la suppression de B
    mergeVaults(pcA, pcB)
    expect(titles(pcA)).toEqual([])

    // B ne recupere pas le compte depuis une ancienne copie de A
    const stale = await makeVault()
    addAccount(stale, '1', 'Netflix', '2026-01-01T00:00:00.000Z')
    const res = mergeVaults(pcB, stale)
    expect(titles(pcB)).toEqual([])
    expect(res.remoteBehind).toBe(true)
  })

  it('une modification posterieure a la suppression l emporte', async () => {
    const pcA = await makeVault()
    const pcB = await makeVault()
    addAccount(pcA, '1', 'modifie', '2099-01-01T00:00:00.000Z')
    addAccount(pcB, '1', 'Netflix')
    pcB.prepare(`DELETE FROM accounts WHERE id='1'`).run()

    mergeVaults(pcA, pcB)
    expect(titles(pcA)).toEqual(['modifie'])
  })

  it('converge : deux fusions croisees donnent le meme contenu', async () => {
    const pcA = await makeVault()
    const pcB = await makeVault()
    addAccount(pcA, '1', 'A1')
    addAccount(pcA, '2', 'A2')
    addAccount(pcB, '3', 'B3')
    pcA.prepare(`DELETE FROM accounts WHERE id='2'`).run()

    mergeVaults(pcA, pcB)
    mergeVaults(pcB, pcA)
    expect(titles(pcA)).toEqual(titles(pcB))
    expect(mergeVaults(pcA, pcB)).toEqual({
      status: 'merged',
      localChanged: false,
      remoteBehind: false
    })
  })

  it('fusionne aussi les dossiers', async () => {
    const pcA = await makeVault()
    const pcB = await makeVault()
    pcB.prepare(`INSERT INTO folders (id, name, created_at) VALUES ('f', 'Perso', 'x')`).run()
    mergeVaults(pcA, pcB)
    expect(pcA.prepare('SELECT name FROM folders').pluck().all()).toEqual(['Perso'])
  })

  it('accepte un coffre distant d une ancienne version (sans updated_at ni tombstones)', async () => {
    const pcA = await makeVault()
    const dir = mkdtempSync(join(tmpdir(), 'rootpass-old-'))
    dirs.push(dir)
    const old = new Database(join(dir, 'old.db'))
    conns.push(old)
    old.exec(`
      CREATE TABLE master_check (id INTEGER PRIMARY KEY, salt TEXT, canary TEXT);
      INSERT INTO master_check VALUES (1, 'salt-A', 'c');
      CREATE TABLE accounts (id TEXT PRIMARY KEY, title TEXT, password TEXT, created_at TEXT);
      INSERT INTO accounts VALUES ('9', 'Ancien', 'pw', '2025-01-01T00:00:00.000Z');
    `)
    const res = mergeVaults(pcA, old)
    expect(res.status).toBe('merged')
    expect(titles(pcA)).toEqual(['Ancien'])
  })

  it('mot de passe maitre change sur l autre PC -> adopter le distant', async () => {
    const pcA = await makeVault('salt-A')
    const pcB = await makeVault('salt-B')
    pcB.prepare(`UPDATE master_check SET key_changed_at = '2026-06-01T00:00:00.000Z'`).run()
    expect(mergeVaults(pcA, pcB)).toEqual({ status: 'adopt-remote' })
    expect(mergeVaults(pcB, pcA)).toEqual({ status: 'overwrite-remote' })
  })

  it('coffre local vierge -> adopter le distant', async () => {
    const pcB = await makeVault()
    const dir = mkdtempSync(join(tmpdir(), 'rootpass-empty-'))
    dirs.push(dir)
    vi.resetModules()
    const { openDatabase } = await import('../../src/main/database.js')
    const empty = openDatabase(join(dir, 'vault_V2.db'))
    conns.push(empty)
    expect(mergeVaults(empty, pcB)).toEqual({ status: 'adopt-remote' })
  })
})

describe('fichiers', () => {
  it('detecte les copies de conflit OneDrive / Dropbox / Google Drive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rootpass-conf-'))
    dirs.push(dir)
    for (const f of [
      'vault_V2.db',
      'vault_V2-DESKTOP-PC.db',
      'vault_V2 (1).db',
      'vault_V2 (conflicted copy 2026-01-01).db',
      'vault_V2.db.rootpass-tmp',
      'autre.db'
    ]) {
      writeFileSync(join(dir, f), '')
    }
    expect(detectConflictCopies(dir).sort()).toEqual(
      [
        'vault_V2 (1).db',
        'vault_V2 (conflicted copy 2026-01-01).db',
        'vault_V2-DESKTOP-PC.db'
      ].sort()
    )
  })

  it('openSnapshot refuse un fichier corrompu et ne laisse pas de fichier temporaire', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rootpass-bad-'))
    dirs.push(dir)
    const bad = join(dir, 'vault_V2.db')
    writeFileSync(bad, 'pas une base sqlite '.repeat(200))
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith('rootpass-snapshot')).length
    expect(() => openSnapshot(bad)).toThrow()
    const after = readdirSync(tmpdir()).filter((f) => f.startsWith('rootpass-snapshot')).length
    expect(after).toBe(before)
  })

  it('openSnapshot lit un coffre valide sans verrouiller l original', async () => {
    const db = await makeVault()
    addAccount(db, '1', 'Netflix')
    const src = db.name
    const dir = mkdtempSync(join(tmpdir(), 'rootpass-snap-'))
    dirs.push(dir)
    const copy = join(dir, 'vault_V2.db')
    copyFileSync(src, copy)
    const snap = openSnapshot(copy)
    expect(titles(snap.db)).toEqual(['Netflix'])
    // L'original peut etre remplace pendant que le snapshot est ouvert
    rmSync(copy)
    expect(existsSync(copy)).toBe(false)
    snap.close()
  })
})
