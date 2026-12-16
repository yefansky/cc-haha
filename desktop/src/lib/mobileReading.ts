import type { WorkspaceTextEncoding } from '../api/sessions'
import { api, ApiError } from '../api/client'
import { useTabStore } from '../stores/tabStore'
import type { UIMessage } from '../types/chat'
import { isAndroidAppShell } from './mobileAppShell'

export type ReadingPosition = { key: string; fraction: number; progress: number; bottom: boolean; offset?: number; neighbors?: string[] }
export type ReadingRow = { key: string; role: 'user' | 'assistant'; text: string; files: string[]; disclosure?: string }
export const RESTORE_READING_POSITION = 'cc-haha:restore-reading-position'
export const SAVE_READING_POSITION = 'cc-haha:save-reading-position'

export function mobileReadingBridge() {
  if (!isAndroidAppShell()) return null
  return (window as Window & { ccHahaReading?: { postMessage(value: string): void } }).ccHahaReading ?? null
}

export function mobileReadingVisualBridge() {
  if (!isAndroidAppShell()) return null
  return (window as Window & { ccHahaReadingVisual?: { postMessage(value: string): void } }).ccHahaReadingVisual ?? null
}

export function requestedMobileSession() {
  if (!mobileReadingBridge()) return null
  const id = new URLSearchParams(location.hash.slice(1)).get('cc-haha-resume')
  return id && /^[\w.-]{1,128}$/.test(id) ? id : null
}

export function mobileReadingStatus(error: unknown) {
  if (error instanceof ApiError) {
    const code = (error.body as { error?: string } | null)?.error
    if (error.status === 404 && code === 'NOT_FOUND') return 'deleted'
    if (code === 'DEVICE_OFFLINE') return 'offline'
    if (error.status === 401) return 'login'
  }
  return 'unavailable'
}

// A session can be older than the first page of the device's session list.
export async function openRequestedMobileSession(sessionId: string, isCurrent: () => boolean) {
  try {
    const session = await api.get<{ id: string; title: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`, { timeout: 12_000 },
    )
    if (isCurrent() && session.id === sessionId) {
      useTabStore.getState().openTab(sessionId, session.title || sessionId, 'session')
    }
  } catch (error) {
    if (isCurrent()) {
      mobileReadingBridge()?.postMessage(JSON.stringify({
        type: 'status', sessionId, status: mobileReadingStatus(error),
      }))
    }
  }
}

// The UI may assign new render IDs when it restores assistant blocks from disk.
export function mobileReadingKeys(messages: readonly UIMessage[]) {
  const keys = new Map<string, string>()
  const count = new Map<string, number>()
  for (const message of messages) {
    if (message.type !== 'user_text' && message.type !== 'assistant_text') continue
    const id = message.transcriptMessageId ?? message.id
    const occurrence = (count.get(id) ?? 0) + 1
    count.set(id, occurrence)
    keys.set(message.id, occurrence === 1 ? id : id + ':part-' + occurrence)
  }
  return keys
}

// Copy only readable content. Tool arguments, pending actions and attachment bytes stay in the live page.
export function mobileReadingRows(
  messages: readonly UIMessage[],
  files: ReadonlyMap<string, string[]>,
  streamingText: string,
  streamingKey: string,
  keys = mobileReadingKeys(messages),
): ReadingRow[] {
  const rows: ReadingRow[] = []
  const tools = new Map<string, string>()
  for (const message of messages) {
    if (message.type === 'tool_use') {
      tools.set(message.toolUseId, message.toolName)
      continue // Never persist tool arguments or pending actions.
    }
    if (message.type === 'thinking' && message.content.trim()) {
      rows.push({ key: 'thinking:' + message.id, role: 'assistant', text: message.content, files: [], disclosure: '思考过程' })
      continue
    }
    if (message.type === 'tool_result') {
      const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
        ? message.content.map((part: unknown) => typeof part === 'string' ? part
          : part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : '').filter(Boolean).join('\n')
        : ''
      if (text.trim()) {
        const name = tools.get(message.toolUseId) || '工具'
        rows.push({ key: 'result:' + message.id, role: 'assistant', text, files: [], disclosure: name + ' · 输出' })
      }
      continue
    }
    if (message.type !== 'user_text' && message.type !== 'assistant_text') continue
    const attachments = message.type === 'user_text'
      ? (message.attachments ?? []).map((attachment) => attachment.name)
      : (files.get(message.id) ?? [])
    if (!message.content.trim() && !attachments.length) continue
    rows.push({
      key: keys.get(message.id) ?? message.id,
      role: message.type === 'user_text' ? 'user' : 'assistant',
      text: message.content,
      files: attachments,
    })
  }
  if (streamingText.trim()) rows.push({
    key: streamingKey, role: 'assistant', text: streamingText, files: [],
  })
  return rows
}

// Keep a contiguous window around what the user was reading when a transcript is exceptionally large.
export function boundReadingRows(rows: ReadingRow[], position: ReadingPosition, limit = 400_000) {
  const index = rows.findIndex((row) => row.key === position.key)
  const center = Math.max(0, index < 0 ? Math.round(position.progress * (rows.length - 1)) : index)
  const selected: ReadingRow[] = []
  let length = 0
  let first = center
  let last = center
  for (let distance = 0; distance < rows.length; distance++) {
    const candidates = distance === 0 ? [center] : [center + distance, center - distance]
    for (const candidate of candidates) {
      const row = rows[candidate]
      if (!row) continue
      // A single very long response still retains the passage around the reading position.
      const files = row.files.slice(0, 20).map((file) => file.slice(0, 1024))
      const textLimit = Math.floor(limit / 2)
      const from = Math.max(0, Math.min(row.text.length - textLimit,
        Math.floor(position.fraction * row.text.length) - Math.floor(textLimit / 2)))
      const text = row.text.slice(from, from + textLimit)
      const entry = { ...row, text, files }
      const cost = JSON.stringify(entry).length + 1
      if (length + cost > limit && selected.length) {
        return { rows: selected, clipped: true }
      }
      if (candidate < center) { selected.unshift(entry); first = candidate }
      else { selected.push(entry); last = candidate }
      length += cost
      if (first === 0 && last === rows.length - 1) {
        return { rows: selected, clipped: selected.some((item, i) =>
          item.text !== rows[i]?.text || item.files.length !== rows[i]?.files.length) }
      }
    }
  }
  return { rows: selected, clipped: selected.length < rows.length }
}

export function readMobilePosition(scroller: HTMLElement, keys: ReadonlyMap<string, string>): ReadingPosition {
  const top = scroller.getBoundingClientRect().top
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  const row = Array.from(scroller.querySelectorAll<HTMLElement>('[data-chat-render-item-key]'))
    .find((item) => keys.has(item.dataset.chatRenderItemKey ?? '') && item.getBoundingClientRect().bottom > top)
  const rect = row?.getBoundingClientRect()
  return {
    key: keys.get(row?.dataset.chatRenderItemKey ?? '') ?? '',
    ...(rect ? { offset: Math.max(0, top - rect.top) } : {}),
    fraction: rect ? Math.min(1, Math.max(0, (top - rect.top) / Math.max(1, rect.height))) : 0,
    progress: limit ? Math.min(1, scroller.scrollTop / limit) : 0,
    bottom: limit > 0 && limit - scroller.scrollTop < 24,
  }
}

export function resolveReadingAnchor(position: ReadingPosition, liveKeys: readonly string[]) {
  const exact = liveKeys.indexOf(position.key)
  if (exact >= 0) return { index: exact, fraction: position.fraction, offset: position.offset }
  const surviving = new Set(liveKeys)
  const nearby = position.neighbors?.find((key) => surviving.has(key))
  return { index: nearby === undefined ? -1 : liveKeys.indexOf(nearby), fraction: 0, offset: 0 }
}

export const SYNC_READING_PREVIEWS = 'cc-haha:sync-reading-previews'
export type ReadingPreview = {
  path: string
  format: 'markdown' | 'text' | 'html' | 'image'
  kind?: 'workspace' | 'browser'
  resource?: string
  encoding?: WorkspaceTextEncoding
  hash?: string
}
export type ReadingPreviewPayload = ReadingPreview & { content: string }
const ARTIFACT_LIMIT = 260_000

export async function readingPreviewHash(content: string) {
  if (!crypto.subtle) return undefined
  const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function browserReadingPreview(url: string, sessionId: string) {
  const resource = new URL(url).pathname.replace(/^\/device\/cgk_[A-Za-z0-9_-]{16,64}(?=\/)/, '')
  return isBrowserReadingPreview(resource, sessionId) ? resource : undefined
}

export function isBrowserReadingPreview(resource: string, sessionId: string) {
  return resource.startsWith('/local-file/') || resource.startsWith('/preview-fs/' + encodeURIComponent(sessionId) + '/')
}

export function publishReadingPreview(sessionId: string, artifact: ReadingPreviewPayload, refresh = false) {
  const bridge = mobileReadingVisualBridge()
  if (!bridge || !artifact.hash || JSON.stringify(artifact).length > ARTIFACT_LIMIT) return
  bridge.postMessage(JSON.stringify({ type: refresh ? 'artifact-refresh' : 'artifact', sessionId, artifact }))
}

export function publishMobileArtifact(
  sessionId: string,
  artifact: { path: string; format: 'text' | 'html' | 'image'; content: string } | null,
) {
  const bridge = mobileReadingBridge()
  if (!bridge) return
  if (artifact && JSON.stringify(artifact).length > ARTIFACT_LIMIT) {
    bridge.postMessage(JSON.stringify({ type: 'artifact-unavailable', sessionId, path: artifact.path }))
    return
  }
  bridge.postMessage(JSON.stringify({ type: artifact ? 'artifact' : 'artifact-closed', sessionId, artifact }))
}

export function publishMobileArtifactScroll(sessionId: string, progress: number, path?: string) {
  mobileReadingBridge()?.postMessage(JSON.stringify({
    type: 'artifact-position', sessionId, path, progress: Math.min(1, Math.max(0, progress)),
  }))
}
