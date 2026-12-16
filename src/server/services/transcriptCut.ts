import { isForkInheritedUsageRecord } from '../../utils/usageAccounting.js'
import { detachedTaskNotification, PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE, transcriptToolIds } from './transcriptTaskLinks.js'

type Entry = {
  type?: string
  uuid?: string
  forkedFrom?: unknown
  message?: { role?: string; content?: unknown; model?: string; usage?: unknown }
  [key: string]: unknown
}

type Line = { raw: Buffer; entry: Entry | null }

const sessionProperties = new Set([
  'cc-haha-archived-usage', 'session-meta', 'custom-title', 'tag', 'agent-name', 'agent-color', 'agent-setting',
  'mode', 'worktree-state', 'pr-link',
])

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
}

// Billable usage outlives a rewind. Persist numeric counters only; never keep
// the source message, tool payload, provider metadata or message identifiers.
function archivedUsage(entry: Entry): Buffer | undefined {
  if (entry.type !== 'assistant' || isForkInheritedUsageRecord(entry)) return
  const model = entry.message?.model
  const raw = entry.message?.usage
  if (!raw || typeof model !== 'string') return
  const counters = (source: unknown, keys: string[]) => {
    const values: Record<string, number> = {}
    for (const key of keys) {
      const value = field(source, key)
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) values[key] = value
    }
    return values
  }
  const tokenCounts = counters(raw, ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'])
  const server = counters(field(raw, 'server_tool_use'), ['web_search_requests', 'web_fetch_requests'])
  if (!Object.keys(tokenCounts).length && !Object.keys(server).length) return
  const usage = Object.keys(server).length ? { ...tokenCounts, server_tool_use: server } : tokenCounts
  const timestamp = typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp))
    ? new Date(entry.timestamp).toISOString() : undefined
  return Buffer.from(JSON.stringify({ type: 'cc-haha-archived-usage', timestamp, archivedUsage: { model, usage } }) + '\n')
}

function assertPreservedSegment(entry: Entry, byId: Map<string, Entry>): void {
  const segment = field(entry.compactMetadata, 'preservedSegment')
  if (segment == null) return
  const head = field(segment, 'headUuid')
  const anchor = field(segment, 'anchorUuid')
  let id = field(segment, 'tailUuid')
  const seen = new Set<string>()
  if (typeof anchor === 'string' && byId.has(anchor)) {
    while (typeof id === 'string' && byId.has(id) && !seen.has(id) && id !== anchor) {
      if (id === head) return
      seen.add(id)
      id = byId.get(id)?.parentUuid
    }
  }
  throw new Error('Cannot restore a broken preserved compaction segment.')
}

/**
 * The visible projection omits attachments, boundaries, and hidden messages.
 * Only the physical prefix can be a source of conversation records. Session
 * properties are independent of the turn and may have been changed later.
 */
export function planTranscriptCut(lines: Line[], targetId: string) {
  const seen = new Set<string>()
  let cut = -1
  for (const [i, { entry }] of lines.entries()) {
    if (!entry || typeof entry.uuid !== 'string') continue
    if (seen.has(entry.uuid)) throw new Error('Duplicate transcript UUID.')
    seen.add(entry.uuid)
    if (entry.uuid === targetId) {
      if (entry.type !== 'user' || entry.message?.role !== 'user' || entry.isMeta ||
          entry.isSidechain || entry.isCompactSummary || entry.isVisibleInTranscriptOnly ||
          (Array.isArray(entry.message.content) && entry.message.content.some(block => block?.type === 'tool_result'))) {
        throw new Error('Rewind requires a user prompt.')
      }
      cut = i
    }
  }
  if (cut < 0) throw new Error('Rewind target is missing from the transcript.')

  const byId = new Map<string, Entry>()
  const prefix: Entry[] = []
  const suffix: Entry[] = []
  const boundaries: Entry[] = []
  for (const [i, { entry }] of lines.entries()) {
    if (!entry) continue
    if (i >= cut) { suffix.push(entry); continue }
    prefix.push(entry)
    if (entry.uuid) byId.set(entry.uuid, entry)
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') boundaries.push(entry)
  }
  // Older edits could keep a boundary and its file attachments after deleting
  // the summary they belonged to. Never reparent them to the user's prompt.
  // Discard only detached attachment chains, never a missing live ancestor.
  const detached = new Set<string>()
  for (const row of prefix) {
    if (row.type !== 'attachment' || !row.uuid || typeof row.parentUuid !== 'string') continue
    if (!seen.has(row.parentUuid) || detached.has(row.parentUuid)) detached.add(row.uuid)
  }
  const target = lines[cut]!.entry!
  if (detached.size) {
    for (const row of [...prefix, target]) {
      if (row.uuid && detached.has(row.uuid)) continue
      const segment = field(row.compactMetadata, 'preservedSegment')
      if ([row.parentUuid, row.logicalParentUuid, field(segment, 'headUuid'), field(segment, 'tailUuid'),
           field(segment, 'anchorUuid')].some(id => typeof id === 'string' && detached.has(id))) {
        throw new Error('Cannot restore a transcript with a dangling parent.')
      }
    }
  }
  const last = boundaries.at(-1)
  if (last?.uuid && target.parentUuid === last.uuid &&
      !field(last.compactMetadata, 'preservedSegment')) {
    const tail = prefix.slice(prefix.lastIndexOf(last) + 1)
    // The prompt starts directly at an empty boundary. With no surviving
    // summary or other conversation records, resume the preceding raw log.
    if (tail.some(row => row.uuid && detached.has(row.uuid)) &&
        tail.every(row => !row.uuid || detached.has(row.uuid)) &&
        !prefix.some(row => row.parentUuid === last.uuid || row.logicalParentUuid === last.uuid)) {
      detached.add(last.uuid)
      boundaries.pop()
    }
  }
  for (const id of detached) byId.delete(id)
  const boundary = boundaries.at(-1)
  if (boundary) assertPreservedSegment(boundary, byId)
  const retainedTools = transcriptToolIds(prefix)
  const suffixTools = transcriptToolIds(suffix)
  const removedToolUseIds = [...suffixTools].filter(id => !retainedTools.has(id))
  const ambiguousToolUseIds = [...suffixTools].filter(id => retainedTools.has(id))
  const failedTaskUpdates = new Set<string>()
  const createdTaskIds = new Map<string, string>()
  for (const entry of suffix) {
    const content = entry.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content)
        ? block.content.flatMap((item: unknown) => typeof field(item, 'text') === 'string' ? [field(item, 'text') as string] : []).join('\n') : ''
      const created = text.match(/^\s*Task\s+#([^\s:]+)\s+created\s+successfully/i)
      if (!block.is_error && created?.[1]) createdTaskIds.set(block.tool_use_id, created[1])
      // A failed tool can already have made a partial mutation; only the
      // explicit not-found response proves it never touched the task.
      if (/^Task (?:#\S+ )?not found\s*$/i.test(text.trim())) failedTaskUpdates.add(block.tool_use_id)
    }
  }
  const potentiallyMutatingTaskUpdates = new Map<string, string>()
  for (const entry of suffix) {
    const content = entry.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'tool_use' && block.name === 'TaskUpdate' && typeof block.id === 'string' && !failedTaskUpdates.has(block.id)) {
        const taskId = field(block.input, 'taskId') ?? field(block.input, 'id')
        potentiallyMutatingTaskUpdates.set(block.id, typeof taskId === 'string' ? taskId : '')
      }
      if (block?.type === 'tool_use' && block.name === 'TaskCreate' && typeof block.id === 'string') {
        const taskId = createdTaskIds.get(block.id)
        if (taskId) potentiallyMutatingTaskUpdates.set(block.id, taskId)
      }
    }
  }
  const removedTaskIds = new Set<string>()
  const retainedEntries: Entry[] = []
  const buffers: Buffer[] = []
  for (const [i, { entry, raw }] of lines.entries()) {
    if (!entry) {
      if (i < cut) buffers.push(raw)
      continue
    }
    if (i >= cut && !sessionProperties.has(entry.type ?? '')) {
      const archived = archivedUsage(entry)
      if (archived) buffers.push(archived)
      if (entry.type === PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE) {
        const taskId = field(entry.taskNotification, 'taskId')
        if (typeof taskId === 'string') removedTaskIds.add(taskId)
      }
      continue
    }
    if (entry.uuid && detached.has(entry.uuid)) continue
    if (entry.type === 'queue-operation' || entry.type === 'last-prompt') continue
    if (detachedTaskNotification(entry, retainedTools)) continue
    if (entry.type === 'file-history-snapshot') {
      // The initial empty project snapshot has a generated, non-message ID.
      const owner = field(entry.snapshot, 'messageId') ?? entry.messageId
      if (typeof owner === 'string' && seen.has(owner) && !byId.has(owner)) continue
    }
    if (typeof entry.parentUuid === 'string' && !byId.has(entry.parentUuid) &&
        (entry.type === 'attachment' || seen.has(entry.parentUuid))) {
      throw new Error('Cannot restore a transcript with a dangling parent.')
    }
    if (entry.type === 'user' && Array.isArray(entry.message?.content)) {
      for (const block of entry.message.content) {
        if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && !retainedTools.has(block.tool_use_id)) {
          throw new Error('Cannot restore a tool result without its invocation.')
        }
      }
    }
    retainedEntries.push(entry)
    buffers.push(raw)
  }
  return {
    content: Buffer.concat(buffers), retainedEntries,
    compactCount: boundaries.length, removedToolUseIds, ambiguousToolUseIds,
    potentiallyMutatingTaskUpdates: [...potentiallyMutatingTaskUpdates].map(([toolUseId, taskId]) => ({ toolUseId, taskId })), removedTaskIds: [...removedTaskIds],
  }
}
