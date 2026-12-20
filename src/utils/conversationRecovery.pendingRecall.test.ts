import { describe, expect, test } from 'bun:test'
import type { Message } from '../types/message.js'
import type { LogOption } from '../types/logs.js'
import { createUserMessage } from './messages.js'
import { assertNoPendingRecallToolForResume, loadConversationForResume, PendingRecallToolResumeError } from './conversationRecovery.js'

const boundary = (v1 = true) => ({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary', compactMetadata: v1 ? { recallIndexV1: { version: 1, entries: [] } } : {} })
const call = (ids = ['a']) => ({ type: 'assistant', uuid: 'assistant', sessionId: 'session', message: { role: 'assistant', content: ids.map(id => ({ type: 'tool_use', id, name: 'test', input: {} })) } })
const result = (id = 'a', extra: Record<string, unknown> = {}) => ({ type: 'user', uuid: `result-${id}`, sessionId: 'session', sourceToolAssistantUUID: 'assistant', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '' }] }, ...extra })
const check = (rows: unknown[]) => assertNoPendingRecallToolForResume(rows as Message[])

describe('V1 resume checks pending tool calls before filtering', () => {
  test('blocks pending, wrong IDs, earlier results, and partial parallel results', () => {
    for (const rows of [[boundary(), call()], [boundary(), call(), result('b')], [boundary(), result(), call()], [boundary(), call(['a', 'b']), result()], [boundary(), call(['a', 'a']), result()], [boundary(), call([''])]]) {
      expect(() => check(rows)).toThrow(PendingRecallToolResumeError)
    }
  })
  test('accepts empty and failed results and all parallel results', () => {
    for (const rows of [[boundary(), call(), result()], [boundary(), call(), result('a', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'failed' }] } })], [boundary(), call(['a', 'b']), result(), result('b')]]) {
      expect(() => check(rows)).not.toThrow()
    }
  })
  test('other sessions, agents, synthetic rows, and wrong source assistant cannot pair', () => {
    for (const extra of [{sessionId: 'other'}, {agentId: 'agent'}, {isSidechain: true}, {isMeta: true}, {isVirtual: true}, {isSynthetic: true}, {isVisibleInTranscriptOnly: true}, {sourceToolAssistantUUID: 'other'}, {sourceToolAssistantUUID: ''}, {sourceToolAssistantUUID: null}]) {
      expect(() => check([boundary(), call(), result('a', extra)])).toThrow(PendingRecallToolResumeError)
    }
  })
  test('old histories, cropped earlier calls, and side agents are not blocked', () => {
    for (const rows of [[boundary(false), call()], [call()], [boundary(), call(), boundary(false)], [call(), boundary(), result()], [boundary(), {...call(), agentId: 'agent'}]]) {
      expect(() => check(rows)).not.toThrow()
    }
  })
  test('message discloses no tool details or identifiers', () => {
    try { check([boundary(), call()]); throw Error('expected block') } catch (error) {
      expect(error).toBeInstanceOf(PendingRecallToolResumeError)
      expect((error as Error).message).not.toContain('assistant')
      expect((error as Error).message).not.toContain('session')
      expect((error as Error).message).toContain('do not retry')
    }
  })

  test('applies resumeSessionAt without relying on an out-of-scope options object', async () => {
    const first = createUserMessage({ content: 'first' })
    const second = createUserMessage({ content: 'second' })
    const log = {
      date: new Date().toISOString(),
      messages: [first, second].map(message => ({
        ...message,
        cwd: process.cwd(),
        userType: 'external',
        sessionId: '',
        timestamp: new Date().toISOString(),
        version: '1',
      })),
      value: 0,
      created: new Date(),
      modified: new Date(),
      firstPrompt: 'first',
      messageCount: 2,
      isSidechain: false,
    } as LogOption

    const resumed = await loadConversationForResume(log, undefined, first.uuid)

    expect(resumed?.messages.some(message => message.uuid === first.uuid)).toBe(true)
    expect(resumed?.messages.some(message => message.uuid === second.uuid)).toBe(false)
  })
})
