import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import Anthropic, { APIUserAbortError } from '@anthropic-ai/sdk'
import { ToolSearchUnsupportedError, withToolSearchFallback } from './toolSearchFallback.js'

if (IS_SDK_FIXTURE_CHILD) test('user cancellation aborts the SDK during the standard fallback attempt', async () => {
  const originalFetch = globalThis.fetch
  const abort = new AbortController()
  const attempts: boolean[] = []
  const seen: unknown[] = []
  let fetches = 0
  let unexpectedFetches = 0
  let sdkSignalAborted = false
  let secondStarted!: () => void
  const started = new Promise<void>(resolve => { secondStarted = resolve })
  globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected network') }) as typeof fetch
  const client = new Anthropic({
    apiKey: 'fixture', maxRetries: 0,
    fetch: async (_input, init) => {
      fetches++
      if (fetches === 1) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture protocol error' } }, { status: 400 })
      if (fetches !== 2) throw new Error('unexpected third request')
      secondStarted()
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => { sdkSignalAborted = true; reject(new DOMException('fixture cancelled', 'AbortError')) }
        if (init?.signal?.aborted) onAbort()
        else init?.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  })
  try {
    const generator = withToolSearchFallback({
      signal: abort.signal, retryBudgetRemaining: 1,
      attempt: async function* (forceStandard: boolean) {
        attempts.push(forceStandard)
        try {
          const response = await client.messages.create({ model: 'fixture', max_tokens: 64, messages: [{ role: 'user', content: 'fixture' }] }, { signal: abort.signal })
          yield response
        } catch (error) {
          if (!forceStandard) throw new ToolSearchUnsupportedError(error)
          throw error
        }
      },
    })
    const consuming = (async () => { for await (const item of generator) seen.push(item) })()
    await started
    abort.abort()
    await expect(consuming).rejects.toBeInstanceOf(APIUserAbortError)
    expect(sdkSignalAborted).toBe(true)
    expect(attempts).toEqual([false, true])
    expect(fetches).toBe(2)
    expect(unexpectedFetches).toBe(0)
    expect(seen).toEqual([])
  } finally {
    abort.abort()
    globalThis.fetch = originalFetch
  }
}, 15_000)

registerIsolatedSdkFixture(import.meta.url, 1)
