import { expect, test } from 'bun:test'
import { parseAzureOpenAIResponse } from './azureOpenAI.js'
import { isInvalidToolInput } from '../../utils/invalidToolInput.js'

test.each(['{"secret":"DO-NOT-ECHO', 'null', '[]', '42', '"text"'])('Azure rejects invalid arguments without persisting them: %s', raw => {
  const result = parseAzureOpenAIResponse({ status: 'completed', output: [{ type: 'function_call', name: 'Fixture', arguments: raw }] })
  const block = result.content[0]
  if (block?.type !== 'tool_use') throw new Error('missing tool')
  expect(isInvalidToolInput(block.input)).toBe(true)
  expect(JSON.stringify(result)).not.toContain('DO-NOT-ECHO')
})
test.each(['', '{}', '\uFEFF{}', '{"__unparsedToolInput":{"raw":"x","len":1}}'])('Azure preserves valid object arguments: %s', raw => {
  const result = parseAzureOpenAIResponse({ status: 'completed', output: [{ type: 'function_call', name: 'Fixture', arguments: raw }] })
  const block = result.content[0]
  if (block?.type !== 'tool_use') throw new Error('missing tool')
  expect(isInvalidToolInput(block.input)).toBe(false)
})
test.each(['failed', 'cancelled', 'in_progress'])('Azure does not accept %s as completed', status => {
  expect(() => parseAzureOpenAIResponse({ status, output: [{ type: 'function_call', name: 'Fixture', arguments: '{}' }] })).toThrow('did not complete')
})
test('Azure rejects an explicit null while preserving omitted arguments', () => {
  for (const [args, invalid] of [[null, true], [undefined, false]] as const) {
    const result = parseAzureOpenAIResponse({ status: 'completed', output: [{ type: 'function_call', name: 'Fixture', arguments: args }] } as never)
    const block = result.content[0]
    if (block?.type !== 'tool_use') throw new Error('missing tool')
    expect(isInvalidToolInput(block.input)).toBe(invalid)
  }
})
