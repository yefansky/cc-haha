import { expect, mock, test } from 'bun:test'
import { handleProxyRequest } from '../proxy/handler.js'
import { providerRuntimeSnapshots } from '../proxy/runtimeSnapshots.js'
import type { ApiFormat } from '../types/provider.js'

// No saved providers, settings, credentials, or external transport are used.
test.each((['anthropic', 'openai_chat', 'openai_responses'] as ApiFormat[]).flatMap(apiFormat => [true, false].map(stream => ({ apiFormat, stream }))))(
  '$apiFormat stream=$stream forwards caller cancellation while waiting for upstream headers',
  async ({ apiFormat, stream }) => {
    const scope = providerRuntimeSnapshots.create({
      id: 'synthetic', presetId: 'custom', name: 'synthetic', apiKey: 'fake-only',
      apiFormat, runtimeKind: 'anthropic_compatible', baseUrl: 'https://example.invalid',
      models: { main: 'synthetic', haiku: 'synthetic', sonnet: 'synthetic', opus: 'synthetic' },
      modelCatalog: [{ id: 'synthetic', capabilities: [], transport: {
        apiFormat, endpoint: 'https://example.invalid/synthetic',
      } }],
    })
    const originalFetch = globalThis.fetch
    let capturedSignal: AbortSignal | undefined
    let release!: () => void
    let entered!: () => void
    const enteredPromise = new Promise<void>(resolve => { entered = resolve })
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      entered()
      await new Promise<void>(resolve => { release = resolve })
      return new Response('synthetic failure', { status: 503 })
    }) as typeof fetch
    const caller = new AbortController()
    const request = new Request(`http://localhost/proxy/scopes/${scope}/v1/messages`, {
      method: 'POST', signal: caller.signal,
      body: JSON.stringify({ model: 'synthetic', max_tokens: 1, stream, messages: [] }),
    })
    const pending = handleProxyRequest(request, new URL(request.url), {
      networkSettings: { aiRequestTimeoutMs: 1000, proxy: { mode: 'direct', url: '' } },
      traceCapture: false,
    })
    let forwarded = false
    try {
      await enteredPromise
      caller.abort(new DOMException('Caller stopped', 'AbortError'))
      await Promise.resolve()
      forwarded = capturedSignal?.aborted === true
    } finally {
      release()
      const response = await pending
      await response.body?.cancel()
      globalThis.fetch = originalFetch
      providerRuntimeSnapshots.release(scope)
    }
    expect(forwarded).toBe(true)
  },
)

test.each(['anthropic', 'openai_chat', 'openai_responses'] as ApiFormat[])(
  '%s retains caller cancellation after streaming headers and removes it after body completion',
  async apiFormat => {
    const scope = providerRuntimeSnapshots.create({
      id: 'synthetic', presetId: 'custom', name: 'synthetic', apiKey: 'fake-only',
      apiFormat, runtimeKind: 'anthropic_compatible', baseUrl: 'https://example.invalid',
      models: { main: 'synthetic', haiku: 'synthetic', sonnet: 'synthetic', opus: 'synthetic' },
      modelCatalog: [{ id: 'synthetic', capabilities: [], transport: { apiFormat, endpoint: 'https://example.invalid/synthetic' } }],
    })
    const originalFetch = globalThis.fetch
    let capturedSignal!: AbortSignal
    let upstreamController!: ReadableStreamDefaultController<Uint8Array>
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      capturedSignal = init!.signal!
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          upstreamController = controller
          capturedSignal.addEventListener('abort', () => controller.error(capturedSignal.reason), { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }) as typeof fetch
    const makeRequest = (signal: AbortSignal) => new Request(`http://localhost/proxy/scopes/${scope}/v1/messages`, {
      method: 'POST', signal,
      body: JSON.stringify({ model: 'synthetic', max_tokens: 1, stream: true, messages: [] }),
    })
    const options = { networkSettings: { aiRequestTimeoutMs: 1000, proxy: { mode: 'direct' as const, url: '' } }, traceCapture: false }
    try {
      const caller = new AbortController()
      const request = makeRequest(caller.signal)
      const response = await handleProxyRequest(request, new URL(request.url), options)
      caller.abort(new DOMException('Caller stopped', 'AbortError'))
      expect(capturedSignal.aborted).toBe(true)
      await response.text().catch(() => undefined)

      const finishedCaller = new AbortController()
      const finishedRequest = makeRequest(finishedCaller.signal)
      const finishedResponse = await handleProxyRequest(finishedRequest, new URL(finishedRequest.url), options)
      upstreamController.close()
      await finishedResponse.text()
      finishedCaller.abort()
      expect(capturedSignal.aborted).toBe(false)
    } finally {
      globalThis.fetch = originalFetch
      providerRuntimeSnapshots.release(scope)
    }
  },
)

test.each(['anthropic', 'openai_chat', 'openai_responses'] as ApiFormat[])(
  '%s cancels a non-streaming response while its body is pending',
  async apiFormat => {
    const scope = providerRuntimeSnapshots.create({
      id: 'synthetic', presetId: 'custom', name: 'synthetic', apiKey: 'fake-only',
      apiFormat, runtimeKind: 'anthropic_compatible', baseUrl: 'https://example.invalid',
      models: { main: 'synthetic', haiku: '', sonnet: '', opus: '' },
      modelCatalog: [{ id: 'synthetic', capabilities: [], transport: { apiFormat, endpoint: 'https://example.invalid/synthetic' } }],
    })
    const originalFetch = globalThis.fetch
    const caller = new AbortController()
    let capturedSignal!: AbortSignal
    let entered!: () => void
    const bodyPending = new Promise<void>(resolve => { entered = resolve })
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      capturedSignal = init!.signal!
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          capturedSignal.addEventListener('abort', () => controller.error(capturedSignal.reason), { once: true })
        },
        pull() { entered() },
      }))
    }) as typeof fetch
    try {
      const request = new Request(`http://localhost/proxy/scopes/${scope}/v1/messages`, {
        method: 'POST', signal: caller.signal,
        body: JSON.stringify({ model: 'synthetic', max_tokens: 1, messages: [] }),
      })
      const pending = handleProxyRequest(request, new URL(request.url), {
        networkSettings: { aiRequestTimeoutMs: 1000, proxy: { mode: 'direct', url: '' } }, traceCapture: false,
      }).then(async response => {
        await response.text().catch(() => undefined)
      })
      await bodyPending
      caller.abort(new DOMException('Caller stopped', 'AbortError'))
      await pending
      expect(capturedSignal.aborted).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
      providerRuntimeSnapshots.release(scope)
    }
  },
)
