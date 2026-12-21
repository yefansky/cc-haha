import { useTranslation } from '../../i18n'
import { attachmentImageSource } from '../../lib/attachmentImages'
import { Button } from '@/components/ui/Button'
import { Modal } from '@/components/ui/Modal'

export type AttachmentConfirmItem = {
  id?: string
  type: 'image' | 'file'
  name: string
  path?: string
  mimeType?: string
  previewUrl?: string
  data?: string
  size?: number
  isDirectory?: boolean
}

type Props = {
  attachments: AttachmentConfirmItem[] | null
  onCancel: () => void
  onConfirm: () => void
}

function formatFileSize(size: number | undefined): string | undefined {
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return undefined
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) {
    const kb = size / 1024
    return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function fileTypeLabel(attachment: AttachmentConfirmItem): string | undefined {
  if (attachment.mimeType) return attachment.mimeType
  const match = /\.([a-z0-9]+)$/i.exec(attachment.path || attachment.name)
  return match ? match[1]!.toUpperCase() : undefined
}

export function AttachmentConfirmDialog({ attachments, onCancel, onConfirm }: Props) {
  const t = useTranslation()
  if (!attachments || attachments.length === 0) return null

  return (
    <Modal
      open
      onClose={onCancel}
      title={t('attachments.confirmTitle')}
      width={520}
      footer={(
        <>
          <Button variant="secondary" size="md" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" size="md" onClick={onConfirm}>
            {t('attachments.confirmAdd')}
          </Button>
        </>
      )}
    >
      <div data-testid="attachment-confirm-dialog" className="space-y-3">
        <p className="text-[13px] leading-5 text-[var(--color-text-secondary)]">
          {t('attachments.confirmHint')}
        </p>
        {attachments.map((attachment, index) => {
          const key = attachment.id || `${attachment.name}-${index}`
          const sizeLabel = formatFileSize(attachment.size)
          const imageSrc = attachment.type === 'image' ? attachmentImageSource(attachment) : undefined
          const kindLabel = attachment.type === 'image'
            ? t('attachments.confirmImage')
            : t('attachments.confirmFile')

          if (imageSrc) {
            return (
              <div
                key={key}
                data-testid="attachment-confirm-item"
                data-kind="image"
                className="overflow-hidden rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)]"
              >
                <div className="flex items-center justify-center bg-[var(--color-surface)] p-2">
                  <img
                    src={imageSrc}
                    alt={attachment.name}
                    className="max-h-[50vh] w-full object-contain"
                  />
                </div>
                <div className="border-t border-[var(--color-border)] px-3 py-2.5">
                  <p className="break-all text-sm font-medium leading-5 text-[var(--color-text-primary)]">
                    {attachment.name}
                  </p>
                  <p className="mt-0.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--color-text-tertiary)]">
                    {[kindLabel, sizeLabel].filter(Boolean).join(' · ')}
                  </p>
                </div>
              </div>
            )
          }

          const typeLabel = fileTypeLabel(attachment)
          return (
            <div
              key={key}
              data-testid="attachment-confirm-item"
              data-kind={attachment.type}
              className="flex items-start gap-3 rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-3 py-3"
            >
              <span
                aria-hidden="true"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface)] text-[var(--color-text-tertiary)] shadow-[inset_0_0_0_1px_var(--color-border)]"
              >
                <span className="material-symbols-outlined text-[20px]">
                  {attachment.type === 'image' ? 'image' : 'insert_drive_file'}
                </span>
              </span>
              <div className="min-w-0 flex-1">
                <p className="break-all text-sm font-semibold leading-5 text-[var(--color-text-primary)]">
                  {attachment.name}
                </p>
                <p className="mt-0.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--color-text-tertiary)]">
                  {[kindLabel, typeLabel, sizeLabel].filter(Boolean).join(' · ')}
                </p>
              </div>
            </div>
          )
        })}
      </div>
    </Modal>
  )
}
