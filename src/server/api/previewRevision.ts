import { createHash } from 'node:crypto'

export function previewHash(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex')
}

export function requestedPreviewHash(url: URL) {
  const hash = url.searchParams.get('preview_hash')
  return hash != null && /^[0-9a-f]{64}$/.test(hash) ? hash : null
}

// Apply only after the existing preview handler has authorised and resolved the file.
export async function validateHtmlPreview(url: URL, response: Response) {
  const expected = requestedPreviewHash(url)
  if (!expected || response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) return response
  const size = Number(response.headers.get('content-length'))
  if (!Number.isFinite(size) || size <= 0 || size > 512_000 || !response.body) return response
  const content = new Uint8Array(await response.arrayBuffer())
  const hash = previewHash(content)
  const headers = new Headers(response.headers)
  headers.set('x-cc-haha-preview-hash', hash)
  if (hash === expected) {
    headers.delete('content-length')
    return new Response(null, { status: 304, headers })
  }
  return new Response(content, { status: response.status, headers })
}
