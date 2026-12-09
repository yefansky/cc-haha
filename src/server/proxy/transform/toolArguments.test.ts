import { expect, test } from 'bun:test'
import { parseOpenAIToolArguments } from './toolArguments.js'

test.each(['{"secret":"DO-NOT-ECHO', 'null', '[]', '1', '"text"', 1, [], false].map(value => ({ value })))('rejects invalid or non-object completed arguments without exposing them: $value', ({ value }) => {
  expect(() => parseOpenAIToolArguments(value)).toThrow('Invalid tool arguments from provider')
  try { parseOpenAIToolArguments(value) } catch (error) { expect(String(error)).not.toContain('DO-NOT-ECHO') }
})
test('preserves empty arguments and valid raw fields', () => {
  expect(parseOpenAIToolArguments('')).toEqual({})
  expect(parseOpenAIToolArguments(undefined)).toEqual({})
  expect(parseOpenAIToolArguments('{"raw":"valid"}')).toEqual({ raw: 'valid' })
})
