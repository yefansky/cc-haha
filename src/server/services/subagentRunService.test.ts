import { afterEach, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  getSubagentRunByTool,
  resolveSubagentRunFromMessages,
  truncateSubagentMessages,
} from './subagentRunService.js'
import type { MessageEntry } from './sessionService.js'
import { activeAgentTasks, trackSynchronousAgentCalls } from '../ws/agentTaskState.js'

let tmpDir: string | null = null

async function setupTmpConfigDir(): Promise<string> {
  tmpDir = path.join(os.tmpdir(), `subagent-run-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fs.mkdir(path.join(tmpDir, 'projects'), { recursive: true })
  process.env.CLAUDE_CONFIG_DIR = tmpDir
  return tmpDir
}

async function writeSessionFile(
  projectDir: string,
  sessionId: string,
  entries: Record<string, unknown>[],
): Promise<void> {
  if (!tmpDir) throw new Error('tmpDir not initialized')
  const dir = path.join(tmpDir, 'projects', projectDir)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, `${sessionId}.jsonl`),
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf-8',
  )
}

async function writeSubagentTranscriptFile(
  projectDir: string,
  sessionId: string,
  agentId: string,
  entries: Record<string, unknown>[],
): Promise<void> {
  if (!tmpDir) throw new Error('tmpDir not initialized')
  const dir = path.join(tmpDir, 'projects', projectDir, sessionId, 'subagents')
  await fs.mkdir(dir, { recursive: true })
  const normalizedAgentId = agentId.startsWith('agent-') ? agentId : `agent-${agentId}`
  await fs.writeFile(
    path.join(dir, `${normalizedAgentId}.jsonl`),
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf-8',
  )
}

function makeAgentToolUseEntry(toolUseId: string, name = 'Agent'): Record<string, unknown> {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: toolUseId,
        name,
        input: { description: 'Explore repo', prompt: 'Read files' },
      }],
    },
    uuid: 'assistant-agent-use',
    timestamp: '2026-01-01T00:00:01.000Z',
  }
}

function makeAgentToolResultEntry(toolUseId: string, agentId: string): Record<string, unknown> {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: [{
          type: 'text',
          text: `Finished exploring the repo\nagentId: ${agentId}\n<usage>input_tokens: 7\noutput_tokens: 11\ntotal_tokens: 18</usage>`,
        }],
      }],
    },
    uuid: 'user-agent-result',
    timestamp: '2026-01-01T00:00:03.000Z',
  }
}

function makeOneShotAgentToolResultEntry(toolUseId: string): Record<string, unknown> {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: [{ type: 'text', text: 'Finished exploring the repo' }],
      }],
    },
    uuid: 'user-one-shot-agent-result',
    timestamp: '2026-01-01T00:00:05.000Z',
  }
}

function makeTaskNotificationEntry(
  toolUseId: string,
  taskId: string,
  status: 'completed' | 'failed' | 'stopped',
): Record<string, unknown> {
  return {
    type: 'cc-haha-task-notification',
    isMeta: true,
    taskNotification: {
      taskId,
      toolUseId,
      status,
      summary: 'Agent completed',
    },
    timestamp: '2026-01-01T00:00:06.000Z',
  }
}

describe('subagentRunService helpers', () => {
  it('does not merge multiple executions that reuse a tool ID', () => {
    const call = (id: string) => ({ id, type: 'tool_use', content: [{ type: 'tool_use', id: 'same', name: 'Agent', input: {} }] })
    expect(resolveSubagentRunFromMessages([call('first'), call('second')] as MessageEntry[], 'same')).toBeNull()
  })
  it('resolves agentId, description, and prompt from parent Agent messages by toolUseId', () => {
    const messages = [
      {
        id: 'assistant-agent-use',
        type: 'tool_use',
        content: [{
          type: 'tool_use',
          id: 'tool-1',
          name: 'Agent',
          input: { description: 'Explore repo', prompt: 'Read files' },
        }],
        timestamp: '2026-01-01T00:00:01.000Z',
      },
      {
        id: 'user-agent-result',
        type: 'tool_result',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: [{ type: 'text', text: 'agentId: abc123\nStarted' }],
        }],
        timestamp: '2026-01-01T00:00:02.000Z',
      },
    ] as MessageEntry[]

    expect(resolveSubagentRunFromMessages(messages, 'tool-1')).toMatchObject({
      agentId: 'abc123',
      description: 'Explore repo',
      prompt: 'Read files',
    })
  })

  it('does not truncate transcripts with at most 1000 messages', () => {
    const messages = Array.from({ length: 1000 }, (_, index) => ({ id: String(index) }))

    const result = truncateSubagentMessages(messages)

    expect(result).toEqual({ messages, truncated: false })
  })

  it('retains middle assistant output in long runs', () => {
    const middle = { id: 'middle', type: 'assistant', content: [{ type: 'text', text: 'middle result' }] }
    const messages = Array.from({ length: 1200 }, (_, i) => i === 100 ? middle : { id: String(i) })
    expect(truncateSubagentMessages(messages).messages[50]).toEqual(middle)
  })

  it('truncates long transcripts to first 50 and latest 950 entries', () => {
    const messages = Array.from({ length: 1200 }, (_, index) => ({ id: String(index) }))

    const result = truncateSubagentMessages(messages)

    expect(result.truncated).toBe(true)
    expect(result.messages).toHaveLength(1000)
    expect(result.messages[0]).toEqual({ id: '0' })
    expect(result.messages[49]).toEqual({ id: '49' })
    expect(result.messages[50]).toEqual({ id: '250' })
    expect(result.messages[999]).toEqual({ id: '1199' })
  })
})

describe('getSubagentRunByTool', () => {
  it('keeps an evidenced synchronous run live while its tool call has not reached the transcript', async () => {
    await setupTmpConfigDir()
    const sessionId = 'edededed-aaaa-bbbb-cccc-eeeeeeeeeeee'
    await writeSessionFile('-tmp-inflight-agent', sessionId, [])
    trackSynchronousAgentCalls(sessionId, { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Agent', id: 'inflight' } } })
    try {
      expect(await getSubagentRunByTool(sessionId, 'inflight')).toMatchObject({ status: 'running', source: 'live-task', messages: [] })
    } finally {
      trackSynchronousAgentCalls(sessionId, { type: 'result' })
    }
    expect(await getSubagentRunByTool(sessionId, 'inflight')).toBeNull()
  })
  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true })
      tmpDir = null
    }
    delete process.env.CLAUDE_CONFIG_DIR
  })

  it('keeps two completed historical runs linked to their own transcript without notifications', async () => {
    await setupTmpConfigDir()
    const sessionId = '11111111-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-multiple-historical-subagents'
    const entries: Record<string, unknown>[] = []
    for (const [index, name] of ['Agent', 'Task'].entries()) {
      entries.push(
        { ...makeAgentToolUseEntry(`tool-${index}`, name), uuid: `use-${index}` },
        { ...makeAgentToolResultEntry(`tool-${index}`, `child-${index}`), uuid: `result-${index}` },
      )
      await writeSubagentTranscriptFile(projectDir, sessionId, `child-${index}`, [{
        type: 'assistant', uuid: `child-answer-${index}`, timestamp: '2026-01-01T00:00:06.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: `Distinct review ${index}` }] },
      }])
    }
    await writeSessionFile(projectDir, sessionId, entries)
    for (const index of [0, 1]) {
      const run = await getSubagentRunByTool(sessionId, `tool-${index}`)
      expect(run).toMatchObject({ toolUseId: `tool-${index}`, agentId: `child-${index}`, status: 'completed', source: 'subagent-jsonl' })
      expect(run?.messages).toHaveLength(1)
      expect(run?.messages[0]?.content).toEqual([{ type: 'text', text: `Distinct review ${index}` }])
    }
  })

  it.each(['Agent', 'Task'])('returns persisted %s subagent transcript without live task state', async (toolName) => {
    await setupTmpConfigDir()
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'
    const agentId = 'abc123'

    await writeSessionFile(projectDir, sessionId, [
      makeAgentToolUseEntry(toolUseId, toolName),
      makeAgentToolResultEntry(toolUseId, agentId),
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>tool-1</tool-use-id>\n<status>completed</status>\n<summary>Agent completed</summary>\n<result>Finished exploring the repo</result>\n<output-file>/tmp/agent.out</output-file>\n</task-notification>',
        },
        uuid: 'task-notification',
        timestamp: '2026-01-01T00:00:04.000Z',
      },
    ])
    await writeSubagentTranscriptFile(projectDir, sessionId, agentId, [
      {
        type: 'user',
        message: { role: 'user', content: 'Read the source' },
        uuid: 'subagent-user',
        timestamp: '2026-01-01T00:00:05.000Z',
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Found the service seam' }],
          usage: { input_tokens: 13, output_tokens: 17 },
        },
        uuid: 'subagent-assistant',
        timestamp: '2026-01-01T00:00:06.000Z',
      },
    ])

    const result = await getSubagentRunByTool(sessionId, toolUseId)

    expect(result).toMatchObject({
      sessionId,
      toolUseId,
      agentId,
      taskId: 'task-1',
      status: 'completed',
      description: 'Explore repo',
      prompt: 'Read files',
      summary: 'Agent completed',
      result: 'Finished exploring the repo',
      outputFile: '/tmp/agent.out',
      usage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 },
      truncated: false,
      updatedAt: '2026-01-01T00:00:06.000Z',
      source: 'subagent-jsonl',
    })
    expect(result?.messages).toHaveLength(2)
    expect(result?.messages[0]).toMatchObject({
      type: 'user',
      content: 'Read the source',
      isSidechain: undefined,
    })
    expect(result?.messages[1]).toMatchObject({
      type: 'assistant',
      content: [{ type: 'text', text: 'Found the service seam' }],
      usage: { input_tokens: 13, output_tokens: 17 },
    })
  })

  it('does not reopen another tool via a stale task hint and marks a cut prefix stopped', async () => {
    const root = await setupTmpConfigDir()
    const sessionId = 'eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-cut'
    await writeSessionFile(projectDir, sessionId, [makeAgentToolUseEntry('tool-1')])
    await writeSubagentTranscriptFile(projectDir, sessionId, 'abc123', [{
      type: 'user', message: { role: 'user', content: 'prefix' }, uuid: 'u',
      timestamp: '2026-01-01T00:00:00.000Z',
    }])
    const meta = path.join(root, 'projects', projectDir, sessionId, 'subagents', 'agent-abc123.meta.json')
    await fs.writeFile(meta, JSON.stringify({ toolUseId: 'other', historyMode: 'interrupted' }))
    expect((await getSubagentRunByTool(sessionId, 'tool-1', 'abc123'))?.messages).toHaveLength(0)
    await fs.writeFile(meta, JSON.stringify({ toolUseId: 'tool-1', historyMode: 'interrupted' }))
    expect(await getSubagentRunByTool(sessionId, 'tool-1', 'abc123')).toMatchObject({
      status: 'stopped', historyMode: 'interrupted', messages: [{ content: 'prefix' }],
    })
  })

  it('uses a task id as a transcript hint without assuming the run is active', async () => {
    await setupTmpConfigDir()
    const sessionId = 'eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'
    const agentId = 'abc123'

    await writeSessionFile(projectDir, sessionId, [
      makeAgentToolUseEntry(toolUseId),
    ])
    await writeSubagentTranscriptFile(projectDir, sessionId, agentId, [
      {
        type: 'user',
        message: { role: 'user', content: 'Read the source' },
        uuid: 'subagent-user',
        timestamp: '2026-01-01T00:00:02.000Z',
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'subagent-tool-1',
            name: 'Read',
            input: { file_path: '/tmp/example.ts' },
          }],
        },
        uuid: 'subagent-assistant-tool',
        timestamp: '2026-01-01T00:00:03.000Z',
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'subagent-tool-1',
            content: 'export const ready = true',
          }],
        },
        uuid: 'subagent-tool-result',
        timestamp: '2026-01-01T00:00:04.000Z',
      },
    ])

    const result = await getSubagentRunByTool(sessionId, toolUseId, agentId)

    expect(result).toMatchObject({
      sessionId,
      toolUseId,
      agentId,
      taskId: agentId,
      status: 'unknown',
      source: 'subagent-jsonl',
    })
    expect(result?.messages).toHaveLength(3)
    expect(result?.messages[1]).toMatchObject({
      type: 'tool_use',
      content: [{ type: 'tool_use', id: 'subagent-tool-1', name: 'Read' }],
    })
    expect(result?.messages[2]).toMatchObject({
      type: 'tool_result',
      content: [{ type: 'tool_result', tool_use_id: 'subagent-tool-1' }],
    })
    trackSynchronousAgentCalls(sessionId, makeAgentToolUseEntry(toolUseId))
    expect((await getSubagentRunByTool(sessionId, toolUseId, agentId))?.status).toBe('running')
    trackSynchronousAgentCalls(sessionId, makeAgentToolResultEntry(toolUseId, agentId))
    expect((await getSubagentRunByTool(sessionId, toolUseId, agentId))?.status).toBe('unknown')
  })

  it('uses the terminal notification task id when a one-shot result omits agentId', async () => {
    await setupTmpConfigDir()
    const sessionId = 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'
    const agentId = 'abc123'

    await writeSessionFile(projectDir, sessionId, [
      makeAgentToolUseEntry(toolUseId),
      makeOneShotAgentToolResultEntry(toolUseId),
      makeTaskNotificationEntry(toolUseId, agentId, 'completed'),
    ])
    await writeSubagentTranscriptFile(projectDir, sessionId, agentId, [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'subagent-tool-1', name: 'Read', input: {} }],
        },
        uuid: 'subagent-assistant-tool',
        timestamp: '2026-01-01T00:00:03.000Z',
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'subagent-tool-1', content: 'done' }],
        },
        uuid: 'subagent-tool-result',
        timestamp: '2026-01-01T00:00:04.000Z',
      },
    ])

    const result = await getSubagentRunByTool(sessionId, toolUseId)

    expect(result).toMatchObject({
      agentId,
      taskId: agentId,
      status: 'completed',
      source: 'subagent-jsonl',
    })
    expect(result?.messages).toHaveLength(2)
  })

  it('requires a live registration after an async launch acknowledgement', async () => {
    await setupTmpConfigDir()
    const sessionId = 'abababab-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'
    const agentId = 'abc123'

    await writeSessionFile(projectDir, sessionId, [
      makeAgentToolUseEntry(toolUseId),
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: `Async agent launched successfully.\nagentId: ${agentId}\nThe agent is working in the background.`,
          }],
        },
        uuid: 'async-launch-result',
        timestamp: '2026-01-01T00:00:02.000Z',
      },
    ])

    const result = await getSubagentRunByTool(sessionId, toolUseId, agentId)

    expect(result).toMatchObject({
      agentId,
      taskId: agentId,
      status: 'unknown',
      source: 'live-task',
    })
    activeAgentTasks.set(sessionId, new Map([[agentId, { taskId: agentId, toolUseId, taskType: 'local_agent', stopIntent: false, stopRequested: false, localStopConfirmed: false, bookendPending: false, finalizationRetryCount: 0 }]]))
    try {
      expect((await getSubagentRunByTool(sessionId, toolUseId, agentId))?.status).toBe('running')
    } finally {
      activeAgentTasks.delete(sessionId)
    }
  })

  it('ignores unsafe live task ids instead of using them as transcript paths', async () => {
    await setupTmpConfigDir()
    const sessionId = 'cdcdcdcd-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'
    await writeSessionFile(projectDir, sessionId, [makeAgentToolUseEntry(toolUseId)])

    const result = await getSubagentRunByTool(sessionId, toolUseId, 'agent-/../../outside')

    expect(result).toMatchObject({
      agentId: null,
      status: 'unknown',
      source: 'session-history',
    })
    expect(result?.taskId).toBeUndefined()
    expect(result?.messages).toEqual([])
  })

  it('does not report usage when parent and transcript usage are unknown', async () => {
    await setupTmpConfigDir()
    const sessionId = 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'
    const agentId = 'abc123'

    await writeSessionFile(projectDir, sessionId, [
      makeAgentToolUseEntry(toolUseId),
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: `Finished exploring the repo\nagentId: ${agentId}`,
          }],
        },
        uuid: 'user-agent-result-without-usage',
        timestamp: '2026-01-01T00:00:03.000Z',
      },
    ])
    await writeSubagentTranscriptFile(projectDir, sessionId, agentId, [
      {
        type: 'user',
        message: { role: 'user', content: 'Read the source' },
        uuid: 'subagent-user',
        timestamp: '2026-01-01T00:00:05.000Z',
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Found the service seam' }],
        },
        uuid: 'subagent-assistant',
        timestamp: '2026-01-01T00:00:06.000Z',
      },
    ])

    const result = await getSubagentRunByTool(sessionId, toolUseId)

    expect(result?.usage).toBeUndefined()
  })

  it('marks parent Agent tool errors as failed when no task notification overrides them', async () => {
    await setupTmpConfigDir()
    const sessionId = 'dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee'
    const projectDir = '-tmp-subagent-run'
    const toolUseId = 'tool-1'

    await writeSessionFile(projectDir, sessionId, [
      makeAgentToolUseEntry(toolUseId),
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: "Agent type 'general' not found",
            is_error: true,
          }],
        },
        uuid: 'user-agent-error-result',
        timestamp: '2026-01-01T00:00:03.000Z',
      },
    ])

    const result = await getSubagentRunByTool(sessionId, toolUseId)

    expect(result).toMatchObject({
      sessionId,
      toolUseId,
      status: 'failed',
      result: "Agent type 'general' not found",
      source: 'session-history',
    })
  })

  it('returns null when the parent Agent tool use is not present', async () => {
    await setupTmpConfigDir()
    const sessionId = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
    await writeSessionFile('-tmp-subagent-run', sessionId, [
      makeAgentToolResultEntry('tool-1', 'abc123'),
    ])

    await expect(getSubagentRunByTool(sessionId, 'tool-1')).resolves.toBeNull()
  })
})
