/**
 * Attachment Upload API
 *
 * POST /api/attachments/upload?sessionId=<uuid>&name=<name>&type=image|file[&mimeType=...]
 * Body: raw attachment bytes.
 *
 * Remote H5 clients cannot send base64 data URLs over the browser WebSocket:
 * the gateway caps browser frames at 32 KiB. Uploading over the HTTP tunnel
 * (2 MiB request cap) and sending only the resulting server-side path keeps
 * attachments flowing through the existing H5/gateway authentication and
 * conversation attachment materialization path.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'

const MAX_ATTACHMENT_BYTES = 1_500_000
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_NAME_LENGTH = 180

export async function handleAttachmentsApi(
  req: Request,
  url: URL,
  segments: string[],
): Promise<Response> {
  try {
    if (segments[2] !== 'upload') {
      throw ApiError.notFound(`Unknown attachments endpoint: ${segments[2] ?? ''}`)
    }
    if (req.method !== 'POST') {
      throw new ApiError(405, `Method ${req.method} not allowed`, 'METHOD_NOT_ALLOWED')
    }

    const sessionId = url.searchParams.get('sessionId') ?? ''
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw ApiError.badRequest('A valid sessionId is required')
    }

    const contentLength = req.headers.get('content-length')
    if (contentLength !== null) {
      const declared = Number(contentLength)
      if (!Number.isFinite(declared) || declared < 0) {
        throw ApiError.badRequest('Invalid Content-Length header')
      }
      if (declared > MAX_ATTACHMENT_BYTES) {
        throw new ApiError(413, 'Attachment is too large', 'PAYLOAD_TOO_LARGE')
      }
    }

    const payload = await readBodyLimited(req, MAX_ATTACHMENT_BYTES)
    if (payload.length === 0) {
      throw ApiError.badRequest('Attachment body is empty')
    }

    const headerMime = req.headers.get('content-type')?.split(';')[0]?.trim() || undefined
    const queryMime = url.searchParams.get('mimeType')?.trim() || undefined
    const mimeType = queryMime || headerMime
    const requestedType = url.searchParams.get('type')
    const type: 'image' | 'file' = requestedType === 'image' || mimeType?.startsWith('image/')
      ? 'image'
      : 'file'

    const ext = extensionFor({ name: url.searchParams.get('name') ?? undefined, mimeType, type })
    const safeName = sanitizeName(url.searchParams.get('name'), type, ext)
    const uploadDir = path.join(
      process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
      'uploads',
      sessionId,
    )
    fs.mkdirSync(uploadDir, { recursive: true })
    const outPath = path.join(uploadDir, `${crypto.randomUUID()}-${safeName}`)
    const tempPath = `${outPath}.tmp`
    fs.writeFileSync(tempPath, payload)
    fs.renameSync(tempPath, outPath)

    return Response.json({
      attachment: {
        type,
        name: safeName,
        path: outPath,
        ...(mimeType ? { mimeType } : {}),
        size: payload.length,
      },
    })
  } catch (error) {
    return errorResponse(error)
  }
}

async function readBodyLimited(req: Request, limit: number): Promise<Buffer> {
  if (!req.body) return Buffer.alloc(0)
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw new ApiError(413, 'Attachment is too large', 'PAYLOAD_TOO_LARGE')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function extensionFor(input: {
  name?: string
  mimeType?: string
  type: 'image' | 'file'
}): string {
  const byName = input.name?.match(/\.([a-z0-9]{1,12})$/i)?.[1]
  if (byName) return byName.toLowerCase()
  const byMime = input.mimeType?.split('/')[1]?.split('+')[0]?.replace(/[^a-z0-9]/gi, '')
  if (byMime) return byMime.toLowerCase()
  return input.type === 'image' ? 'png' : 'bin'
}

function sanitizeName(
  name: string | undefined,
  type: 'image' | 'file',
  ext: string,
): string {
  const fallback = `${type}-attachment.${ext}`
  const normalized = (name || fallback)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, MAX_NAME_LENGTH)
  return normalized && normalized !== '.' && normalized !== '..' ? normalized : fallback
}
