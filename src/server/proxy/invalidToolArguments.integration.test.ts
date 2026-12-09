import { expect, test } from 'bun:test'
import { handleProxyRequest } from './handler.js'
import { providerRuntimeSnapshots } from './runtimeSnapshots.js'
import { APIError } from '@anthropic-ai/sdk'
import { withRetry, CannotRetryError } from '../../services/api/withRetry.js'

test.each(['openai_chat', 'openai_responses'] as const)('%s malformed non-stream arguments fail without retries or sensitive output', async format => {
  const scope = providerRuntimeSnapshots.create({ id: 'fixture', presetId: 'custom', name: 'fixture', apiKey: 'fixture-key', baseUrl: 'http://fixture.invalid', apiFormat: format, runtimeKind: 'anthropic_compatible', models: { main: 'fixture', fable: '', opus: '', sonnet: '', haiku: '' } })
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return Response.json(format === 'openai_chat'
      ? { id: 'response', choices: [{ index: 0, message: { role: 'assistant', tool_calls: [{ id: 'good', type: 'function', function: { name: 'Write', arguments: '{}' } }, { id: 'bad', type: 'function', function: { name: 'Write', arguments: '{"secret":"PRIVATE-INPUT' } }] }, finish_reason: 'tool_calls' }] }
      : { id: 'response', status: 'completed', output: [{ type: 'function_call', call_id: 'good', name: 'Write', arguments: '{}' }, { type: 'function_call', call_id: 'bad', name: 'Write', arguments: '{"secret":"PRIVATE-INPUT' }] })
  }) as typeof fetch
  try {
    const url = new URL(`http://localhost/proxy/scopes/${scope}/v1/messages`)
    const response = await handleProxyRequest(new Request(url, { method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }], stream: false }) }), url, { traceCapture: false, networkSettings: { aiRequestTimeoutMs: 600000, proxy: { mode: 'direct', url: '' } } })
    const body = await response.json()
    expect(response.status).toBe(400)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(body.error.type).toBe('invalid_request_error')
    expect(JSON.stringify(body)).not.toContain('PRIVATE-INPUT')
    expect(JSON.stringify(body)).not.toContain('tool_use')
    let attempts = 0
    const retries = withRetry(async () => ({} as never), async () => { attempts++; throw new APIError(response.status, body, 'Invalid tool arguments from provider', response.headers) }, { model: 'fixture', thinkingConfig: { type: 'disabled' }, maxRetries: 2 })
    let caught: unknown
    try { for await (const _ of retries) {} } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(CannotRetryError)
    expect(attempts).toBe(1)
    expect(calls).toBe(1)
  } finally { globalThis.fetch = originalFetch; providerRuntimeSnapshots.release(scope) }
})
