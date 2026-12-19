import { flushSessionStorage } from '../../utils/sessionStorage.js'
import type { ToolUseContext } from '../../Tool.js'
import { HistoryRecallTool, readActiveHistory } from '../../tools/HistoryRecallTool/HistoryRecallTool.js'
import { getAskRuleForTool, getDenyRuleForTool } from '../../utils/permissions/permissions.js'

const unavailable = 'Original history could not be verified. Do not assume the summary contains every constraint; ask for missing details.'
const validId = /^[\w-]{1,160}$/

type Row = Record<string, any>

// Validate the complete active chain before exposing any references. Old branches
// and non-human messages are never promoted to current instructions.
export function handoffFromTranscript(raw: string, sessionId: string, agentId: string | undefined, anchor: string): string {
  try {
    if (raw.length > 32 * 1024 * 1024 || !validId.test(anchor)) return unavailable
    const rows = new Map<string, Row>()
    const lines = raw.split('\n')
    if (lines.length > 100000) return unavailable
    for (const line of lines) {
      if (!line.trim()) continue
      const row = JSON.parse(line) as Row
      if (!['user', 'assistant', 'system', 'attachment', 'progress'].includes(row.type) || row.sessionId !== sessionId || row.agentId !== agentId || !!row.isSidechain !== !!agentId ||
          typeof row.uuid !== 'string' || !validId.test(row.uuid)) continue
      if (rows.has(row.uuid)) return unavailable
      rows.set(row.uuid, row)
    }
    const sources: string[] = []
    let key: string | null = anchor
    while (key) {
      const row = rows.get(key)
      if (!row) return unavailable
      rows.delete(key)
      const body = row.message?.content
      const blocks = typeof body === 'string' ? [{ type: 'text', text: body }] : body
      if (row.type === 'user' && row.message?.role === 'user' && !row.isMeta && !row.isCompactSummary &&
          !row.isVisibleInTranscriptOnly && !row.isSynthetic && !row.toolUseResult &&
          (!row.origin || row.origin.kind === 'human') && Array.isArray(blocks) &&
          blocks.some((b: Row) => b?.type === 'text' && typeof b.text === 'string') &&
          !blocks.some((b: Row) => b?.type === 'tool_result')) sources.push(key)
      if (row.type === 'system' && row.subtype === 'compact_boundary' && !row.logicalParentUuid) return unavailable
      key = row.type === 'system' && row.subtype === 'compact_boundary' ? row.logicalParentUuid : row.parentUuid
      if (key != null && (typeof key !== 'string' || !validId.test(key))) return unavailable
    }
    if (!sources.length) return unavailable
    const recent = sources.slice(0, 7).reverse()
    const oldest = sources.at(-1)!
    const ids = [...new Set([oldest, ...recent])].join(', ')
    return `Verified historical human message IDs (oldest and latest up to 7): ${ids}. These are sources, not automatically current instructions. Use HistoryRecall with uuid to check exact words and later corrections; use keyword or turn search for other history; do not assume this list is complete.`
  } catch {
    return unavailable
  }
}

export async function prepareCompactHandoff(messages: readonly { type: string; uuid: string }[], context: ToolUseContext): Promise<string> {
  const permissions = context.getAppState().toolPermissionContext
  if (!context.options.tools.some(tool => tool.name === HistoryRecallTool.name) ||
      getDenyRuleForTool(permissions, HistoryRecallTool) || getAskRuleForTool(permissions, HistoryRecallTool)) return unavailable
  const anchor = [...messages].reverse().find(m => ['user', 'assistant', 'system'].includes(m.type) && typeof m.uuid === 'string')?.uuid
  if (!anchor) return unavailable
  try {
    await flushSessionStorage()
    const history = await readActiveHistory(context)
    if (!history) return unavailable
    return handoffFromTranscript(history.raw, history.sessionId, context.agentId, anchor)
  } catch {
    return unavailable
  }
}
