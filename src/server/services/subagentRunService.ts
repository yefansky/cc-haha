import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { activeAgentTasks, activeSynchronousAgentCalls } from '../ws/agentTaskState.js'
import {
  sessionService,
  type MessageEntry,
  type MessageUsage,
  type SessionTaskNotification,
} from './sessionService.js'

export type SubagentRunStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown'
export type SubagentRunSource = 'subagent-jsonl' | 'session-history' | 'live-task' | 'none'

export type SubagentRunUsage = {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

export type SubagentRunResponse = {
  sessionId: string
  toolUseId: string
  agentId: string | null
  taskId?: string
  status: SubagentRunStatus
  historyMode?: 'output-only' | 'interrupted' | 'structured'
  compactCount?: number
  description?: string
  prompt?: string
  summary?: string
  result?: string
  outputFile?: string
  usage?: SubagentRunUsage
  messages: MessageEntry[]
  truncated: boolean
  updatedAt?: string
  source: SubagentRunSource
}

export type SubagentRunResolution = {
  agentId: string | null
  description?: string
  prompt?: string
  result?: string
  usage?: SubagentRunUsage
  updatedAt?: string
  hasResult: boolean
  isAsyncLaunch: boolean
  isError: boolean
}

type ContentBlock = {
  type?: unknown
  id?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  content?: unknown
  text?: unknown
  is_error?: unknown
}

type MessageEntryLike = {
  type?: string
  content?: unknown
  timestamp?: string
  usage?: MessageUsage
  message?: {
    role?: string
    content?: unknown
    usage?: MessageUsage
  }
}

type TruncateResult = {
  messages: MessageEntry[]
  truncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function contentFromMessage(entry: MessageEntryLike): unknown {
  return entry.content ?? entry.message?.content
}

function contentBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return []
  return content.filter(isRecord) as ContentBlock[]
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (!isRecord(block)) return ''
      if (typeof block.text === 'string') return block.text
      if ('content' in block) return textFromContent(block.content)
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function extractAgentId(text: string): string | null {
  return text.match(/(?:^|\n)\s*agentId:\s*([A-Za-z0-9_-]+)/)?.[1] ?? null
}

function normalizeAgentIdHint(value: string | undefined): string | undefined {
  if (!value || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  return value
}

function isAsyncAgentLaunchResult(text: string): boolean {
  return text.includes('Async agent launched successfully.') &&
    text.includes('The agent is working in the background.')
}

function cleanedAgentResultText(text: string): string | undefined {
  const cleaned = text
    .replace(/<usage>[\s\S]*?<\/usage>/gi, '')
    .split('\n')
    .filter((line) => !/^\s*agentId:\s*[A-Za-z0-9_-]+/.test(line))
    .join('\n')
    .trim()

  return cleaned || undefined
}

function readNumberValue(text: string, keys: string[]): number | undefined {
  for (const key of keys) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const tagMatch = text.match(new RegExp(`<${escapedKey}>\\s*(\\d+)\\s*<\\/${escapedKey}>`, 'i'))
    if (tagMatch?.[1]) return Number.parseInt(tagMatch[1], 10)

    const lineMatch = text.match(new RegExp(`(?:^|\\n)\\s*${escapedKey}\\s*[:=]\\s*(\\d+)`, 'i'))
    if (lineMatch?.[1]) return Number.parseInt(lineMatch[1], 10)
  }
  return undefined
}

function normalizeUsage(usage: SubagentRunUsage): SubagentRunUsage | undefined {
  const normalized: SubagentRunUsage = {}

  if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
    normalized.inputTokens = usage.inputTokens
  }
  if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
    normalized.outputTokens = usage.outputTokens
  }
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    normalized.totalTokens = usage.totalTokens
  } else if (
    typeof normalized.inputTokens === 'number' &&
    typeof normalized.outputTokens === 'number'
  ) {
    normalized.totalTokens = normalized.inputTokens + normalized.outputTokens
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function extractUsage(text: string): SubagentRunUsage | undefined {
  const usageText = text.match(/<usage>([\s\S]*?)<\/usage>/i)?.[1] ?? text
  return normalizeUsage({
    inputTokens: readNumberValue(usageText, ['input_tokens', 'inputTokens']),
    outputTokens: readNumberValue(usageText, ['output_tokens', 'outputTokens']),
    totalTokens: readNumberValue(usageText, ['total_tokens', 'totalTokens']),
  })
}

function mergeUsage(
  preferred: SubagentRunUsage | undefined,
  fallback: SubagentRunUsage | undefined,
): SubagentRunUsage | undefined {
  if (!preferred) return fallback
  if (!fallback) return preferred

  return normalizeUsage({
    inputTokens: preferred.inputTokens ?? fallback.inputTokens,
    outputTokens: preferred.outputTokens ?? fallback.outputTokens,
    totalTokens: preferred.totalTokens ?? fallback.totalTokens,
  })
}

function usageFromTranscriptMessages(messages: unknown[]): SubagentRunUsage | undefined {
  let inputTokens: number | undefined
  let outputTokens: number | undefined

  for (const message of messages) {
    if (!isRecord(message) || !isRecord(message.usage)) continue
    if (typeof message.usage.input_tokens === 'number') {
      inputTokens = (inputTokens ?? 0) + message.usage.input_tokens
    }
    if (typeof message.usage.output_tokens === 'number') {
      outputTokens = (outputTokens ?? 0) + message.usage.output_tokens
    }
  }

  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return normalizeUsage({ inputTokens, outputTokens })
}

function latestTimestamp(...values: Array<string | undefined>): string | undefined {
  let latest: string | undefined
  let latestMs = Number.NEGATIVE_INFINITY

  for (const value of values) {
    if (!value) continue
    const time = Date.parse(value)
    if (!Number.isFinite(time) || time < latestMs) continue
    latest = value
    latestMs = time
  }

  return latest
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function resolveSubagentRunFromMessages(
  messages: MessageEntryLike[],
  toolUseId: string,
): SubagentRunResolution | null {
  let foundAgentToolUse = false
  let description: string | undefined
  let prompt: string | undefined
  let agentId: string | null = null
  let result: string | undefined
  let usage: SubagentRunUsage | undefined
  let updatedAt: string | undefined
  let hasResult = false
  let isAsyncLaunch = false
  let isError = false

  for (const entry of messages) {
    for (const block of contentBlocks(contentFromMessage(entry))) {
      if (
        block.type === 'tool_use' &&
        (block.name === 'Agent' || block.name === 'Task') &&
        block.id === toolUseId
      ) {
        if (foundAgentToolUse) return null
        foundAgentToolUse = true
        updatedAt = latestTimestamp(updatedAt, entry.timestamp)
        const input = isRecord(block.input) ? block.input : {}
        description = stringField(input.description) ?? description
        prompt = stringField(input.prompt) ?? prompt
      }

      if (block.type === 'tool_result' && block.tool_use_id === toolUseId) {
        hasResult = true
        isError = block.is_error === true || isError
        updatedAt = latestTimestamp(updatedAt, entry.timestamp)
        const text = textFromContent(block.content)
        agentId = extractAgentId(text) ?? agentId
        isAsyncLaunch = isAsyncAgentLaunchResult(text) || isAsyncLaunch
        result = cleanedAgentResultText(text) ?? result
        usage = mergeUsage(extractUsage(text), usage)
      }
    }
  }

  if (!foundAgentToolUse) return null

  return {
    agentId,
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(result ? { result } : {}),
    ...(usage ? { usage } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    hasResult,
    isAsyncLaunch,
    isError,
  }
}

export function truncateSubagentMessages(messages: MessageEntry[]): TruncateResult {
  if (messages.length <= 1000) {
    return { messages, truncated: false }
  }

  // Keep every visible assistant response even when eliding old tool traffic.
  const retained = messages.filter((entry, i) => i < 50 || i >= messages.length - 950 ||
    (entry.type === 'assistant' && !!textFromContent(entry.content)))
  return { messages: retained, truncated: retained.length < messages.length }
}

function statusFromResolution(
  resolution: SubagentRunResolution,
  notification: SessionTaskNotification | undefined,
  running: boolean,
): SubagentRunStatus {
  if (resolution.isError) return 'failed'
  if (notification?.status) return notification.status
  if (resolution.hasResult && !resolution.isAsyncLaunch) return 'completed'
  return running ? 'running' : 'unknown'
}

async function resolveTranscript(
  sessionId: string,
  toolUseId: string,
  candidates: Array<string | null | undefined>,
): Promise<{ agentId: string | null; messages: MessageEntry[]; historyMode?: SubagentRunResponse['historyMode']; compactCount?: number }> {
  const found = await sessionService.findSessionFile(sessionId)
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const agentId = normalizeAgentIdHint(candidate ?? undefined)
    if (!agentId || seen.has(agentId)) continue
    seen.add(agentId)
    if (!found) continue
    const filename = agentId.startsWith('agent-') ? agentId : 'agent-' + agentId
    let historyMode: SubagentRunResponse['historyMode']
    let compactCount: number | undefined
    try {
      const metadata = JSON.parse(await readFile(
        join(dirname(found.filePath), sessionId, 'subagents', filename + '.meta.json'), 'utf8',
      ))
      if (metadata.toolUseId && metadata.toolUseId !== toolUseId) continue
      if (Number.isSafeInteger(metadata.compactCount) && metadata.compactCount > 0) compactCount = metadata.compactCount
      if (metadata.historyMode === 'structured' || metadata.historyMode === 'interrupted' || metadata.historyMode === 'output-only') {
        historyMode = metadata.historyMode
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
    }
    const messages = await sessionService.getSubagentTranscriptMessages(sessionId, agentId)
    if (messages.length > 0 || historyMode) return { agentId, messages, historyMode, compactCount }
  }
  return { agentId: null, messages: [] }
}

export async function getSubagentRunByTool(
  sessionId: string,
  toolUseId: string,
  liveTaskId?: string,
): Promise<SubagentRunResponse | null> {
  const [parentMessages, taskNotifications] = await Promise.all([
    sessionService.getSessionMessages(sessionId),
    sessionService.getSessionTaskNotifications(sessionId),
  ])
  const resolution = resolveSubagentRunFromMessages(parentMessages, toolUseId)
  if (!resolution) {
    const occurrences = parentMessages.flatMap(entry => contentBlocks(contentFromMessage(entry)))
      .filter(block => block.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task') && block.id === toolUseId).length
    if (occurrences > 1) return null
    if (!activeSynchronousAgentCalls.get(sessionId)?.has(toolUseId)) return null
    return { sessionId, toolUseId, agentId: null, status: 'running', messages: [], truncated: false, source: 'live-task' }
  }

  const notification = taskNotifications.find((candidate) => candidate.toolUseId === toolUseId)
  const running = Boolean(activeSynchronousAgentCalls.get(sessionId)?.has(toolUseId)) ||
    Array.from(activeAgentTasks.get(sessionId)?.values() ?? []).some((task) => task.toolUseId === toolUseId)
  const safeLiveTaskId = normalizeAgentIdHint(liveTaskId)
  const transcript = await resolveTranscript(sessionId, toolUseId, [
    resolution.agentId ?? notification?.taskId ?? safeLiveTaskId,
  ])
  const transcriptMessages = transcript.messages
  const truncated = truncateSubagentMessages(transcriptMessages)
  const transcriptUsage = usageFromTranscriptMessages(transcriptMessages)
  const usage = mergeUsage(resolution.usage, transcriptUsage)
  const latestTranscriptTimestamp = latestTimestamp(
    ...transcriptMessages.map((message) => (
      isRecord(message) && typeof message.timestamp === 'string'
        ? message.timestamp
        : undefined
    )),
  )

  return {
    sessionId,
    toolUseId,
    agentId: resolution.agentId ?? transcript.agentId,
    ...(notification?.taskId || safeLiveTaskId
      ? { taskId: notification?.taskId || safeLiveTaskId }
      : {}),
    status: transcript.historyMode === 'interrupted' ? 'stopped' : statusFromResolution(resolution, notification, running),
    ...(transcript.compactCount ? { compactCount: transcript.compactCount } : {}),
    ...(transcript.historyMode ? { historyMode: transcript.historyMode } : {}),
    ...(resolution.description ? { description: resolution.description } : {}),
    ...(resolution.prompt ? { prompt: resolution.prompt } : {}),
    ...(notification?.summary ? { summary: notification.summary } : {}),
    ...(notification?.result || resolution.result
      ? { result: notification?.result || resolution.result }
      : {}),
    ...(notification?.outputFile ? { outputFile: notification.outputFile } : {}),
    ...(usage ? { usage } : {}),
    messages: truncated.messages,
    truncated: truncated.truncated,
    ...(latestTimestamp(resolution.updatedAt, notification?.timestamp, latestTranscriptTimestamp)
      ? { updatedAt: latestTimestamp(resolution.updatedAt, notification?.timestamp, latestTranscriptTimestamp) }
      : {}),
    source: transcriptMessages.length > 0
      ? 'subagent-jsonl'
      : safeLiveTaskId
        ? 'live-task'
        : 'session-history',
  }
}
