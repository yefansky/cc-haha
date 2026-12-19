/** Decode and parse bounded JSON while rejecting duplicate object keys. */
export function parsePlanJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength > 262144) throw new Error('Input exceeds 262144 UTF-8 bytes')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  let index = 0
  const whitespace = () => { while (index < text.length && /[\x20\t\r\n]/.test(text[index]!)) index++ }
  const string = (): string => {
    const start = index++
    while (index < text.length) {
      const ch = text[index++]!
      if (ch === '\\') { index++; continue }
      if (ch === '"') return JSON.parse(text.slice(start, index)) as string
    }
    throw new Error('Unterminated JSON string')
  }
  const value = (depth: number): void => {
    if (depth > 32) throw new Error('JSON nesting exceeds limit')
    whitespace()
    const ch = text[index]
    if (ch === '"') { string(); return }
    if (ch === '{') {
      index++; whitespace(); const keys = new Set<string>()
      if (text[index] === '}') { index++; return }
      while (true) {
        whitespace(); if (text[index] !== '"') throw new Error('Expected object key')
        const key = string()
        if (keys.has(key)) throw new Error(`Duplicate JSON key at byte-limited input: ${key}`)
        keys.add(key); whitespace(); if (text[index++] !== ':') throw new Error('Expected colon')
        value(depth + 1); whitespace()
        const separator = text[index++]
        if (separator === '}') return
        if (separator !== ',') throw new Error('Expected object separator')
      }
    }
    if (ch === '[') {
      index++; whitespace(); if (text[index] === ']') { index++; return }
      while (true) {
        value(depth + 1); whitespace(); const separator = text[index++]
        if (separator === ']') return
        if (separator !== ',') throw new Error('Expected array separator')
      }
    }
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(index))
    if (!token) throw new Error('Invalid JSON value')
    index += token[0].length
  }
  value(0); whitespace()
  if (index !== text.length) throw new Error('Unexpected trailing JSON content')
  return JSON.parse(text)
}
