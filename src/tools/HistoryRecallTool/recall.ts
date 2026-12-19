import { z } from 'zod/v4'

export const schema = z.strictObject({
  keyword: z.string().trim().min(1).max(160).optional(),
  uuid: z.string().regex(/^[\w-]{1,160}$/).optional(),
  turn: z.number().int().positive().optional(),
  toolUseId: z.string().regex(/^[\w-]{1,160}$/).optional(),
  offset: z.number().int().nonnegative().optional(),
}).refine(x => !!(x.keyword || x.uuid || x.turn || x.toolUseId), 'Specify keyword, uuid, turn or toolUseId')

type Scope = {
  sessionId: string
  agentId?: string
  anchors: string[]
  canRead: (path: string) => boolean
}

const id = /^[\w-]{1,160}$/
const sensitive = /<\/?(?:system|thinking|think|task-notification|command-|local-command|persisted-output|teammate-message|user-prompt-submit-hook)|-----BEGIN .*PRIVATE KEY|\b(?:Bearer|Basic)\s+\S+|(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{6,}|eyJ[\w-]+\.[\w-]+\.|:\/\/[^\s/]+:[^\s/]+@|(?:password|passwd|secret|authorization|cookie|token|api[_ -]?key|密钥|密码|口令|令牌)["'\s]*[:=：]|\b[A-Za-z0-9_+/=-]{48,}/i

export const unavailable = 'History unavailable for this branch. Ask the user for the missing details.'

// Only follow the in-memory request's ancestry. The last physical row may
// belong to an abandoned retry or a newer turn in another window.
export function recall(raw: string, query: z.infer<typeof schema>, scope: Scope): string {
  const rows = new Map<string, Record<string, any>>()
  if (raw.length > 32 * 1024 * 1024) return unavailable
  for (const [index,line] of raw.split('\n').entries()) {
    if (index >= 100000) return unavailable
    if (!line.trim()) continue
    const row = JSON.parse(line)
    if (!['user','assistant','system','attachment','progress'].includes(row?.type) ||
        row.sessionId !== scope.sessionId || row.agentId !== scope.agentId ||
        !!row.isSidechain !== !!scope.agentId || typeof row.uuid !== 'string' || !id.test(row.uuid)) continue
    if (rows.has(row.uuid)) return unavailable
    rows.set(row.uuid,row)
  }
  const chain = []
  let key = scope.anchors.find(uuid => rows.has(uuid))
  if (!key) return unavailable
  while (key) {
    const row = rows.get(key)
    if (!row) return unavailable
    rows.delete(key)
    chain.push(row)
    key = row.type === 'system' && row.subtype === 'compact_boundary'
      ? row.logicalParentUuid : row.parentUuid
  }

  let turn = 0
  const sources = new Map<string,string>()
  const allowed = new Map<string, boolean>()
  const results: string[] = []
  let size = 0
  for (const row of chain.reverse()) {
    if (!['user','assistant'].includes(row.type) || row.isMeta || row.isCompactSummary ||
        row.isVisibleInTranscriptOnly || row.isApiErrorMessage || row.isSynthetic ||
        row.message?.model === '<synthetic>' || (row.origin && row.origin.kind !== 'human')) continue
    const body = row.message?.content
    const blocks = typeof body === 'string' ? [{type:'text',text:body}] : body
    if (!Array.isArray(blocks)) continue
    const hasResult = blocks.some(b => b?.type === 'tool_result')
    if (row.type === 'user' && !hasResult && !row.toolUseResult) turn++
    for (const block of blocks) {
      if (row.type === 'assistant' && block?.type === 'tool_use' &&
          block.name === 'Read' && typeof block.input?.file_path === 'string') {
        if (sources.has(block.id)) return unavailable
        sources.set(block.id,block.input.file_path)
      }
      if (query.turn && turn !== query.turn) continue
      if (query.uuid && row.uuid !== query.uuid) continue
      let toolUseId: string | undefined
      let text: unknown
      if (row.type === 'user' && block?.type === 'tool_result') {
        const source = sources.get(block.tool_use_id)
        if (!source || !id.test(block.tool_use_id)) continue
        if (query.toolUseId && query.toolUseId !== block.tool_use_id) continue
        toolUseId = block.tool_use_id
        text = Array.isArray(block.content)
          ? block.content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n')
          : block.content
      } else if (block?.type === 'text' && !hasResult && !row.toolUseResult) text = block.text
      if (query.toolUseId && query.toolUseId !== toolUseId) continue
      if (toolUseId && typeof text === 'string') text = text.split('<system-reminder>',1)[0]
      if (typeof text !== 'string' || !text || sensitive.test(text)) continue
      const match = query.keyword ? text.toLowerCase().indexOf(query.keyword.toLowerCase()) : 0
      if (match < 0) continue
      if (toolUseId) {
        const path = sources.get(toolUseId)!
        if (!allowed.has(path)) {
          if (allowed.size >= 64) continue
          allowed.set(path,scope.canRead(path))
        }
        if (!allowed.get(path)) continue
      }
      const offset = query.offset ?? Math.max(0,match-180)
      if (offset >= text.length) continue
      const excerpt = text.slice(offset,offset+900)
      const result = JSON.stringify({turn,uuid:row.uuid,role:toolUseId?'tool_result':row.type,toolUseId,offset,more:offset+excerpt.length<text.length,excerpt})
      if (size+result.length > 7500 || results.length >= 8) return results.join('\n')
      size += result.length
      results.push(result)
    }
  }
  return results.join('\n') || 'No matching visible history.'
}
