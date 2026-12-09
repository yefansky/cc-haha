import { expect, test } from 'bun:test'
import { createAssistantMessage, ensureToolResultPairing, normalizeContentFromAPI, SYNTHETIC_TOOL_RESULT_PLACEHOLDER } from './messages.js'
import { isInvalidToolInput } from './invalidToolInput.js'

test('persisted invalid input has no raw text, and missing result is repaired as an error', () => {
  const [block] = normalizeContentFromAPI([{ type: 'tool_use', id: 'invalid-1', name: 'Fixture', input: '{"secret":"private' } as never], [])
  if (block?.type !== 'tool_use') throw new Error('expected tool')
  expect(isInvalidToolInput(block.input)).toBe(true)
  const persisted = JSON.stringify(createAssistantMessage({ content: [block] }))
  expect(persisted).not.toContain('private')
  const restored = JSON.parse(persisted)
  expect(isInvalidToolInput(restored.message.content[0].input)).toBe(false)
  const repaired = ensureToolResultPairing([restored])
  expect(JSON.stringify(repaired)).toContain(SYNTHETIC_TOOL_RESULT_PLACEHOLDER)
  expect(JSON.stringify(repaired)).toContain('invalid-1')
  expect(JSON.stringify(repaired)).toContain('is_error')
})
