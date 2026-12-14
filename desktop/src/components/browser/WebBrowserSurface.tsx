import { browserReadingPreview, mobileReadingBridge, mobileReadingVisualBridge, publishMobileArtifact, publishMobileArtifactScroll, publishReadingPreview, readingPreviewHash } from '../../lib/mobileReading'
import { useEffect, useRef, useState } from 'react'
import { useMobileBack } from '../../hooks/useMobileBack'
import { useTranslation } from '../../i18n'
import { useBrowserPanelStore } from '../../stores/browserPanelStore'
import { BrowserAddressBar } from './BrowserAddressBar'
import { resolveBrowserNavigationUrl } from './BrowserSurface'
import { FileDownloadLink } from '../workspace/FileDownloadLink'
import { previewFileDownloadUrl } from '../../lib/fileDownload'
import { openInAndroidSystemBrowser } from '../../lib/mobileAppShell'
import { getBaseUrl } from '../../api/client'

const PREVIEW_PATH_MARKERS = ['/local-file/', '/preview-fs/'] as const

/** Insert a <base href> so relative assets resolve against the original URL. */
export function injectHtmlBaseHref(html: string, baseHref: string): string {
  const tag = `<base href="${baseHref.replace(/"/g, '&quot;')}">`
  const headOpen = html.match(/<head[^>]*>/i)
  if (headOpen && headOpen.index != null) {
    const insertAt = headOpen.index + headOpen[0].length
    return `${html.slice(0, insertAt)}${tag}${html.slice(insertAt)}`
  }
  const htmlOpen = html.match(/<html[^>]*>/i)
  if (htmlOpen && htmlOpen.index != null) {
    const insertAt = htmlOpen.index + htmlOpen[0].length
    return `${html.slice(0, insertAt)}<head>${tag}</head>${html.slice(insertAt)}`
  }
  return `<head>${tag}</head>${html}`
}

function previewDirectoryHref(url: string): string {
  const cleaned = url.replace(/[?#].*$/, '')
  const slash = cleaned.lastIndexOf('/')
  return slash >= 0 ? cleaned.slice(0, slash + 1) : cleaned
}

export function isSameOriginPreviewUrl(url: string, serverBaseUrl = getBaseUrl()): boolean {
  try {
    const parsed = new URL(url)
    const base = new URL(serverBaseUrl)
    if (parsed.origin !== base.origin) return false
    return PREVIEW_PATH_MARKERS.some((marker) => parsed.pathname.includes(marker))
  } catch {
    return false
  }
}

/**
 * The H5 client has no native preview window. Keep generated HTML in an
 * opaque-origin sandbox so it cannot read the parent application's session.
 *
 * Same-origin /local-file and /preview-fs HTML is fetched into srcdoc instead of
 * navigating the iframe to the URL. Remote gateways historically send
 * X-Frame-Options: DENY on proxied device responses, which blocks iframe
 * navigation with net::ERR_BLOCKED_BY_RESPONSE; fetch is not subject to that
 * framing check. A <base href> keeps relative CSS/JS/img resolving.
 */
export function WebBrowserSurface({ sessionId }: { sessionId: string }) {
  const t = useTranslation()
  const session = useBrowserPanelStore((state) => state.bySession[sessionId])
  const [reload, setReload] = useState(0)
  const [frameSrc, setFrameSrc] = useState('')
  const [frameSrcDoc, setFrameSrcDoc] = useState<string | undefined>(undefined)
  const store = useBrowserPanelStore.getState()
  const surfaceRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const pendingReadingPosition = useRef<number | null>(null)
  const cachePreview = Boolean(mobileReadingBridge())
  const url = session ? resolveBrowserNavigationUrl(session.url, sessionId) : ''
  const safeUrl = /^https?:\/\//i.test(url) ? url : ''
  const downloadUrl = previewFileDownloadUrl(safeUrl)
  useEffect(() => {
    if (!cachePreview) return
    pendingReadingPosition.current = null
    let scrolled = false
    const restore = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; path: string; progress: number }>).detail
      if (!safeUrl || scrolled || detail?.sessionId !== sessionId || (new URL(safeUrl)).hash ||
          detail.path !== (new URL(safeUrl)).pathname || !Number.isFinite(detail.progress)) return
      pendingReadingPosition.current = detail.progress
      frameRef.current?.contentWindow?.postMessage({ type: 'cc-haha-restore-artifact', progress: detail.progress }, '*')
    }
    const remember = (event: MessageEvent) => {
      if (event.source === frameRef.current?.contentWindow &&
          event.data?.type === 'cc-haha-artifact-scroll' && Number.isFinite(event.data.progress)) {
        scrolled = true
        pendingReadingPosition.current = null
        publishMobileArtifactScroll(sessionId, event.data.progress,
          mobileReadingVisualBridge() && safeUrl ? new URL(safeUrl).pathname : undefined)
      }
    }
    window.addEventListener('message', remember)
    window.addEventListener('cc-haha:restore-preview-position', restore)
    return () => {
      window.removeEventListener('message', remember)
      window.removeEventListener('cc-haha:restore-preview-position', restore)
    }
  }, [cachePreview, safeUrl, sessionId])
  useMobileBack(Boolean(session?.canGoBack), () => store.goBack(sessionId), () => surfaceRef.current, 20)


  // Depend on safeUrl/reload/sessionId only — not the whole session object.
  // setLoading always used to allocate a new session; that re-fired this effect,
  // cleared srcdoc, and looped on "Page could not be loaded".
  useEffect(() => {
    let cancelled = false
    setFrameSrc('')
    setFrameSrcDoc(undefined)
    const current = useBrowserPanelStore.getState().bySession[sessionId]
    if (!current || !safeUrl) {
      // Idempotent store.setLoading avoids React #185 on blank Browser mode.
      if (current?.loading) store.setLoading(sessionId, false)
      return
    }

    const prepare = async () => {
      if (isSameOriginPreviewUrl(safeUrl)) {
        try {
          const response = await fetch(safeUrl, {
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          const contentType = response.headers.get('content-type') || ''
          if (contentType.includes('text/html')) {
            const html = await response.text()
            const withBase = injectHtmlBaseHref(html, previewDirectoryHref(safeUrl))
            if (cancelled) return
            if (cachePreview) {
              const path = new URL(safeUrl).pathname
              const resource = browserReadingPreview(safeUrl, sessionId)
              if (mobileReadingVisualBridge() && resource) {
                void readingPreviewHash(html).then((hash) => {
                  if (!cancelled) publishReadingPreview(sessionId, { path, resource, hash, format: 'html', kind: 'browser', content: html })
                }).catch(() => {})
              } else {
                publishMobileArtifact(sessionId, { path, format: 'html', content: html })
              }
            }
            const observeScroll = "<script>(()=>{let timer;addEventListener('message',e=>{if(e.source===parent&&e.data?.type==='cc-haha-restore-artifact'&&Number.isFinite(e.data.progress))scrollTo(0,e.data.progress*Math.max(0,document.documentElement.scrollHeight-innerHeight))});addEventListener('scroll',()=>{clearTimeout(timer);timer=setTimeout(()=>parent.postMessage({type:'cc-haha-artifact-scroll',progress:scrollY/Math.max(1,document.documentElement.scrollHeight-innerHeight)},'*'),80)},{passive:true});})()</script>"
            setFrameSrcDoc(cachePreview ? withBase + observeScroll : withBase)
            setFrameSrc('')
            store.setLoading(sessionId, false)
            return
          }
        } catch {
          // Fall back to direct iframe navigation (works once gateway XFO is SAMEORIGIN).
        }
      }
      if (cancelled) return
      if (cachePreview && !mobileReadingVisualBridge()) {
        publishMobileArtifact(sessionId, { path: new URL(safeUrl).pathname, format: 'html', content: '' })
      }
      setFrameSrcDoc(undefined)
      setFrameSrc(safeUrl)
    }

    void prepare()
    return () => {
      cancelled = true
    }
  }, [cachePreview, safeUrl, reload, sessionId])

  if (!session) return null

  return (
    <div ref={surfaceRef} className="flex h-full min-h-0 min-w-0 flex-col">
      <BrowserAddressBar url={url} canGoBack={session.canGoBack} canGoForward={session.canGoForward}
        rightActions={downloadUrl ? <FileDownloadLink key={downloadUrl} url={downloadUrl} /> : undefined}
        loading={session.loading && Boolean(safeUrl)}
        onNavigate={(value) => store.navigate(sessionId, resolveBrowserNavigationUrl(value, sessionId))}
        onBack={() => store.goBack(sessionId)} onForward={() => store.goForward(sessionId)}
        onReload={() => { store.setLoading(sessionId, true); setReload((value) => value + 1) }}
        onOpenExternal={() => { if (!safeUrl) return; if (!openInAndroidSystemBrowser(safeUrl)) window.open(safeUrl, '_blank', 'noopener,noreferrer') }} />
      {frameSrcDoc != null ? (
        <iframe ref={frameRef} key={`doc:${safeUrl}:${reload}`} title={t('workbench.modeBrowser')}
          srcDoc={frameSrcDoc} sandbox="allow-scripts" referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 border-0 bg-white"
          onLoad={() => {
            store.setLoading(sessionId, false)
            if (pendingReadingPosition.current != null) {
              frameRef.current?.contentWindow?.postMessage({
                type: 'cc-haha-restore-artifact', progress: pendingReadingPosition.current,
              }, '*')
            }
          }}
          onError={() => store.setLoading(sessionId, false)} />
      ) : frameSrc ? (
        <iframe key={`${frameSrc}:${reload}`} title={t('workbench.modeBrowser')}
          src={frameSrc} sandbox="allow-scripts" referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 border-0 bg-white"
          onLoad={() => store.setLoading(sessionId, false)}
          onError={() => store.setLoading(sessionId, false)} />
      ) : url ? (
        <p role="alert" className="break-all p-4 text-sm">{t('browser.loadFailed')}: {url}</p>
      ) : null}
    </div>
  )
}
