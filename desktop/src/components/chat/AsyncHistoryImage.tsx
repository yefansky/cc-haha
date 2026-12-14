import { useEffect, useState } from 'react'
import { getApiUrl, getAuthToken } from '../../api/client'

type HistoryImageRef = {
  sessionId: string
  messageId: string
  locator: string
  mediaType?: string
}

type Props = {
  /** Direct data URL or http(s) URL already ready to display. */
  src?: string
  /** Fetch through authenticated history-image API. */
  historyRef?: HistoryImageRef
  alt?: string
  className?: string
  /** Reserve vertical space while loading to limit layout jump. */
  minHeight?: number
  aspectRatio?: string
}

/**
 * Small placeholder first, then swap in the image when bytes arrive.
 * History refs are fetched with the same local/gateway auth as other API calls.
 */
export function AsyncHistoryImage({
  src,
  historyRef,
  alt = 'image',
  className,
  minHeight = 160,
  aspectRatio = '16 / 9',
}: Props) {
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(src ?? null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(src ? 'ready' : 'loading')

  useEffect(() => {
    if (src) {
      setResolvedSrc(src)
      setStatus('ready')
      return
    }
    if (!historyRef) {
      setStatus('error')
      return
    }

    let cancelled = false
    let objectUrl: string | null = null
    const controller = new AbortController()
    setStatus('loading')
    setResolvedSrc(null)

    const path =
      `/api/sessions/${encodeURIComponent(historyRef.sessionId)}/messages/${encodeURIComponent(historyRef.messageId)}/images?locator=${encodeURIComponent(historyRef.locator)}`
    const url = getApiUrl(path)
    const headers: Record<string, string> = {}
    const token = getAuthToken()
    if (token) headers.Authorization = `Bearer ${token}`

    void (async () => {
      try {
        const response = await fetch(url, {
          headers,
          credentials: 'same-origin',
          cache: 'force-cache',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`image fetch ${response.status}`)
        const blob = await response.blob()
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setResolvedSrc(objectUrl)
        setStatus('ready')
      } catch {
        if (!cancelled) setStatus('error')
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [src, historyRef?.sessionId, historyRef?.messageId, historyRef?.locator])

  return (
    <div
      className={`relative overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] ${className ?? ''}`}
      style={{ minHeight, aspectRatio }}
      data-testid="async-history-image"
      data-status={status}
    >
      {status === 'loading' ? (
        <div className="absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-[var(--color-text-tertiary)]">
          <span className="material-symbols-outlined animate-pulse text-[18px]">image</span>
          <span>图片加载中…</span>
        </div>
      ) : null}
      {status === 'error' ? (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-[var(--color-text-tertiary)]">
          图片加载失败
        </div>
      ) : null}
      {resolvedSrc ? (
        <img
          src={resolvedSrc}
          alt={alt}
          loading="lazy"
          className={`h-full w-full object-contain transition-opacity duration-150 ${status === 'ready' ? 'opacity-100' : 'opacity-0'}`}
          onLoad={() => setStatus('ready')}
          onError={() => setStatus('error')}
        />
      ) : null}
    </div>
  )
}
