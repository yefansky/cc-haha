import type { BackgroundAgentTask } from '../types/chat'

export type SubagentProgress = {
  toolUseId: string
  agentId: string
  description: string
  startedAt: number
  updatedAt: number
  output?: string
  compacting?: boolean
  compactCount?: number
  preview?: string
  outputPatch?: { offset: number; text: string }
  outputTokensEstimate: number
  phase: 'waiting' | 'thinking' | 'responding' | 'tool' | 'finished'
}

export function parseSubagentProgress(data: unknown): SubagentProgress | null {
  if (!data || typeof data !== 'object') return null
  const p = data as SubagentProgress
  if (typeof p.toolUseId !== 'string' || !p.toolUseId || typeof p.agentId !== 'string' || !p.agentId ||
    typeof p.description !== 'string' || !['waiting', 'thinking', 'responding', 'tool', 'finished'].includes(p.phase) ||
    ![p.startedAt, p.updatedAt, p.outputTokensEstimate].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0) ||
    p.updatedAt < p.startedAt) return null
  if (p.compacting !== undefined && typeof p.compacting !== 'boolean') return null
  if (p.compactCount !== undefined && (!Number.isSafeInteger(p.compactCount) || p.compactCount < 0)) return null
  if (p.preview !== undefined && typeof p.preview !== 'string') return null
  if (p.output !== undefined || (p.outputPatch !== undefined &&
    (!p.outputPatch || !Number.isSafeInteger(p.outputPatch.offset) || p.outputPatch.offset < 0 ||
      typeof p.outputPatch.text !== 'string'))) return null
  return p.preview ? { ...p, preview: p.preview.slice(-4096) } : p
}

export function updateSubagentProgress(current: Record<string, SubagentProgress>, next: SubagentProgress) {
  const previous = current[next.toolUseId]
  if (previous && (previous.startedAt > next.startedAt ||
    (previous.startedAt === next.startedAt && (previous.updatedAt > next.updatedAt ||
      (previous.phase === 'finished' && next.phase !== 'finished'))))) return current
  const { outputPatch, ...progress } = next
  const prior = previous?.startedAt === next.startedAt && previous.agentId === next.agentId ? previous.output : undefined
  const output = outputPatch && outputPatch.offset <= (prior?.length ?? 0)
    ? (prior ?? '').slice(0, outputPatch.offset) + outputPatch.text
    : prior
  const result = { ...current, [next.toolUseId]: output ? { ...progress, output } : progress }
  const finished = Object.values(result).filter(p => p.phase === 'finished').sort((a, b) => b.updatedAt - a.updatedAt)
  for (const p of finished.slice(64)) delete result[p.toolUseId]
  return result
}

export function getRunningSubagentProgress(session?: {
  subagentProgress?: Record<string, SubagentProgress>
  backgroundAgentTasks?: Record<string, BackgroundAgentTask>
  stopAllSubagentsRequested?: boolean
  chatState: string
}) {
  return Object.values(session?.subagentProgress ?? {}).filter(progress => {
    if (progress.phase === 'finished' || session?.stopAllSubagentsRequested) return false
    const task = Object.values(session?.backgroundAgentTasks ?? {}).find(task => task.toolUseId === progress.toolUseId)
    return task ? task.status === 'running' : session?.chatState !== 'idle'
  })
}
