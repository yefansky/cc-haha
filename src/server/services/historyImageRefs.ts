import { ApiError } from '../middleware/errorHandler.js'
import type { MessageEntry } from './sessionService.js'

export type HistoryImageRefSource = {
  type: 'history_ref'
  media_type: string
  sessionId: string
  messageId: string
  locator: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Replace inline base64 images with session-scoped refs for paged history.
 * Locators only address paths inside this message (never filesystem paths).
 */
export function stripInlineImagesForPaging(
  message: MessageEntry,
  sessionId: string,
): MessageEntry {
  const clone = structuredClone(message) as MessageEntry
  replaceInlineImagesWithRefs(clone, sessionId, message.id, [])
  return clone
}

function replaceInlineImagesWithRefs(
  node: unknown,
  sessionId: string,
  messageId: string,
  pathParts: Array<string | number>,
): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      replaceInlineImagesWithRefs(item, sessionId, messageId, [...pathParts, index])
    })
    return
  }
  if (!isRecord(node)) return

  if (node.type === 'image' && isRecord(node.source)) {
    const source = node.source
    if (source.type === 'base64' && typeof source.data === 'string' && source.data.length > 0) {
      const mediaType = typeof source.media_type === 'string' && source.media_type.startsWith('image/')
        ? source.media_type
        : 'image/png'
      node.source = {
        type: 'history_ref',
        media_type: mediaType,
        sessionId,
        messageId,
        locator: pathParts.join('.'),
      } satisfies HistoryImageRefSource
      return
    }
  }

  for (const [key, value] of Object.entries(node)) {
    replaceInlineImagesWithRefs(value, sessionId, messageId, [...pathParts, key])
  }
}

export function readLocatorValue(root: unknown, locator: string): unknown {
  if (!locator || !/^[A-Za-z0-9_.]+$/.test(locator)) {
    throw ApiError.badRequest('Invalid image locator')
  }
  let current: unknown = root
  for (const part of locator.split('.')) {
    if (current == null) return undefined
    if (/^\d+$/.test(part)) {
      if (!Array.isArray(current)) return undefined
      current = current[Number(part)]
      continue
    }
    if (!isRecord(current)) return undefined
    current = current[part]
  }
  return current
}

export function extractHistoryImagePayload(
  message: MessageEntry,
  locator: string,
): { mediaType: string; base64: string } {
  const node = readLocatorValue(message, locator)
  if (!isRecord(node)) {
    throw ApiError.notFound('Image not found at locator')
  }
  if (node.type !== 'image' || !isRecord(node.source)) {
    throw ApiError.notFound('Locator does not point to an image')
  }
  const source = node.source
  if (source.type !== 'base64' || typeof source.data !== 'string' || source.data.length === 0) {
    throw ApiError.notFound('Image data unavailable')
  }
  const mediaType = typeof source.media_type === 'string' && source.media_type.startsWith('image/')
    ? source.media_type
    : 'image/png'
  return { mediaType, base64: source.data }
}
