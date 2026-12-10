import { expect, test } from 'bun:test'
import { addCacheBreakpoints } from './claude.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'

test('diagnoses pinned index after removing the synthetic deferred-tools prefix', () => {
  const priorUser = createUserMessage({ content: 'fixture prior user' })
  const priorAssistant = createAssistantMessage({ content: [{ type: 'text', text: 'fixture prior assistant' }] })
  const targetUser = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'fixture-tool', content: 'fixture result' }] })
  const before = [createUserMessage({ content: '<available-deferred-tools>\nTodoWrite\n</available-deferred-tools>', isMeta: true }), priorUser, priorAssistant, targetUser]
  const after = [priorUser, priorAssistant, targetUser]
  const pinned = [{ userMessageIndex: 3, block: { type: 'cache_edits', edits: [{ type: 'delete', cache_reference: 'fixture-ref' }] } }] as never
  const beforeInput = JSON.stringify(before), afterInput = JSON.stringify(after)
  const beforeResult = addCacheBreakpoints(before, true, 'sdk', true, null, pinned)
  const afterResult = addCacheBreakpoints(after, true, 'sdk', true, null, pinned)
  const editLocations = (messages: typeof beforeResult) => messages.flatMap((message, index) =>
    Array.isArray(message.content) && message.content.some(block => block.type === 'cache_edits') ? [index] : [],
  )
  expect(editLocations(beforeResult)).toEqual([3])
  expect(JSON.stringify(beforeResult[3])).toContain('fixture-tool')
  expect(editLocations(afterResult)).toEqual([])
  expect(JSON.stringify(afterResult[2])).toContain('fixture-tool')
  expect(JSON.stringify(before)).toBe(beforeInput)
  expect(JSON.stringify(after)).toBe(afterInput)
})
