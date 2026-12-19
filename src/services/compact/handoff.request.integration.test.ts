import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { getSessionId, getSessionProjectDir, isSessionPersistenceDisabled, setSessionPersistenceDisabled, switchSession } from '../../bootstrap/state.js'
import { getTranscriptPath } from '../../utils/sessionStorage.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import { HistoryRecallTool } from '../../tools/HistoryRecallTool/HistoryRecallTool.js'
import { createUserMessage } from '../../utils/messages.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { queryModelWithStreaming } from '../api/claude.js'
import { buildPostCompactMessages, compactConversation, partialCompactConversation } from './compact.js'

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
const response = event('message_start', { type: 'message_start', message: { id: 'mock', type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }) + event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) + event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '<summary>Assigned work continues.</summary>' } }) + event('content_block_stop', { type: 'content_block_stop', index: 0 }) + event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }) + event('message_stop', { type: 'message_stop' })

test.each(['full', 'from', 'up_to'] as const)('%s compression sends the verified source entry', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'compact-request-'))
  const session = getSessionId(), previous = getSessionProjectDir(), disabled = isSessionPersistenceDisabled()
  const keys = ['NODE_ENV','CLAUDE_CONFIG_DIR','ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'] as const
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }; const macro = globals.MACRO
  let received: any
  const requests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) { received = await req.json(); requests.push(received); return new Response(response, { headers: { 'content-type': 'text/event-stream' } }) } })
  try {
    globals.MACRO = { BUILD_TIME: '' }; process.env.NODE_ENV = 'production'; process.env.CLAUDE_CONFIG_DIR = dir
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`; process.env.ANTHROPIC_API_KEY = 'fixture-key'
    delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.CLAUDE_CODE_USE_BEDROCK; delete process.env.CLAUDE_CODE_USE_VERTEX; delete process.env.CLAUDE_CODE_USE_FOUNDRY
    enableConfigs(); switchSession(randomUUID() as typeof session, dir); setSessionPersistenceDisabled(false)
    const original = createUserMessage({ content: 'Do not edit outside the assigned directory.' })
    const permissions = { ...getEmptyToolPermissionContext(), additionalWorkingDirectories: new Map([[dir, { path: dir, source: 'session' }]]) }
    const context = { options: { tools: [FileReadTool, HistoryRecallTool], mainLoopModel: 'test-model', mcpClients: [], agentDefinitions: { activeAgents: [] }, isNonInteractiveSession: true }, readFileState: new Map(), abortController: new AbortController(), messages: [original], getAppState: () => ({ toolPermissionContext: permissions, tasks: {} }) } as unknown as ToolUseContext
    await mkdir(dir, { recursive: true }); await writeFile(getTranscriptPath(), JSON.stringify({ ...original, parentUuid: null, sessionId: getSessionId(), isSidechain: false }) + '\n')
    const cache = { systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {}, toolUseContext: context, forkContextMessages: [original] }
    const compactedResult = mode === 'full'
      ? await compactConversation([original], context, cache, true)
      : await partialCompactConversation([original], mode === 'from' ? 0 : 1, context, cache, undefined, mode)
    const compacted = buildPostCompactMessages(compactedResult)
    for await (const _ of queryModelWithStreaming({ messages: compacted, systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [FileReadTool, HistoryRecallTool], signal: new AbortController().signal, options: { model: 'test-model', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => permissions } })) {}
    expect(requests.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(requests[0].messages)).toContain('Do not edit outside the assigned directory.')
    const sent = JSON.stringify(received.messages)
    expect(JSON.stringify(received.tools)).toContain('HistoryRecall')
    expect(sent).toContain(original.uuid)
    expect(sent).toContain('Assigned work continues')
    expect(sent).not.toContain('Do not edit outside the assigned directory.')
  } finally {
    for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k] }
    if (macro === undefined) delete globals.MACRO; else globals.MACRO = macro
    switchSession(session, previous); setSessionPersistenceDisabled(disabled); server.stop(true); await rm(dir, { recursive: true, force: true })
  }
}, 15000)
