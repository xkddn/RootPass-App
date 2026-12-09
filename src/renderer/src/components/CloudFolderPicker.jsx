import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Cloud, FolderOpen, RefreshCw, CheckCircle2 } from 'lucide-react'

const FOCUS_RING = 'outline-none focus-visible:ring-2 focus-visible:ring-(--hd-accent)'

/**
 * Liste les dossiers cloud detectes (OneDrive, Google Drive, Dropbox, iCloud)
 * pour activer la synchronisation en un clic, plus un choix de dossier manuel.
 *
 * @param {{ onPick: (folder: string) => void, busy?: boolean, currentFolder?: string | null }} props
 */
function CloudFolderPicker({ onPick, busy = false, currentFolder = null }) {
  const { t } = useTranslation()
  const [clouds, setClouds] = useState(null)

  useEffect(() => {
    window.api
      .detectCloudFolders()
      .then(setClouds)
      .catch(() => setClouds([]))
  }, [])

  const handleOther = async () => {
    const folder = await window.api.selectVaultFolder()
    if (folder) onPick(folder)
  }

  const norm = (p) => (p || '').replace(/[\\/]+$/, '').toLowerCase()

  return (
    <div className="space-y-2">
      {clouds === null && (
        <div className="flex items-center gap-2 px-1 text-[13px] text-(--hd-mute)">
          <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
          {t('sync.detecting')}
        </div>
      )}

      {clouds?.length === 0 && (
        <p className="px-1 text-[13px] text-(--hd-mute)">{t('sync.noCloudFound')}</p>
      )}

      {clouds?.map((c) => {
        const isCurrent = norm(c.folder) === norm(currentFolder)
        return (
          <button
            key={c.folder}
            type="button"
            disabled={busy || isCurrent}
            onClick={() => onPick(c.folder)}
            className={`flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-left shadow-(--hd-shadow-card) ring-1 transition-all disabled:cursor-not-allowed ${FOCUS_RING} ${
              isCurrent
                ? 'bg-(--hd-accent-soft) ring-(--hd-accent)/40'
                : 'bg-(--hd-card) ring-(--hd-line) hover:bg-(--hd-card-hover) hover:ring-(--hd-accent)/40 disabled:opacity-50'
            }`}
          >
            <Cloud className="size-4 shrink-0 text-(--hd-accent)" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-bold text-(--hd-ink)">{c.label}</span>
              <span className="block truncate font-mono text-[12px] text-(--hd-mute)">
                {c.folder}
              </span>
            </span>
            {isCurrent ? (
              <span className="flex shrink-0 items-center gap-1 text-[12px] font-semibold text-(--hd-accent)">
                <CheckCircle2 className="size-3.5" aria-hidden="true" />
                {t('sync.inUse')}
              </span>
            ) : c.hasVault ? (
              <span className="shrink-0 rounded-full bg-(--hd-accent-soft) px-2 py-0.5 text-[12px] font-semibold text-(--hd-accent)">
                {t('sync.vaultFound')}
              </span>
            ) : null}
          </button>
        )
      })}

      <button
        type="button"
        disabled={busy}
        onClick={handleOther}
        className={`flex w-full items-center gap-3 rounded-2xl border border-dashed border-(--hd-line) px-4 py-3 text-left text-[14px] font-semibold text-(--hd-ink2) transition-all hover:bg-(--hd-card-hover) hover:text-(--hd-ink) disabled:opacity-50 ${FOCUS_RING}`}
      >
        <FolderOpen className="size-4 shrink-0" aria-hidden="true" />
        {t('sync.otherFolder')}
      </button>
    </div>
  )
}

export default CloudFolderPicker
