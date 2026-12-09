/**
 * Tests unitaires - cloudFolders.js
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { detectCloudFolders } from '../../src/main/cloudFolders.js'

let home

afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true })
  home = null
})

describe('detectCloudFolders', () => {
  it('trouve OneDrive via la variable d environnement Windows et signale un coffre existant', () => {
    home = mkdtempSync(join(tmpdir(), 'rootpass-home-'))
    const oneDrive = join(home, 'OneDrive - Perso')
    mkdirSync(join(oneDrive, 'RootPass'), { recursive: true })
    writeFileSync(join(oneDrive, 'RootPass', 'vault_V2.db'), '')

    const res = detectCloudFolders({
      platform: 'win32',
      env: { OneDrive: oneDrive },
      home
    })
    const od = res.find((r) => r.provider === 'onedrive')
    expect(od).toEqual({
      provider: 'onedrive',
      label: 'OneDrive',
      folder: join(oneDrive, 'RootPass'),
      hasVault: true
    })
  })

  it('ne propose pas deux fois le meme dossier', () => {
    home = mkdtempSync(join(tmpdir(), 'rootpass-home-'))
    const oneDrive = join(home, 'OneDrive')
    mkdirSync(oneDrive)
    const res = detectCloudFolders({
      platform: 'win32',
      env: { OneDrive: oneDrive, OneDriveConsumer: oneDrive },
      home
    })
    expect(res.filter((r) => r.provider === 'onedrive')).toHaveLength(1)
  })

  it('trouve Dropbox via info.json et ignore les dossiers absents', () => {
    home = mkdtempSync(join(tmpdir(), 'rootpass-home-'))
    const appData = join(home, 'AppData')
    const dropbox = join(home, 'MaDropbox')
    mkdirSync(join(appData, 'Dropbox'), { recursive: true })
    mkdirSync(dropbox)
    writeFileSync(
      join(appData, 'Dropbox', 'info.json'),
      JSON.stringify({ personal: { path: dropbox } })
    )
    const res = detectCloudFolders({ platform: 'linux', env: { APPDATA: appData }, home })
    expect(res.map((r) => r.provider)).toEqual(['dropbox'])
    expect(res[0].folder).toBe(join(dropbox, 'RootPass'))
    expect(res[0].hasVault).toBe(false)
  })

  it('macOS : detecte OneDrive et Google Drive dans ~/Library/CloudStorage', () => {
    home = mkdtempSync(join(tmpdir(), 'rootpass-home-'))
    const cs = join(home, 'Library', 'CloudStorage')
    mkdirSync(join(cs, 'OneDrive-Personnel'), { recursive: true })
    mkdirSync(join(cs, 'GoogleDrive-moi@example.com', 'My Drive'), { recursive: true })
    const res = detectCloudFolders({ platform: 'darwin', env: {}, home })
    expect(res.map((r) => r.provider).sort()).toEqual(['gdrive', 'onedrive'])
  })
})
