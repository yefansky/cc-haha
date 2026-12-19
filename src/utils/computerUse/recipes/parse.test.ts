import { describe, expect, test } from 'bun:test'
import { parsePlanJson } from './parse.js'

describe('bounded external JSON parsing', () => {
  const encode = (value: string) => new TextEncoder().encode(value)
  test('reads ordinary Unicode and rejects duplicate or escaped duplicate keys', () => {
    expect(parsePlanJson(encode('{"name":"画板"}'))).toEqual({ name: '画板' })
    expect(() => parsePlanJson(encode('{"x":1,"x":2}'))).toThrow('Duplicate')
    expect(() => parsePlanJson(encode('{"x":1,"\\u0078":2}'))).toThrow('Duplicate')
  })
  test('rejects invalid UTF-8, extra content, over-size input and excessive nesting', () => {
    expect(() => parsePlanJson(Uint8Array.from([255]))).toThrow()
    expect(() => parsePlanJson(encode('{} {}'))).toThrow()
    expect(() => parsePlanJson(encode('"' + '图'.repeat(90000) + '"'))).toThrow('bytes')
    expect(() => parsePlanJson(encode('['.repeat(34) + '0' + ']'.repeat(34)))).toThrow('nesting')
  })
})
