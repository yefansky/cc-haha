import { getApiUrl, getAuthToken } from '../api/client'
import type { AttachmentRef } from '../types/chat'
import { compressImageDataUrlToMaxBytes } from './imageCompress'

/** Keep below the gateway HTTP request-body cap (2 MiB) to leave protocol overhead. */
export const REMOTE_ATTACHMENT_MAX_BYTES = 1_400_000

type UploadedAttachment = {
  type: 'image' | 'file'
  name: string
  path: string
  mimeType?: string
  size: number
}

function parseDataUrl(dataUrl: string): { mimeType?: string; base64: string } | null {
  const match = dataUrl.match(/^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s)
  if (!match) return null
  return { mimeType: match[1] || undefined, base64: match[2] ?? '' }
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function uploadOne(sessionId: string, attachment: AttachmentRef): Promise<AttachmentRef> {
  let dataUrl = attachment.data
  if (!dataUrl) return attachment
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) throw new Error(`附件「${attachment.name ?? '未命名'}」格式无法识别`)

  let mimeType = attachment.mimeType || parsed.mimeType || 'application/octet-stream'
  let bytes = decodeBase64(parsed.base64)
  const isImage = attachment.type === 'image' || mimeType.startsWith('image/')

  if (bytes.byteLength > REMOTE_ATTACHMENT_MAX_BYTES) {
    if (!isImage) {
      throw new Error(`附件「${attachment.name ?? '未命名'}」超过远程发送上限（约 1.4MB）`)
    }
    let compressed: { dataUrl: string; mimeType: string }
    try {
      compressed = await compressImageDataUrlToMaxBytes(dataUrl, REMOTE_ATTACHMENT_MAX_BYTES)
    } catch {
      throw new Error(`图片「${attachment.name ?? '未命名'}」压缩失败`)
    }
    dataUrl = compressed.dataUrl
    mimeType = compressed.mimeType
    const reparsed = parseDataUrl(dataUrl)
    if (!reparsed) throw new Error(`附件「${attachment.name ?? '未命名'}」压缩失败`)
    bytes = decodeBase64(reparsed.base64)
    if (bytes.byteLength > REMOTE_ATTACHMENT_MAX_BYTES) {
      throw new Error(`附件「${attachment.name ?? '未命名'}」压缩后仍超过远程发送上限（约 1.4MB）`)
    }
  }

  const name = attachment.name || `${isImage ? 'image' : 'file'}-attachment`
  const params = new URLSearchParams({
    sessionId,
    name,
    type: isImage ? 'image' : 'file',
    mimeType,
  })
  const headers: Record<string, string> = { 'Content-Type': mimeType }
  const token = getAuthToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(getApiUrl(`/api/attachments/upload?${params.toString()}`), {
      method: 'POST',
      headers,
      body: bytes as unknown as BodyInit,
    })
  } catch {
    throw new Error(`附件「${name}」上传失败，请检查网络后重试`)
  }
  const body = await response.json().catch(() => null) as {
    attachment?: UploadedAttachment
    message?: string
    error?: string
  } | null
  if (!response.ok || !body?.attachment?.path) {
    if (response.status === 413) {
      throw new Error(`附件「${name}」超过远程发送上限（约 1.4MB）`)
    }
    throw new Error(body?.message || body?.error || `附件上传失败（${response.status}）`)
  }
  const uploaded = body.attachment
  return {
    ...attachment,
    type: uploaded.type ?? attachment.type,
    name: uploaded.name ?? attachment.name,
    path: uploaded.path,
    mimeType: uploaded.mimeType ?? attachment.mimeType,
    data: undefined,
  }
}

/**
 * Browser/runtime attachments carry base64 dataUrls that exceed the gateway's
 * 32 KiB WebSocket frame limit. Upload them over HTTP and return path-only
 * payloads for the WebSocket; native desktop path attachments pass unchanged.
 */
export async function uploadRemoteAttachments(
  sessionId: string,
  attachments: AttachmentRef[],
): Promise<AttachmentRef[]> {
  const needsUpload = attachments.some((attachment) => !attachment.path && Boolean(attachment.data))
  if (!needsUpload) return attachments
  const uploaded: AttachmentRef[] = []
  for (const attachment of attachments) {
    uploaded.push(attachment.path || !attachment.data ? attachment : await uploadOne(sessionId, attachment))
  }
  return uploaded
}
