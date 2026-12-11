import { expect, mock, test } from 'bun:test'
import { handleProxyRequest } from '../proxy/handler.js'
import { providerRuntimeSnapshots } from '../proxy/runtimeSnapshots.js'
import type { AnthropicContentBlock, AnthropicRequest } from '../proxy/transform/types.js'

const model = 'deepseek-v4.1-flash-1017'
const endpoint = 'https://aihub.seasungame.com/aidirect/v1/messages'
const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'owned-synthetic-pixels' } }

async function send(toolName: string) {
  const scope = providerRuntimeSnapshots.create({
    id: 'owned-fixture', presetId: 'seasun', name: 'owned-fixture', apiKey: 'fake-not-a-credential',
    baseUrl: 'https://aihub.seasungame.com/aidirect', apiFormat: 'openai_responses', runtimeKind: 'anthropic_compatible',
    models: { main: model, haiku: model, sonnet: model, opus: model },
    modelCatalog: [{ id: model, capabilities: [], transport: { apiFormat: 'anthropic', endpoint } }],
  })
  const originalFetch = globalThis.fetch
  let sent: AnthropicRequest | undefined
  globalThis.fetch = Object.assign(mock(async (url: unknown, init?: RequestInit) => {
    if (String(url) !== endpoint) throw new Error('Unexpected upstream: no external requests allowed')
    sent = JSON.parse(String(init?.body))
    return Response.json({ id: 'owned-response', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'owned-success' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
  }), { preconnect: originalFetch.preconnect })
  const body: AnthropicRequest = { model, max_tokens: 100, messages: [
    { role: 'user', content: 'Inspect the owned fixture.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'owned-shot', name: toolName, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'owned-shot', is_error: false,
      content: [{ type: 'text', text: 'monitor-note' }, image] }] },
  ] }
  try {
    const req = new Request(`http://localhost/proxy/scopes/${scope}/v1/messages`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    })
    const response = await handleProxyRequest(req, new URL(req.url), {
      networkSettings: { aiRequestTimeoutMs: 1000, proxy: { mode: 'direct', url: '' } }, traceCapture: false,
    })
    expect(response.status).toBe(200)
    expect((await response.json()).content).toEqual([{ type: 'text', text: 'owned-success' }])
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    return { body, sent: sent! }
  } finally { globalThis.fetch = originalFetch; providerRuntimeSnapshots.release(scope) }
}

test('actual native proxy dispatch sends CU images as a separate user message without changing tools or parameters', async () => {
  const { body, sent } = await send('mcp__computer-use__screenshot')
  expect(sent.messages).toHaveLength(4)
  const result = (sent.messages[2]!.content as AnthropicContentBlock[])[0]!
  if (result.type !== 'tool_result' || !Array.isArray(result.content)) throw new Error('Expected tool result content')
  expect(result.tool_use_id).toBe('owned-shot')
  expect(result.is_error).toBe(false)
  expect(result.content).toContainEqual({ type: 'text', text: 'monitor-note' })
  expect(result.content.some(part => part.type === 'image')).toBe(false)
  expect(sent.messages[3]!.role).toBe('user')
  expect(sent.messages[3]!.content).toContainEqual(image)
  expect(sent.model).toBe(body.model)
  expect(sent.max_tokens).toBe(body.max_tokens)
  const original = (body.messages[2]!.content as AnthropicContentBlock[])[0]!
  if (original.type !== 'tool_result') throw new Error('Expected original tool result')
  expect(original.content).toContainEqual(image)
})

test('same actual provider route leaves non-CU tool images unchanged', async () => {
  const { body, sent } = await send('Read')
  expect(sent).toEqual(body)
})
