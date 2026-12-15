/**
 * Compact token-count formatter shared by the chat UI (session header,
 * streaming indicator, compact summary, background agents) and trace views,
 * so every surface renders token usage with one notation.
 * "847" below 1000, "1.2k" up to 1M, "1.2m" beyond — trailing ".0" dropped
 * ("1k", not "1.0k") to match the CLI's formatTokens.
 */
export function formatTokenCount(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '--'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`
}

/**
 * Compact context-window label such as `1M` or `200K`. Accepts numeric token
 * counts and the short strings used by built-in model catalogs (`1m`, `200k`).
 */
export function formatContextWindowLabel(value?: string | number | null): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = String(value).trim()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) {
    const numeric = Number(raw)
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined
    return formatTokenCount(numeric).replace(/k$/, 'K').replace(/m$/, 'M')
  }
  const short = /^(\d+(?:\.\d+)?)\s*([km])$/i.exec(raw)
  return short ? `${short[1]}${short[2]!.toUpperCase()}` : undefined
}
