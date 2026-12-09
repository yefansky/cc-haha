import { expect, test } from 'bun:test'
import { handleProxyRequest } from './handler.js'
import { providerRuntimeSnapshots } from './runtimeSnapshots.js'
import { APIError } from '@anthropic-ai/sdk'
import { withRetry, CannotRetryError } from '../../services/api/withRetry.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearTraceCaptureStateForTests, traceCaptureService, waitForTraceWritesForTests } from '../services/traceCaptureService.js'

test.each(['openai_chat', 'openai_responses'] as const)('%s malformed non-stream arguments fail without retries or sensitive output', async format => {
  const scope = providerRuntimeSnapshots.create({ id: 'fixture', presetId: 'custom', name: 'fixture', apiKey: 'fixture-key', baseUrl: 'http://fixture.invalid', apiFormat: format, runtimeKind: 'anthropic_compatible', models: { main: 'fixture', fable: '', opus: '', sonnet: '', haiku: '' } })
  const originalFetch = globalThis.fetch
  const oldConfig = process.env.CLAUDE_CONFIG_DIR
  const root = await mkdtemp(join(tmpdir(), 'invalid-proxy-trace-'))
  process.env.CLAUDE_CONFIG_DIR = root
  clearTraceCaptureStateForTests()
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return Response.json(format === 'openai_chat'
      ? { id: 'response', choices: [{ index: 0, message: { role: 'assistant', tool_calls: [{ id: 'good', type: 'function', function: { name: 'Write', arguments: '{}' } }, { id: 'bad', type: 'function', function: { name: 'Write', arguments: '{"secret":"PRIVATE-INPUT' } }] }, finish_reason: 'tool_calls' }] }
      : { id: 'response', status: 'completed', output: [{ type: 'function_call', call_id: 'good', name: 'Write', arguments: '{}' }, { type: 'function_call', call_id: 'bad', name: 'Write', arguments: '{"secret":"PRIVATE-INPUT' }] })
  }) as typeof fetch
  try {
    const url = new URL(`http://localhost/proxy/scopes/${scope}/v1/messages`)
    const response = await handleProxyRequest(new Request(url, { method: 'POST', headers: { 'x-claude-code-session-id': `trace-${format}` }, body: JSON.stringify({ model: 'fixture', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }], stream: false }) }), url, { networkSettings: { aiRequestTimeoutMs: 600000, proxy: { mode: 'direct', url: '' } } })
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
    await waitForTraceWritesForTests()
    const trace = await traceCaptureService.getSessionTrace(`trace-${format}`)
    expect(trace.calls).toHaveLength(1)
    expect(JSON.stringify(trace)).toContain('Invalid tool arguments from provider')
    expect(JSON.stringify(trace)).not.toContain('PRIVATE-INPUT')
  } finally {
    globalThis.fetch = originalFetch; providerRuntimeSnapshots.release(scope)
    await waitForTraceWritesForTests(); clearTraceCaptureStateForTests()
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfig
    await rm(root, { recursive: true, force: true })
  }
})
