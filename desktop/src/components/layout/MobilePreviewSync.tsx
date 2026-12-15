import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { getApiUrl } from '../../api/client'
import { sessionsApi } from '../../api/sessions'
import {
  isBrowserReadingPreview, mobileReadingVisualBridge, publishReadingPreview, readingPreviewHash,
  SYNC_READING_PREVIEWS, type ReadingPreview,
} from '../../lib/mobileReading'
import { waitForReadingMarkup } from '../../lib/mobileReadingView'
import { MarkdownRenderer } from '../markdown/MarkdownRenderer'

async function renderMarkdownPreview(content: string, signal: AbortSignal) {
  const target = document.createElement('div')
  target.setAttribute('aria-hidden', 'true')
  target.style.cssText = 'position:fixed;left:-100vw;width:100vw;visibility:hidden'
  document.body.append(target)
  const renderer = createRoot(target)
  try {
    flushSync(() => renderer.render(<MarkdownRenderer content={content} variant="document" cache={false}
      linkifyFileReferences={false} />))
    await waitForReadingMarkup(target, signal)
    return target.innerHTML
  } finally {
    renderer.unmount()
    target.remove()
  }
}

async function syncPreview(sessionId: string, preview: ReadingPreview, signal: AbortSignal) {
  if (!preview.hash || !preview.resource || !/^[a-f0-9]{64}$/.test(preview.hash)) return
  let content: string | undefined
  if (preview.kind === 'workspace' && preview.format === 'markdown') {
    const result = await sessionsApi.revalidateWorkspacePreview(sessionId, preview.resource, preview.hash, preview.encoding, signal)
    if (result.state === 'ok' && !result.truncated) content = result.content
  } else if (preview.kind === 'browser' && preview.format === 'html' && isBrowserReadingPreview(preview.resource, sessionId)) {
    const url = new URL(getApiUrl(preview.resource))
    if (url.origin !== location.origin) return
    url.searchParams.set('preview_hash', preview.hash)
    const response = await fetch(url, { signal, credentials: 'same-origin', cache: 'no-store' })
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) content = await response.text()
  }
  if (content === undefined || content.length > 240_000 || signal.aborted) return
  const hash = await readingPreviewHash(content)
  if (!hash || hash === preview.hash || signal.aborted) return
  const rendered = preview.format === 'markdown' ? await renderMarkdownPreview(content, signal) : content
  if (!signal.aborted) publishReadingPreview(sessionId, { ...preview, hash, content: rendered }, true)
}

export function MobilePreviewSync({ sessionId }: { sessionId: string | null }) {
  useEffect(() => {
    if (!sessionId || !mobileReadingVisualBridge()) return
    const controller = new AbortController()
    const busy = new Set<string>()
    const handle = async (event: Event) => {
      const previews = (event as CustomEvent<{ sessionId: string; items: ReadingPreview[] }>).detail
      if (previews?.sessionId !== sessionId || !Array.isArray(previews.items)) return
      for (const item of previews.items.slice(0, 16)) {
        if (!item?.path || busy.has(item.path) || controller.signal.aborted) continue
        busy.add(item.path)
        try { await syncPreview(sessionId, item, controller.signal) }
        catch { /* Keep the cached preview when its work machine or file is unavailable. */ }
        finally { busy.delete(item.path) }
      }
    }
    window.addEventListener(SYNC_READING_PREVIEWS, handle)
    return () => {
      controller.abort()
      window.removeEventListener(SYNC_READING_PREVIEWS, handle)
    }
  }, [sessionId])
  return null
}
