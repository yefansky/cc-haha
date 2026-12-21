import { afterEach, describe, expect, it, vi } from 'vitest'
import { getDefaultBaseUrl, setAuthToken, setBaseUrl } from '../api/client'
import { dataUrlByteLength } from './imageCompress'
import { REMOTE_ATTACHMENT_MAX_BYTES, uploadRemoteAttachments } from './remoteAttachments'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
  setBaseUrl(getDefaultBaseUrl())
  setAuthToken(null)
})

describe('remote attachment uploads', () => {
  it('measures decoded data-url bytes', () => {
    expect(dataUrlByteLength('data:image/png;base64,aGVsbG8=')).toBe(5)
  })

  it('uploads browser data-url attachments over HTTP and returns a path-only WS payload', async () => {
    setBaseUrl('https://gateway.example/device/cgk_abcdefghijklmnop')
    setAuthToken('secret-token')
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {
      attachment: {
        type: 'image',
        name: 'photo.png',
        path: '/tmp/uploads/session/photo.png',
        mimeType: 'image/png',
        size: 5,
      },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const attachment = {
      type: 'image' as const,
      name: '照片.png',
      mimeType: 'image/png',
      data: 'data:image/png;base64,aGVsbG8=',
    }

    const result = await uploadRemoteAttachments(SESSION_ID, [attachment])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const parsed = new URL(url)
    expect(`${parsed.origin}${parsed.pathname}`).toBe(
      'https://gateway.example/device/cgk_abcdefghijklmnop/api/attachments/upload',
    )
    expect(parsed.searchParams.get('sessionId')).toBe(SESSION_ID)
    expect(parsed.searchParams.get('name')).toBe('照片.png')
    expect(parsed.searchParams.get('type')).toBe('image')
    expect(parsed.searchParams.get('mimeType')).toBe('image/png')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token')
    expect(new TextDecoder().decode(init.body as Uint8Array)).toBe('hello')

    expect(result).toEqual([{
      type: 'image',
      name: 'photo.png',
      path: '/tmp/uploads/session/photo.png',
      mimeType: 'image/png',
      data: undefined,
    }])
    expect(JSON.stringify(result)).not.toContain('data:image/png')
    expect(JSON.stringify(result).length).toBeLessThan(300)
    expect(attachment.data).toBe('data:image/png;base64,aGVsbG8=')
  })

  it('leaves desktop path attachments untouched without calling fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const attachments = [
      { type: 'image' as const, name: 'photo.png', path: 'C:\\Users\\me\\photo.png', mimeType: 'image/png' },
      { type: 'file' as const, name: 'notes.md', path: '/workspace/notes.md' },
    ]

    expect(await uploadRemoteAttachments(SESSION_ID, attachments)).toBe(attachments)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uploads only the data-url entries in a mixed attachment list', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {
      attachment: {
        type: 'file',
        name: 'notes.txt',
        path: '/tmp/uploads/session/notes.txt',
        mimeType: 'text/plain',
        size: 5,
      },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const desktopAttachment = { type: 'image' as const, name: 'native.png', path: '/native/a.png' }
    const browserAttachment = {
      type: 'file' as const,
      name: 'notes.txt',
      mimeType: 'text/plain',
      data: 'data:text/plain;base64,aGVsbG8=',
    }

    const result = await uploadRemoteAttachments(SESSION_ID, [desktopAttachment, browserAttachment])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result[0]).toBe(desktopAttachment)
    expect(result[1]).toMatchObject({
      type: 'file',
      name: 'notes.txt',
      path: '/tmp/uploads/session/notes.txt',
      data: undefined,
    })
  })

  it('reports upload failures instead of silently sending inline data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(413, {
      error: 'PAYLOAD_TOO_LARGE',
      message: 'Attachment is too large',
    })))
    await expect(uploadRemoteAttachments(SESSION_ID, [{
      type: 'image',
      name: 'large.png',
      data: 'data:image/png;base64,aGVsbG8=',
    }])).rejects.toThrow('超过远程发送上限')
  })

  it('rejects oversized non-image attachments before uploading', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const encodedLength = Math.ceil(REMOTE_ATTACHMENT_MAX_BYTES / 3) * 4
    await expect(uploadRemoteAttachments(SESSION_ID, [{
      type: 'file',
      name: 'large.bin',
      mimeType: 'application/octet-stream',
      data: `data:application/octet-stream;base64,${'A'.repeat(encodedLength)}`,
    }])).rejects.toThrow('超过远程发送上限')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
