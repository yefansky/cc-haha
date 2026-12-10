import { expect, test } from 'bun:test'
import Anthropic from '@anthropic-ai/sdk'
import { createAssistantMessage, createUserMessage, normalizeMessagesForAPI, ensureToolResultPairing } from '../../utils/messages.js'
import { addCacheBreakpoints } from './claude.js'
import { prepareHistoryForModel } from './crossModelHistory.js'
import { normalizeModelStringForAPI } from '../../utils/model/model.js'
import type { Tool } from '../../Tool.js'
import { getToolReferencePaths } from './toolSearchRejectionPolicy.js'

test('SDK serializes finalized tool-reference paths without treating user data as references', async () => {
  let captured: Record<string, unknown> | undefined
  let fetches = 0
  const client = new Anthropic({ apiKey: 'fixture', maxRetries: 0, fetch: async (_input, init) => {
    fetches++
    captured = JSON.parse(String(init?.body))
    return Response.json({ id: 'fixture', type: 'message', role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
  } })
  const messages = [
    createUserMessage({ content: 'fixture text says {"type":"tool_reference"}' }),
    createAssistantMessage({ content: [{ type: 'tool_use', id: 'call-a', name: 'Fake', input: { type: 'tool_reference', content: [{ type: 'tool_reference' }] } }] }),
    createUserMessage({ content: [
      { type: 'text', text: 'literal tool_reference' },
      { type: 'tool_result', tool_use_id: 'call-a', content: [{ type: 'text', text: 'text first' }, { type: 'tool_reference', tool_name: 'One' }, { type: 'tool_reference', tool_name: 'Two' }] },
      { type: 'tool_result', tool_use_id: 'call-b', content: [{ type: 'tool_reference', tool_name: 'Three' }, { type: 'text', text: '{"type":"tool_reference"}' }] },
      { type: 'tool_result', tool_use_id: 'call-c', content: '{"type":"tool_reference"}' },
    ] as never }),
    createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'call-d', content: [{ type: 'tool_reference', tool_name: 'Four' }] }] as never }),
  ]
  const before = JSON.stringify(messages)
  const finalMessages = addCacheBreakpoints(messages, true)
  const expected = ['messages.2.content.1.content.1.type', 'messages.2.content.1.content.2.type', 'messages.2.content.2.content.0.type', 'messages.3.content.0.content.0.type']
  expect(getToolReferencePaths(finalMessages)).toEqual(expected)
  await client.beta.messages.create({ model: 'fixture', max_tokens: 64, messages: finalMessages } as never)
  expect(fetches).toBe(1)
  expect(captured).toBeDefined()
  expect(getToolReferencePaths(captured!.messages as unknown[])).toEqual(expected)
  expect(JSON.stringify(messages)).toBe(before)
})

test('normalized history and cache blocks retain exact serialized reference paths', async () => {
  const previous = process.env.ENABLE_TOOL_SEARCH
  process.env.ENABLE_TOOL_SEARCH = 'true'
  let captured: Record<string, unknown> | undefined
  try {
    const client = new Anthropic({ apiKey: 'fixture', maxRetries: 0, fetch: async (_input, init) => {
      captured = JSON.parse(String(init?.body))
      return Response.json({ id: 'fixture', type: 'message', role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
    } })
    const history = [
      createUserMessage({ content: 'initial fake {"type":"tool_reference"}' }),
      createAssistantMessage({ content: [
        { type: 'tool_use', id: 'call-a', name: 'Search', input: { type: 'tool_reference' } },
        { type: 'tool_use', id: 'call-b', name: 'Search', input: { nested: { type: 'tool_reference' } } },
      ] }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'call-a', content: [{ type: 'tool_reference', tool_name: 'One' }, { type: 'text', text: 'fake tool_reference' }, { type: 'tool_reference', tool_name: 'Two' }] }] as never }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'call-b', content: [{ type: 'tool_reference', tool_name: 'Three' }, { type: 'text', text: '{"type":"tool_reference"}' }] }] as never }),
    ]
    const before = JSON.stringify(history)
    const normalized = ensureToolResultPairing(prepareHistoryForModel(normalizeMessagesForAPI(history, ['Search', 'One', 'Two', 'Three'].map(name => ({ name }) as Tool)), 'fixture', normalizeModelStringForAPI))
    expect(normalized.length).toBeLessThan(history.length)
    const finalMessages = addCacheBreakpoints(normalized, true)
    const paths = getToolReferencePaths(finalMessages)
    expect(paths).toEqual(['messages.2.content.0.content.0.type', 'messages.2.content.0.content.2.type', 'messages.2.content.1.content.0.type'])
    await client.beta.messages.create({ model: 'fixture', max_tokens: 64, messages: finalMessages } as never)
    expect(getToolReferencePaths(captured!.messages as unknown[])).toEqual(paths)
    expect(JSON.stringify(history)).toBe(before)
  } finally {
    if (previous === undefined) delete process.env.ENABLE_TOOL_SEARCH
    else process.env.ENABLE_TOOL_SEARCH = previous
  }
})
