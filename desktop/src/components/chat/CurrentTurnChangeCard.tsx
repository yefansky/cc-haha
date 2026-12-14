import { useCallback, useMemo, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react'
import type { SessionTurnCheckpoint } from '../../api/sessions'
import { useTranslation, type TranslationKey } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { OpenWithMenu } from '@/components/composite/OpenWithMenu'
import { buildOpenWithItems, describeFileType, isPreviewableChangedFile, type OpenWithItem } from '../../lib/openWithItems'
import { openWithContextForWorkspaceFile } from '../../lib/openWithContextForHref'
import { isAbsoluteLocalPath, localFileUrl, previewFsUrl } from '../../lib/handlePreviewLink'
import { isHtmlFilePath, shouldOfferStaticHtmlPreview } from '../../lib/htmlPreviewPolicy'
import { localPathToFileUrl } from '../../lib/localBrowserFile'
import { getServerBaseUrl } from '../../lib/desktopRuntime'
import { getDesktopHost } from '../../lib/desktopHost'
import { copyTextToClipboard } from '../../lib/clipboard'
import { useUIStore } from '../../stores/uiStore'
import { useOpenTargetStore } from '../../stores/openTargetStore'
import { useBrowserPanelStore } from '../../stores/browserPanelStore'
import { useWorkspacePanelStore } from '../../stores/workspacePanelStore'

type CurrentTurnChangeCardProps = {
  sessionId: string
  checkpoint: SessionTurnCheckpoint
  workDir: string | null
  error: string | null
  isUndoing: boolean
  isLatest: boolean
  onUndo: () => void
}

type ChangedFileEntry = {
  apiPath: string
  displayPath: string
  reportedOnly: boolean
}

const COLLAPSED_COUNT = 5

export function CurrentTurnChangeCard({
  sessionId,
  checkpoint,
  workDir,
  error,
  isUndoing,
  isLatest,
  onUndo,
}: CurrentTurnChangeCardProps) {
  const t = useTranslation()
  const [openWith, setOpenWith] = useState<{ items: OpenWithItem[]; anchor: DOMRect; triggerEl: HTMLElement } | null>(null)
  const [showAllFiles, setShowAllFiles] = useState(false)
  const [isExpanded, setIsExpanded] = useState(true)

  const files = useMemo<ChangedFileEntry[]>(
    () => {
      const entries = new Map<string, ChangedFileEntry>()
      const base = checkpoint.workDir ?? workDir
      for (const filePath of [...checkpoint.code.filesChanged, ...(checkpoint.reportedFiles ?? [])]) {
        const displayPath = relativizeWorkspacePath(filePath, base)
        const key = /^[a-z]:[\\/]/i.test(base ?? '') ? displayPath.toLowerCase() : displayPath
        if (!entries.has(key)) entries.set(key, { apiPath: filePath, displayPath, reportedOnly: !checkpoint.code.filesChanged.includes(filePath) })
      }
      return [...entries.values()].sort((a, b) => Number(isPreviewableChangedFile(b.displayPath)) - Number(isPreviewableChangedFile(a.displayPath)))
    },
    [checkpoint.code.filesChanged, checkpoint.reportedFiles, checkpoint.workDir, workDir],
  )

  const canCollapse = files.length > COLLAPSED_COUNT
  const visibleFiles = canCollapse && !showAllFiles
    ? files.slice(0, COLLAPSED_COUNT)
    : files
  const restoreAvailable = checkpoint.restoreAvailable !== false
  // Undo restores every file listed above, but a turn that also ran a writing
  // shell command may have touched files no checkpoint captured. Say so instead
  // of withholding the undo — the listed files are still exactly reversible.
  const unverifiedChangeSources = [...(checkpoint.unverifiedChangeSources ?? []), ...(files.some(file => file.reportedOnly) ? ['Shell'] : [])]
  const hasUnverifiedChanges = restoreAvailable && unverifiedChangeSources.length > 0

  const openChangedFile = useCallback((event: ReactMouseEvent<HTMLButtonElement>, fileEntry: ChangedFileEntry) => {
    const renderItem = event.currentTarget.closest<HTMLElement>('[data-chat-render-item-key]')
    const origin = {
      sourceTurnKey: renderItem?.dataset.chatRenderItemKey ?? checkpoint.target.targetUserMessageId,
      sourceElementId: event.currentTarget.id,
    }
    // A changed file outside the workdir (absolute displayPath — e.g. another
    // drive) has no checkpoint baseline, so a diff is meaningless. Render html in
    // the in-app browser and everything else as a file preview (served by its
    // absolute path). In-workdir files keep the diff view.
    if (fileEntry.reportedOnly || isAbsoluteLocalPath(fileEntry.displayPath)) {
      if (shouldOfferStaticHtmlPreview(fileEntry.displayPath, { siblingFiles: files.map((entry) => entry.displayPath) })) {
        useBrowserPanelStore.getState().open(sessionId, localFileUrl(getServerBaseUrl(), fileEntry.apiPath))
        return
      }
      void useWorkspacePanelStore.getState().openPreview(sessionId, fileEntry.displayPath, 'file', origin)
      return
    }
    // Open the readable file first. The preview keeps this checkpoint source so
    // the top-right file/diff toggle can still show this exact turn rather than
    // falling back to the cumulative live VCS diff.
    void useWorkspacePanelStore.getState().openPreview(sessionId, fileEntry.displayPath, 'file', origin, undefined, {
      kind: 'turn',
      targetUserMessageId: checkpoint.target.targetUserMessageId,
      userMessageIndex: checkpoint.target.userMessageIndex,
    })
  }, [checkpoint.target.targetUserMessageId, checkpoint.target.userMessageIndex, sessionId, files])

  const handleOpenWith = useCallback((event: ReactMouseEvent<HTMLButtonElement>, fileEntry: ChangedFileEntry) => {
    event.stopPropagation()
    // Toggle: if the menu is already open, a second click on the trigger closes it
    // (the OpenWithMenu's outside-mousedown handler excludes the trigger, so its
    //  own click is the only thing that can close it on re-click).
    if (openWith) {
      setOpenWith(null)
      return
    }
    const triggerEl = event.currentTarget
    const rect = triggerEl.getBoundingClientRect()
    void (async () => {
      await useOpenTargetStore.getState().ensureTargets()
      const targets = useOpenTargetStore.getState().targets
      const ctx = openWithContextForWorkspaceFile(fileEntry.displayPath, fileEntry.apiPath, {
        sessionId,
        serverBaseUrl: getServerBaseUrl(),
        siblingFiles: files.map((entry) => entry.displayPath),
      })
      const items = buildOpenWithItems(ctx, targets, {
        canOpenSystemFile: getDesktopHost().isDesktop,
        openInAppBrowser: (url) => useBrowserPanelStore.getState().open(sessionId, url),
        openSystem: (p) => { void getDesktopHost().shell.openPath(p).catch(() => {}) },
        openWorkspacePreview: (rel) => { void useWorkspacePanelStore.getState().openPreview(sessionId, rel, 'file') },
        openTarget: (id, abs) => { void useOpenTargetStore.getState().openTarget(id, abs) },
        t: (k, v) => t(k as TranslationKey, v),
      })
      setOpenWith({ items, anchor: rect, triggerEl })
    })()
  }, [openWith, sessionId, t, files])

  const handleFileContextMenu = (event: ReactMouseEvent<HTMLDivElement>, fileEntry: ChangedFileEntry) => {
    event.preventDefault()
    event.stopPropagation()
    const baseDir = checkpoint.workDir ?? workDir
    const path = isAbsoluteLocalPath(fileEntry.apiPath.replace(/\\/g, '/')) || !baseDir
      ? fileEntry.apiPath
      : `${baseDir.replace(/[\\/]+$/, '')}/${fileEntry.apiPath}`
    setOpenWith({
      anchor: new DOMRect(event.clientX, event.clientY, 0, 0),
      triggerEl: event.currentTarget,
      items: [...(isHtmlFilePath(path) ? [{
        id: 'in-app', label: t('openWith.inAppBrowser'), icon: 'in-app-browser' as const,
        onSelect: () => useBrowserPanelStore.getState().open(sessionId, isAbsoluteLocalPath(path)
          ? localFileUrl(getServerBaseUrl(), path) : previewFsUrl(getServerBaseUrl(), sessionId, path)),
      }, ...(isAbsoluteLocalPath(path) && !/^[/\\]{2}/.test(path) ? [{
        id: 'system', label: t('openWith.systemBrowser'), icon: 'system' as const,
        onSelect: () => { void getDesktopHost().shell.openPath(localPathToFileUrl(path)) },
      }] : [])] : []), {
        id: 'copy-path',
        label: t('openWith.copyPath'),
        icon: 'copy',
        onSelect: () => {
          void copyTextToClipboard(path).then((copied) => {
            useUIStore.getState().addToast({
              type: copied ? 'success' : 'error',
              message: copied ? t('workspace.pathCopied') : t('common.copyFailed'),
            })
          })
        },
      }],
    })
  }

  const cardLabel = isLatest
    ? t('chat.turnChangesLatestCardLabel')
    : t('chat.turnChangesHistoricalCardLabel')
  const contentId = `turn-changes-content-${encodeURIComponent(checkpoint.target.targetUserMessageId)}`
  const subtitle = !restoreAvailable
    ? t('chat.turnChangesConversationOnlySubtitle')
    : hasUnverifiedChanges
      ? t('chat.turnChangesPartialCoverageSubtitle', {
          sources: unverifiedChangeSources.join(', '),
        })
      : isLatest
        ? t('chat.turnChangesLatestSubtitle')
        : t('chat.turnChangesCurrentWorkspaceDiff')
  const undoLabel = isLatest
    ? t('chat.turnChangesLatestUndo')
    : t('chat.turnChangesHistoricalUndo')
  const undoAria = isLatest
    ? t('chat.turnChangesLatestUndoAria')
    : t('chat.turnChangesHistoricalUndoAria')

  return (
    <section
      className="mx-auto mb-5 w-full max-w-[900px] overflow-hidden rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-surface)] shadow-[var(--shadow-card)]"
      aria-label={cardLabel}
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-4 py-3">
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-controls={contentId}
          onClick={() => {
            setOpenWith(null)
            setIsExpanded((current) => !current)
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-md)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]"
        >
          {isExpanded
            ? <ChevronDown size={16} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
            : <ChevronRight size={16} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />}
          <span className="min-w-0 flex-1">
            <span className="flex flex-nowrap items-baseline gap-1 sm:flex-wrap sm:gap-2">
              <span className="whitespace-nowrap text-sm font-semibold text-[var(--color-text-primary)]">
                {t('chat.turnChangesTitle', { count: files.length })}
              </span>
              <span className="rounded-[var(--radius-sm)] bg-[var(--color-diff-added-gutter)] px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--color-diff-added-text)]">
                +{checkpoint.code.insertions}
              </span>
              <span className="rounded-[var(--radius-sm)] bg-[var(--color-diff-removed-gutter)] px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--color-diff-removed-text)]">
                -{checkpoint.code.deletions}
              </span>
            </span>
            <span
              className={`mt-0.5 block text-xs ${
                hasUnverifiedChanges
                  ? 'text-[var(--color-warning)]'
                  : 'text-[var(--color-text-tertiary)]'
              }`}
            >
              {subtitle}
            </span>
          </span>
        </button>

        {/* Never disabled: rolling the conversation back is always possible, even
            when the files are not restorable. The dialog picks what to touch. */}
        <Button
          variant="secondary"
          size="base"
          loading={isUndoing}
          onClick={onUndo}
          aria-label={undoAria}
          className="shrink-0"
          icon={<span className="material-symbols-outlined text-[15px]" aria-hidden="true">undo</span>}
        >
          <span className="hidden sm:inline">{isUndoing ? t('chat.turnChangesUndoing') : undoLabel}</span>
        </Button>
      </div>

      <div id={contentId} hidden={!isExpanded}>
        <div className="divide-y divide-[var(--color-border)]">
          {visibleFiles.map((fileEntry) => {
            const fileName = fileEntry.displayPath.split('/').pop() || fileEntry.displayPath
            const typeInfo = describeFileType(fileEntry.displayPath)
            const previewable = isPreviewableChangedFile(fileEntry.displayPath)
            return (
              <div key={fileEntry.apiPath} className="flex items-center gap-2" onContextMenu={(event) => handleFileContextMenu(event, fileEntry)}>
                <button
                  type="button"
                  id={`turn-change-opener-${checkpoint.target.targetUserMessageId}-${encodeURIComponent(fileEntry.apiPath)}`}
                  data-source-turn-key={checkpoint.target.targetUserMessageId}
                  onClick={(event) => openChangedFile(event, fileEntry)}
                  aria-label={t('chat.turnChangesOpenInWorkspaceAria', { path: fileEntry.displayPath })}
                  title={fileEntry.displayPath}
                  className="flex min-h-[40px] sm:min-h-[52px] min-w-0 flex-1 items-center gap-3 rounded-[var(--radius-md)] px-4 text-left transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]"
                >
                  <span className="material-symbols-outlined shrink-0 text-[22px] text-[var(--color-text-tertiary)]">{typeInfo.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--color-text-primary)]">{fileName}</span>
                    <span className="hidden truncate text-xs text-[var(--color-text-tertiary)] sm:block">{`${t(typeInfo.categoryKey as Parameters<typeof t>[0])} · ${typeInfo.ext}`}</span>
                  </span>
                  <ChevronRight size={17} strokeWidth={1.9} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
                </button>
                {previewable && (
                  <Button
                    variant="secondary"
                    size="base"
                    aria-label={t('openWith.title')}
                    onClick={(event) => handleOpenWith(event, fileEntry)}
                    className="mr-2 shrink-0"
                    icon={<ChevronDown size={14} strokeWidth={1.9} aria-hidden="true" />}
                    iconPosition="end"
                  >
                    {t('openWith.title')}
                  </Button>
                )}
              </div>
            )
          })}
        </div>

      {canCollapse && (
        <button
          type="button"
          onClick={() => setShowAllFiles((current) => !current)}
          className="flex w-full items-center justify-center gap-1 border-t border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]"
        >
          {showAllFiles ? (
            <>
              {t('chat.turnChangesShowLess')}
              <ChevronUp size={14} strokeWidth={1.9} />
            </>
          ) : (
            <>
              {t('chat.turnChangesShowMore', { count: String(files.length - COLLAPSED_COUNT) })}
              <ChevronDown size={14} strokeWidth={1.9} />
            </>
          )}
        </button>
      )}

      {error && (
        <div className="border-t border-[var(--color-error)] bg-[var(--color-error-container)] px-4 py-3 text-xs text-[var(--color-on-error-container)]">
          {error}
        </div>
      )}
      </div>

      {openWith && <OpenWithMenu items={openWith.items} anchor={openWith.anchor} triggerEl={openWith.triggerEl} onClose={() => setOpenWith(null)} />}
    </section>
  )
}

export function relativizeWorkspacePath(filePath: string, workDir: string | null): string {
  const normalizedPath = filePath.replace(/\\/g, '/')
  const isAbsolute = normalizedPath.startsWith('/') || /^[a-zA-Z]:\//.test(normalizedPath)
  if (!workDir || !isAbsolute) return normalizedPath

  const normalizedWorkDir = workDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const comparablePath = normalizedPath.toLowerCase()
  const comparableWorkDir = normalizedWorkDir.toLowerCase()
  if (comparablePath === comparableWorkDir) return ''
  if (comparablePath.startsWith(`${comparableWorkDir}/`)) {
    return normalizedPath.slice(normalizedWorkDir.length + 1)
  }
  return normalizedPath
}
