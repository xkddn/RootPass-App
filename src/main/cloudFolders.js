/**
 * Detection des dossiers synchronises installes sur la machine
 * (OneDrive, Google Drive, Dropbox, iCloud Drive), pour proposer une
 * synchronisation en un clic. Chaque entree pointe vers un sous-dossier
 * "RootPass" du dossier cloud.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const APP_SUBFOLDER = 'RootPass'
const VAULT_FILENAME = 'vault_V2.db'

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'))
  } catch {
    return null
  }
}

function dropboxRoots(env, home) {
  const roots = []
  for (const base of [env.APPDATA, env.LOCALAPPDATA, path.join(home, '.dropbox')]) {
    if (!base) continue
    const info = readJson(path.join(base, base.endsWith('.dropbox') ? '' : 'Dropbox', 'info.json'))
    if (info?.personal?.path) roots.push({ label: 'Dropbox', base: info.personal.path })
    if (info?.business?.path) roots.push({ label: 'Dropbox (pro)', base: info.business.path })
  }
  roots.push({ label: 'Dropbox', base: path.join(home, 'Dropbox') })
  return roots
}

function windowsCandidates(env, home) {
  const out = []
  if (env.OneDriveConsumer)
    out.push({ provider: 'onedrive', label: 'OneDrive', base: env.OneDriveConsumer })
  if (env.OneDriveCommercial)
    out.push({ provider: 'onedrive', label: 'OneDrive (pro)', base: env.OneDriveCommercial })
  if (env.OneDrive) out.push({ provider: 'onedrive', label: 'OneDrive', base: env.OneDrive })
  out.push({ provider: 'onedrive', label: 'OneDrive', base: path.join(home, 'OneDrive') })

  // Google Drive pour ordinateur monte un lecteur virtuel (G:\Mon Drive par defaut)
  for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const name of ['Mon Drive', 'My Drive']) {
      out.push({ provider: 'gdrive', label: 'Google Drive', base: `${letter}:\\${name}` })
    }
  }
  for (const name of ['Google Drive', 'My Drive', 'Mon Drive']) {
    out.push({ provider: 'gdrive', label: 'Google Drive', base: path.join(home, name) })
  }

  for (const d of dropboxRoots(env, home)) out.push({ provider: 'dropbox', ...d })
  out.push({ provider: 'icloud', label: 'iCloud Drive', base: path.join(home, 'iCloudDrive') })
  return out
}

function macCandidates(env, home) {
  const out = []
  const cloudStorage = path.join(home, 'Library', 'CloudStorage')
  let entries = []
  try {
    entries = fs.readdirSync(cloudStorage)
  } catch {}
  for (const e of entries) {
    const full = path.join(cloudStorage, e)
    if (e.startsWith('OneDrive')) {
      out.push({
        provider: 'onedrive',
        label: e.includes('-') ? `OneDrive (${e.split('-').slice(1).join('-')})` : 'OneDrive',
        base: full
      })
    } else if (e.startsWith('GoogleDrive')) {
      for (const name of ['My Drive', 'Mon Drive']) {
        out.push({ provider: 'gdrive', label: 'Google Drive', base: path.join(full, name) })
      }
    } else if (e.startsWith('Dropbox')) {
      out.push({ provider: 'dropbox', label: 'Dropbox', base: full })
    }
  }
  for (const d of dropboxRoots(env, home)) out.push({ provider: 'dropbox', ...d })
  out.push({
    provider: 'icloud',
    label: 'iCloud Drive',
    base: path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')
  })
  return out
}

function linuxCandidates(env, home) {
  return [
    ...dropboxRoots(env, home).map((d) => ({ provider: 'dropbox', ...d })),
    { provider: 'onedrive', label: 'OneDrive', base: path.join(home, 'OneDrive') },
    { provider: 'gdrive', label: 'Google Drive', base: path.join(home, 'GoogleDrive') }
  ]
}

/**
 * @returns {{ provider: string, label: string, folder: string, hasVault: boolean }[]}
 */
export function detectCloudFolders({
  platform = process.platform,
  env = process.env,
  home = os.homedir()
} = {}) {
  const candidates =
    platform === 'win32'
      ? windowsCandidates(env, home)
      : platform === 'darwin'
        ? macCandidates(env, home)
        : linuxCandidates(env, home)

  const seen = new Set()
  const result = []
  for (const c of candidates) {
    if (!c.base || !isDir(c.base)) continue
    const key = path.resolve(c.base).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const folder = path.join(c.base, APP_SUBFOLDER)
    result.push({
      provider: c.provider,
      label: c.label,
      folder,
      hasVault: fs.existsSync(path.join(folder, VAULT_FILENAME))
    })
  }
  return result
}
