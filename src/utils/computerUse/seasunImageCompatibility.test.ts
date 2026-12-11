import { expect, test } from 'bun:test'
import type { AnthropicContentBlock, AnthropicRequest } from '../../server/proxy/transform/types.js'
import { prepareSeasunComputerUseImages as adapt } from './seasunImageCompatibility.js'

const endpoint = 'https://aihub.seasungame.com/aidirect/v1/messages'
const image = (data = 'synthetic-jpeg'): AnthropicContentBlock => ({
  type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data },
})
const tool = (id: string, name = 'mcp__computer-use__screenshot'): AnthropicContentBlock => ({
  type: 'tool_use', id, name, input: {},
})
const result = (id: string, content: AnthropicContentBlock[], is_error?: boolean): AnthropicContentBlock => ({
  type: 'tool_result', tool_use_id: id, content, ...(is_error === undefined ? {} : { is_error }),
})
const request = (messages: AnthropicRequest['messages']): AnthropicRequest => ({
  model: 'deepseek-v4.1-flash-1017', messages, max_tokens: 100,
})

test('moves only the CU nested image into a separate following user message without mutating input', () => {
  const screenshot = image()
  const note = { type: 'text' as const, text: 'monitor 2' }
  const call = { role: 'assistant' as const, content: [tool('shot')] }
  const originalResult = result('shot', [note, screenshot], false)
  const req = request([call, { role: 'user', content: [originalResult] }])
  const before = JSON.stringify(req)
  const next = adapt(req, 'seasun', endpoint)
  expect(next).not.toBe(req)
  expect(next.messages[0]).toBe(call)
  expect(next.messages[1]!.content).toEqual([result('shot', [note], false)])
  const lifted = next.messages[2]!.content as AnthropicContentBlock[]
  expect(next.messages[2]!.role).toBe('user')
  expect(lifted[0]).toMatchObject({ type: 'text', text: expect.stringContaining('shot') })
  expect(lifted[1]).toBe(screenshot)
  expect((next.messages[1]!.content as any[])[0].content[0]).toBe(note)
  expect(JSON.stringify(req)).toBe(before)
})

test('all parallel results, including split user messages, precede associated images', () => {
  const first = image('first'), second = image('second'), third = image('third')
  const read = result('read', [image('read-not-CU')])
  const after = { role: 'assistant' as const, content: 'continue' }
  const req = request([
    { role: 'assistant', content: [tool('a'), tool('b', 'mcp__computer-use__left_click'), tool('read', 'Read')] },
    { role: 'user', content: [result('a', [first]), read] },
    { role: 'user', content: [result('b', [second, third], true)] },
    after,
  ])
  const next = adapt(req, 'seasun', endpoint)
  expect(next.messages).toHaveLength(7)
  expect((next.messages[1]!.content as any[])[1]).toBe(read)
  expect((next.messages[1]!.content as any[])[0]).toMatchObject({ tool_use_id: 'a', content: [{ type: 'text' }] })
  expect((next.messages[2]!.content as any[])[0]).toMatchObject({ tool_use_id: 'b', is_error: true, content: [{ type: 'text' }] })
  for (const [index, shot, id] of [[3, first, 'a'], [4, second, 'b'], [5, third, 'b']] as const) {
    const content = next.messages[index]!.content as AnthropicContentBlock[]
    expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(id) })
    expect(content[1]).toBe(shot)
  }
  expect(next.messages[6]).toBe(after)
  expect(adapt(next, 'seasun', endpoint)).toBe(next)
})

test('same-message parallel results stay together ahead of all lifted images', () => {
  const req = request([
    { role: 'assistant', content: [tool('a'), tool('b')] },
    { role: 'user', content: [result('a', [image('a')]), result('b', [image('b')])] },
  ])
  const next = adapt(req, 'seasun', endpoint)
  expect(next.messages).toHaveLength(4)
  expect((next.messages[1]!.content as any[]).map(block => block.tool_use_id)).toEqual(['a', 'b'])
  expect((next.messages[2]!.content as any[])[1].source.data).toBe('a')
  expect((next.messages[3]!.content as any[])[1].source.data).toBe('b')
})

test('provider, model, endpoint, non-CU and ordinary pasted images retain original identity', () => {
  const req = request([
    { role: 'assistant', content: [tool('a')] },
    { role: 'user', content: [result('a', [image()])] },
  ])
  expect(adapt(req, 'other', endpoint)).toBe(req)
  const otherModel = { ...req, model: 'another-model' }
  expect(adapt(otherModel, 'seasun', endpoint)).toBe(otherModel)
  expect(adapt(req, 'seasun', 'https://aihub.seasungame.com/airoute/anthropic/v1/messages')).toBe(req)
  expect(adapt(req, 'seasun', 'https://example.test/aidirect/v1/messages')).toBe(req)
  const ordinary = request([
    { role: 'assistant', content: [tool('read', 'Read')] },
    { role: 'user', content: [result('read', [image()]), image('pasted')] },
  ])
  expect(adapt(ordinary, 'seasun', endpoint)).toBe(ordinary)
})
