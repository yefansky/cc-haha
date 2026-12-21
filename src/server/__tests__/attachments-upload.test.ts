import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleApiRequest } from '../router.js'
import { isGatewayForwarderRestrictedPath } from '../middleware/gatewayForwarderAuth.js'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'

let tmpDir: string
let originalConfigDir: string | undefined

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'attachments-upload-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
})

afterEach(async () => {
  if (originalConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  else delete process.env.CLAUDE_CONFIG_DIR
  await fs.rm(tmpDir, { recursive: true, force: true })
})

function uploadRequest(
  params: Record<string, string>,
  body?: Uint8Array,
  headers: Record<string, string> = { 'Content-Type': 'image/png' },
  method = 'POST',
): { req: Request; url: URL } {
  const query = new URLSearchParams(params).toString()
  const url = new URL(`http://localhost:3456/api/attachments/upload?${query}`)
  const init: RequestInit = { method, headers }
  if (body !== undefined) init.body = body
  return { req: new Request(url.toString(), init), url }
}

describe('attachment upload API', () => {
  test('stores raw image bytes under the session uploads directory and returns a path', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const { req, url } = uploadRequest(
      { sessionId: SESSION_ID, name: '../../图 片.png', type: 'image', mimeType: 'image/png' },
      bytes,
    )
    const response = await handleApiRequest(req, url)
    expect(response.status).toBe(200)
    const body = await response.json() as {
      attachment: { type: string; name: string; path: string; mimeType: string; size: number }
    }
    expect(body.attachment.type).toBe('image')
    expect(body.attachment.mimeType).toBe('image/png')
    expect(body.attachment.size).toBe(bytes.length)
    const uploadDir = path.resolve(tmpDir, 'uploads', SESSION_ID)
    expect(path.dirname(path.resolve(body.attachment.path))).toBe(uploadDir)
    expect(path.resolve(body.attachment.path).startsWith(`${uploadDir}${path.sep}`)).toBe(true)
    expect(body.attachment.name.endsWith('.png')).toBe(true)
    expect(await fs.readFile(body.attachment.path)).toEqual(Buffer.from(bytes))
  })

  test('classifies plain files and falls back to a sanitized attachment name', async () => {
    const bytes = new TextEncoder().encode('hello notes')
    const { req, url } = uploadRequest(
      { sessionId: SESSION_ID, type: 'file', name: 'notes.txt' },
      bytes,
      { 'Content-Type': 'text/plain' },
    )
    const response = await handleApiRequest(req, url)
    expect(response.status).toBe(200)
    const body = await response.json() as { attachment: { type: string; name: string; path: string; mimeType: string } }
    expect(body.attachment.type).toBe('file')
    expect(body.attachment.name).toBe('notes.txt')
    expect(body.attachment.mimeType).toBe('text/plain')
    expect(await fs.readFile(body.attachment.path, 'utf8')).toBe('hello notes')
  })

  test('rejects invalid sessions, empty bodies, wrong methods and oversized payloads', async () => {
    const invalidSession = uploadRequest({ sessionId: 'not-a-session', name: 'a.png', type: 'image' }, new Uint8Array([1]))
    expect((await handleApiRequest(invalidSession.req, invalidSession.url)).status).toBe(400)

    const empty = uploadRequest({ sessionId: SESSION_ID, name: 'a.png', type: 'image' }, new Uint8Array())
    expect((await handleApiRequest(empty.req, empty.url)).status).toBe(400)

    const get = uploadRequest({ sessionId: SESSION_ID, name: 'a.png', type: 'image' }, undefined, {}, 'GET')
    expect((await handleApiRequest(get.req, get.url)).status).toBe(405)

    const oversized = uploadRequest(
      { sessionId: SESSION_ID, name: 'a.png', type: 'image' },
      new Uint8Array(1_500_001),
    )
    const oversizedResponse = await handleApiRequest(oversized.req, oversized.url)
    expect(oversizedResponse.status).toBe(413)
    expect(await oversizedResponse.json()).toMatchObject({ error: 'PAYLOAD_TOO_LARGE' })

    const unknown = new URL('http://localhost:3456/api/attachments/other')
    const unknownResponse = await handleApiRequest(
      new Request(unknown.toString(), { method: 'POST' }),
      unknown,
    )
    expect(unknownResponse.status).toBe(404)
  })

  test('keeps the attachment upload route reachable through the gateway forwarder', () => {
    expect(isGatewayForwarderRestrictedPath('/api/attachments/upload')).toBe(false)
  })
})
