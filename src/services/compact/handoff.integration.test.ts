import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile, link, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { getSessionId, getSessionProjectDir, isSessionPersistenceDisabled, setSessionPersistenceDisabled, switchSession } from '../../bootstrap/state.js'
import { getAgentTranscriptPath, getTranscriptPath } from '../../utils/sessionStorage.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import { HistoryRecallTool } from '../../tools/HistoryRecallTool/HistoryRecallTool.js'
import { prepareCompactHandoff } from './handoff.js'

test('persisted main and child history are checked with recall permissions and no hard links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compact-handoff-'))
  const previous = getSessionProjectDir(), sid = getSessionId(), disabled = isSessionPersistenceDisabled()
  try {
    switchSession(randomUUID() as typeof sid, dir); setSessionPersistenceDisabled(false)
    const permissions = { ...getEmptyToolPermissionContext(), additionalWorkingDirectories: new Map([[dir, { path: dir, source: 'session' }]]) }
    const context = { options: { tools: [FileReadTool, HistoryRecallTool] }, abortController: new AbortController(), messages: [{ type: 'user', uuid: 'human' }], getAppState: () => ({ toolPermissionContext: permissions }) } as unknown as ToolUseContext
    const make = (agentId?: string) => [
      { type: 'user', uuid: 'human', parentUuid: null, sessionId: getSessionId(), ...(agentId ? { agentId, isSidechain: true } : { isSidechain: false }), message: { role: 'user', content: 'original request' } },
      { type: 'progress', uuid: 'progress', parentUuid: 'human', sessionId: getSessionId(), ...(agentId ? { agentId, isSidechain: true } : { isSidechain: false }) },
    ].map(row => JSON.stringify(row)).join('\n')
    const main = getTranscriptPath(); await writeFile(main, make())
    const granted = permissions.additionalWorkingDirectories
    permissions.additionalWorkingDirectories = new Map()
    expect(await prepareCompactHandoff(context.messages, context)).toContain('could not be verified')
    permissions.additionalWorkingDirectories = granted
    expect(await prepareCompactHandoff(context.messages, context)).toContain('human')
    permissions.alwaysDenyRules = { session: ['Read'] }
    expect(await prepareCompactHandoff(context.messages, context)).toContain('could not be verified')
    permissions.alwaysDenyRules = {}
    context.options.tools = [FileReadTool]
    expect(await prepareCompactHandoff(context.messages, context)).toContain('could not be verified')
    context.options.tools = [FileReadTool, HistoryRecallTool]
    context.agentId = 'child' as ToolUseContext['agentId']
    const child = getAgentTranscriptPath(context.agentId!); await mkdir(dirname(child), { recursive: true }); await writeFile(child, make('child'))
    expect(await prepareCompactHandoff(context.messages, context)).toContain('human')
    const hardlink = join(dir, 'link'); await link(child, hardlink)
    expect(await prepareCompactHandoff(context.messages, context)).toContain('could not be verified')
    await unlink(hardlink)
    setSessionPersistenceDisabled(true)
    expect(await prepareCompactHandoff(context.messages, context)).toContain('could not be verified')
  } finally {
    switchSession(sid, previous); setSessionPersistenceDisabled(disabled); await rm(dir, { recursive: true, force: true })
  }
})

test('actual transcript writer produces usable main and child anchors', async () => {
  const { recordTranscript, recordSidechainTranscript, resetProjectForTesting } = await import('../../utils/sessionStorage.js')
  const { createUserMessage, createCompactBoundaryMessage } = await import('../../utils/messages.js')
  const dir = await mkdtemp(join(tmpdir(), 'compact-real-writer-'))
  const previous = getSessionProjectDir(), sid = getSessionId(), disabled = isSessionPersistenceDisabled()
  const saved = process.env.TEST_ENABLE_SESSION_PERSISTENCE
  try {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'; resetProjectForTesting()
    switchSession(randomUUID() as typeof sid, dir); setSessionPersistenceDisabled(false)
    const permissions = { ...getEmptyToolPermissionContext(), additionalWorkingDirectories: new Map([[dir, { path: dir, source: 'session' }]]) }
    const first = createUserMessage({ content: 'original goal' })
    const boundary = createCompactBoundaryMessage('auto', 100, first.uuid)
    const last = createUserMessage({ content: 'latest correction' })
    await recordTranscript([first, boundary, last])
    const context = { options: { tools: [FileReadTool, HistoryRecallTool] }, abortController: new AbortController(), messages: [first, boundary, last], getAppState: () => ({ toolPermissionContext: permissions }) } as unknown as ToolUseContext
    const handoff = await prepareCompactHandoff(context.messages, context)
    expect(handoff).toContain(first.uuid); expect(handoff).toContain(last.uuid)
    const child = createUserMessage({ content: 'child assignment' })
    context.agentId = 'child' as ToolUseContext['agentId']; context.messages = [child]
    await recordSidechainTranscript([child], context.agentId)
    expect(await prepareCompactHandoff(context.messages, context)).toContain(child.uuid)
  } finally {
    resetProjectForTesting(); switchSession(sid, previous); setSessionPersistenceDisabled(disabled)
    if (saved === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE; else process.env.TEST_ENABLE_SESSION_PERSISTENCE = saved
    await rm(dir, { recursive: true, force: true })
  }
})
