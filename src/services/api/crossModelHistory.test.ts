import { expect, test } from 'bun:test'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { prepareHistoryForModel } from './crossModelHistory.js'
import { anthropicToOpenaiChat } from '../../server/proxy/transform/anthropicToOpenaiChat.js'
import { anthropicToOpenaiResponses } from '../../server/proxy/transform/anthropicToOpenaiResponses.js'
import type { AnthropicRequest } from '../../server/proxy/transform/types.js'

test('switching models removes foreign reasoning without changing text, tools or stored messages', () => {
  const old = createAssistantMessage({ content: [
    { type: 'thinking', thinking: 'private', signature: 'old-signature' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'text', text: 'useful answer' },
    { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } },
  ] })
  old.message.model = 'old-model'
  const result = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }] })
  const original = JSON.stringify([old, result])
  const prepared = prepareHistoryForModel([old, result], 'new-model', x => x)
  expect(prepared[0]?.message.content).toEqual([
    { type: 'text', text: 'useful answer' },
    { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } },
  ])
  expect(prepared[1]).toBe(result)
  expect(JSON.stringify([old, result])).toBe(original)
})

test('same model and unknown source keep reasoning, including normalized aliases', () => {
  const old = createAssistantMessage({ content: [{ type: 'thinking', thinking: 'x', signature: 'sig' }, { type: 'text', text: 'ok' }] })
  old.message.model = 'MODEL'
  expect(prepareHistoryForModel([old], 'model', x => x.toLowerCase())[0]).toBe(old)
  old.message.model = ''
  expect(prepareHistoryForModel([old], 'other', x => x)[0]).toBe(old)
})

test('Gemini history keeps thought data across a model switch for signature-based tool calling', () => {
  const old = createAssistantMessage({ content: [
    { type: 'thinking', thinking: 'signed thought', signature: 'gemini-signature' },
    { type: 'tool_use', id: 'call-1', name: 'Read', input: {} },
  ] })
  old.message.model = 'gemini-2.5-flash'
  const prepared = prepareHistoryForModel([old], 'gemini-3-flash', x => x)
  expect(prepared[0]).toBe(old)
  expect(JSON.stringify(prepared)).toContain('gemini-signature')
})

test('foreign thinking-only fragments preserve the turn boundary', () => {
  const old = createAssistantMessage({ content: [{ type: 'thinking', thinking: 'x', signature: 'sig' }] })
  old.message.model = 'old'
  const next = createUserMessage({ content: 'continue' })
  const prepared = prepareHistoryForModel([old, next], 'new', x => x)
  expect(prepared[0]?.message.content).toEqual([{ type: 'text', text: '[Previous model reasoning omitted after model switch]', citations: [] }])
  expect(prepared[1]).toBe(next)
})

test('model switch keeps paired tool history usable in Anthropic, Chat and Responses', () => {
  const start = createUserMessage({ content: 'question' })
  const old = createAssistantMessage({ content: [
    { type: 'thinking', thinking: 'prior model', signature: 'foreign' },
    { type: 'tool_use', id: 'call-1', name: 'Read', input: { path: 'a' } },
  ] })
  old.message.model = 'old-model'
  const result = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'file contents' }] })
  const finish = createAssistantMessage({ content: [{ type: 'text', text: 'old answer' }] })
  finish.message.model = 'old-model'
  const next = createUserMessage({ content: 'new question' })
  const messages = prepareHistoryForModel([start, old, result, finish, next], 'new-model', x => x)
  const request = { model: 'new-model', max_tokens: 100, messages: messages.map(m => ({ role: m.type, content: m.message.content })) } as AnthropicRequest
  expect(JSON.stringify(request)).not.toContain('foreign')
  const chat = JSON.stringify(anthropicToOpenaiChat(request))
  const responses = JSON.stringify(anthropicToOpenaiResponses(request))
  for (const body of [JSON.stringify(request), chat, responses]) {
    expect(body).toContain('call-1')
    expect(body).toContain('file contents')
    expect(body).toContain('new question')
  }
})
