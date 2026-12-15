import { describe, expect, it } from 'bun:test'
import { previewHash, validateHtmlPreview } from '../previewRevision'

const url = 'http://localhost/preview-fs/session/reading.html'
const html = '<h1>Reading</h1>'

function htmlResponse(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) },
  })
}

describe('conditional HTML previews', () => {
  it('uses the content hash to avoid retransmitting an unchanged preview', async () => {
    const response = await validateHtmlPreview(new URL(url + '?preview_hash=' + previewHash(html)), htmlResponse(html))
    expect(response.status).toBe(304)
    expect(await response.text()).toBe('')
  })

  it('transfers changed HTML and preserves the file access result', async () => {
    const requested = new URL(url + '?preview_hash=' + previewHash(html))
    const changed = htmlResponse(html + '<p>Updated</p>')
    const response = await validateHtmlPreview(requested, changed)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Updated')
    const denied = htmlResponse('Forbidden', 403)
    expect(await validateHtmlPreview(requested, denied)).toBe(denied)
  })

  it('leaves requests with no valid hash on the original preview path', async () => {
    const original = htmlResponse(html)
    expect(await validateHtmlPreview(new URL(url), original)).toBe(original)
    expect(await validateHtmlPreview(new URL(url + '?preview_hash=malformed'), original)).toBe(original)
  })
})
