import type { NormalizedMessage } from './types'

/** A captured request snapshot. Times describe API requests, not message execution. */
export type AuditSnapshot = {
  call: { id: string; startedAt: string; completedAt?: string; source: string }
  messages: NormalizedMessage[] | null
  complete: boolean
  /** Supply only when a reliable upstream conversation-chain identifier exists. */
  chainId?: string
}
export type AuditToolLink = {
  blockIndex: number
  status: 'paired' | 'missing' | 'conflict'
  toolUseId?: string
  name?: string
  input?: unknown
  path?: string
}
export type AuditEvent = {
  id: string
  callId: string
  messageIndex: number
  message: NormalizedMessage
  bytes: number
  observations: { callId: string; messageIndex: number }[]
  toolLinks: AuditToolLink[]
}
export type AuditSegment = {
  id: string
  reason: 'first' | 'unknown' | 'ambiguous' | 'changed' | 'different-chain'
  /** Without a confirmed chain ID, prefix continuity is only an inference. */
  inferred: boolean
  snapshots: AuditSnapshot[]
  events: AuditEvent[]
}
export type AuditTimeline = { segments: AuditSegment[] }

function equalMessage(a: NormalizedMessage, b: NormalizedMessage): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function snapshotComplete(snapshot: AuditSnapshot): snapshot is AuditSnapshot & { messages: NormalizedMessage[] } {
  return snapshot.complete && snapshot.messages !== null
}

function boundary(previous: AuditSnapshot, current: AuditSnapshot): AuditSegment['reason'] | null {
  if (!snapshotComplete(previous) || !snapshotComplete(current)) return 'unknown'
  if (previous.call.source !== current.call.source || (previous.chainId || current.chainId) && previous.chainId !== current.chainId) return 'different-chain'
  const previousStart = Date.parse(previous.call.startedAt)
  const previousEnd = Date.parse(previous.call.completedAt ?? '')
  const currentStart = Date.parse(current.call.startedAt)
  // A missing finish time, identical start, or overlap makes sequencing uncertain.
  if (![previousStart, previousEnd, currentStart].every(Number.isFinite) || previousEnd < previousStart || currentStart <= previousStart || currentStart < previousEnd) return 'ambiguous'
  if (previous.messages.length > current.messages.length || previous.messages.some((message, index) => !equalMessage(message, current.messages![index]!))) return 'changed'
  return null
}

function pathFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  for (const key of ['file_path', 'filePath', 'path']) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim()
  }
  return undefined
}

function linkTools(events: AuditEvent[]): void {
  const uses = new Map<string, { name: string; input: unknown }[]>()
  const results = new Map<string, number>()
  for (const event of events) for (const block of event.message.content) {
    if (block.type === 'tool_use' && block.id) {
      const matches = uses.get(block.id) ?? []
      matches.push({ name: block.name, input: block.input })
      uses.set(block.id, matches)
    }
    if (block.type === 'tool_result' && block.toolUseId) results.set(block.toolUseId, (results.get(block.toolUseId) ?? 0) + 1)
  }
  for (const event of events) {
    event.toolLinks = event.message.content.flatMap((block, blockIndex): AuditToolLink[] => {
      if (block.type !== 'tool_use' && block.type !== 'tool_result') return []
      const id = block.type === 'tool_use' ? block.id : block.toolUseId
      const matches = id ? uses.get(id) ?? [] : []
      const resultCount = id ? results.get(id) ?? 0 : 0
      const status: AuditToolLink['status'] = matches.length > 1 || resultCount > 1 ? 'conflict' : matches.length === 1 && resultCount === 1 ? 'paired' : 'missing'
      const use = matches.length === 1 ? matches[0] : undefined
      const path = use ? pathFromInput(use.input) : undefined
      return [{ blockIndex, status, ...(id ? { toolUseId: id } : {}), ...(use ? { name: use.name, input: use.input } : {}), ...(path ? { path } : {}) }]
    })
  }
}

/**
 * Reuses only equal message positions in a continuous prefix. Each input request
 * remains visible. New positions are first observations, not execution timestamps.
 * Incomplete snapshots and uncertain sequencing always break continuity.
 */
export function buildAuditTimeline(snapshots: AuditSnapshot[]): AuditTimeline {
  const ordered = snapshots.slice().sort((a, b) => a.call.startedAt.localeCompare(b.call.startedAt))
  const segments: AuditSegment[] = []
  let previous: AuditSnapshot | undefined
  for (const snapshot of ordered) {
    const reason = previous ? boundary(previous, snapshot) : snapshotComplete(snapshot) ? 'first' : 'unknown'
    let segment = segments[segments.length - 1]
    if (!segment || reason) {
      segment = { id: `segment-${segments.length}`, reason: reason ?? 'first', inferred: !snapshot.chainId, snapshots: [], events: [] }
      segments.push(segment)
    }
    segment.snapshots.push(snapshot)
    segment.inferred ||= !snapshot.chainId
    if (snapshotComplete(snapshot)) {
      snapshot.messages.forEach((message, messageIndex) => {
        const observation = { callId: snapshot.call.id, messageIndex }
        const existing = segment.events[messageIndex]
        if (existing) existing.observations.push(observation)
        else segment.events.push({ id: `${snapshot.call.id}:${messageIndex}`, callId: snapshot.call.id, messageIndex, message, bytes: new TextEncoder().encode(JSON.stringify(message.content)).length, observations: [observation], toolLinks: [] })
      })
    }
    previous = snapshot
  }
  for (const segment of segments) linkTools(segment.events)
  return { segments }
}
