import { expect, test } from 'bun:test'
import Anthropic from '@anthropic-ai/sdk'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { addCacheBreakpoints } from './claude.js'

// Test-only extractor: it takes the finalized SDK messages shape, not raw
// conversation objects. It deliberately does not recursively scan user data.
function referencePaths(messages: readonly unknown[]): string[] {
  const paths: string[] = []
  messages.forEach((message, i) => {
    if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'user' || !('content' in message) || !Array.isArray(message.content)) return
    message.content.forEach((block: unknown, j: number) => {
      if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'tool_result' || !('content' in block) || !Array.isArray(block.content)) return
      block.content.forEach((entry: unknown, k: number) => {
        if (entry && typeof entry === 'object' && 'type' in entry && entry.type === 'tool_reference') paths.push(`messages.${i}.content.${j}.content.${k}.type`)
      })
    })
  })
  return paths
}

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
  expect(referencePaths(finalMessages)).toEqual(expected)
  await client.beta.messages.create({ model: 'fixture', max_tokens: 64, messages: finalMessages } as never)
  expect(fetches).toBe(1)
  expect(captured).toBeDefined()
  expect(referencePaths(captured!.messages as unknown[])).toEqual(expected)
  expect(JSON.stringify(messages)).toBe(before)
})
