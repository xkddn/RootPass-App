import Database from 'better-sqlite3'
import path from 'path'
import { app } from 'electron'

const DB_FILENAME = 'vault_V2.db'

let db = null
let currentDbPath = null

export function getDefaultDbPath() {
  if (process.env.ROOTPASS_TEST_DIR) return path.join(process.env.ROOTPASS_TEST_DIR, DB_FILENAME)
  return path.join(app.getPath('userData'), DB_FILENAME)
}

function applySchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS master_check (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      salt TEXT NOT NULL,
      canary TEXT NOT NULL
    );
  `)
  database.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT,
      login TEXT,
      password TEXT NOT NULL,
      category TEXT,
      is_favorite INTEGER DEFAULT 0,
      custom_fields TEXT,
      created_at TEXT NOT NULL
    );
  `)
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN is_favorite INTEGER DEFAULT 0`)
  } catch {}
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN custom_fields TEXT`)
  } catch {}
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN password_updated_at TEXT`)
  } catch {}
  try {
    database.exec(
      `UPDATE accounts SET password_updated_at = created_at WHERE password_updated_at IS NULL`
    )
  } catch {}
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN totp_secret TEXT`)
  } catch {}
  try {
    database.exec(`ALTER TABLE master_check ADD COLUMN iterations INTEGER`)
  } catch {}

  database.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id TEXT,
      created_at TEXT NOT NULL
    );
  `)
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN tags TEXT`)
  } catch {}
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN folder_id TEXT`)
  } catch {}
  try {
    database.exec(`ALTER TABLE folders ADD COLUMN sort_order INTEGER DEFAULT 0`)
  } catch {}
  try {
    database.exec(`ALTER TABLE master_check ADD COLUMN hint TEXT`)
  } catch {}
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN entry_type TEXT DEFAULT 'login'`)
  } catch {}
  try {
    database.exec(`ALTER TABLE accounts ADD COLUMN notes TEXT`)
  } catch {}

  applySyncSchema(database)
}

// Horodatage ISO identique a Date#toISOString() -> comparable en tant que texte.
const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

/**
 * Metadonnees necessaires a la synchronisation multi-PC :
 * - updated_at sur chaque ligne (maintenu par trigger, aucun code metier a modifier)
 * - tombstones : trace des suppressions, pour qu'un compte supprime sur un PC
 *   ne reapparaisse pas depuis l'autre
 * - key_changed_at : date du dernier changement de mot de passe maitre
 */
function applySyncSchema(database) {
  for (const table of ['accounts', 'folders']) {
    try {
      database.exec(`ALTER TABLE ${table} ADD COLUMN updated_at TEXT`)
    } catch {}
  }
  try {
    database.exec(`ALTER TABLE master_check ADD COLUMN key_changed_at TEXT`)
  } catch {}

  database.exec(`
    CREATE TABLE IF NOT EXISTS tombstones (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    );
  `)

  database.exec(`
    UPDATE accounts SET updated_at = COALESCE(password_updated_at, created_at) WHERE updated_at IS NULL;
    UPDATE folders SET updated_at = created_at WHERE updated_at IS NULL;
  `)

  for (const [table, kind] of [
    ['accounts', 'account'],
    ['folders', 'folder']
  ]) {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_sync_insert AFTER INSERT ON ${table}
      WHEN NEW.updated_at IS NULL
      BEGIN
        UPDATE ${table} SET updated_at = ${NOW_SQL} WHERE id = NEW.id;
      END;

      CREATE TRIGGER IF NOT EXISTS ${table}_sync_update AFTER UPDATE ON ${table}
      WHEN NEW.updated_at IS OLD.updated_at
      BEGIN
        UPDATE ${table} SET updated_at = ${NOW_SQL} WHERE id = NEW.id;
      END;

      CREATE TRIGGER IF NOT EXISTS ${table}_sync_delete AFTER DELETE ON ${table}
      BEGIN
        INSERT OR REPLACE INTO tombstones (id, kind, deleted_at) VALUES (OLD.id, '${kind}', ${NOW_SQL});
      END;
    `)
  }
}

export function openDatabase(dbPath) {
  if (db) {
    try {
      db.close()
    } catch {}
    db = null
  }
  currentDbPath = dbPath ?? getDefaultDbPath()
  db = new Database(currentDbPath)
  db.pragma('journal_mode = DELETE')
  db.pragma('busy_timeout = 5000')
  applySchema(db)
  return db
}

export function getDb() {
  if (!db) openDatabase(getDefaultDbPath())
  return db
}

export function getCurrentDbPath() {
  return currentDbPath ?? getDefaultDbPath()
}

export function closeDatabase() {
  if (db) {
    try {
      db.close()
    } catch {}
    db = null
    currentDbPath = null
  }
}
