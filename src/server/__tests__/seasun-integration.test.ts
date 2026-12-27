import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SeasunAuthService } from '../providerIntegrations/seasun/auth.js'
import { exchangeSeasunCallback, parseSeasunCallback, parseSeasunModels, SEASUN_GATEWAY, SEASUN_DIRECT_GATEWAY, fetchSeasunModels, parseSeasunRoute } from '../providerIntegrations/seasun/protocol.js'
import { buildProviderManagedEnv } from '../services/providerRuntimeEnv.js'
import { ProviderService } from '../services/providerService.js'
import { matchesDesktopCapability } from '../providerIntegrations/desktopCapability.js'
import { handleApiRequest } from '../router.js'

let home: string
let previous: string | undefined
const callback = 'ccswitch://seasun-sso/callback?token=fake-sso&verifySign=fake-sign&tokenType=8'
const models = [
  { public_model: 'response-model', enabled: true, available: true, status: 'active', capabilities: ['responses'], clients: ['codex'] },
  { public_model: 'chat-model', enabled: true, available: true, status: 'active', capabilities: ['chat'], clients: ['codex', 'grok'] },
  { public_model: 'claude-client-model', enabled: true, available: true, status: 'active', capabilities: ['chat'], clients: ['claude'] },
  { public_model: 'unconfirmed', enabled: true, available: true, status: 'active', capabilities: ['chat'], clients: ['codex'] },
]
beforeEach(async () => { previous = process.env.CLAUDE_CONFIG_DIR; home = await fs.mkdtemp(path.join(os.tmpdir(), 'seasun-test-')); process.env.CLAUDE_CONFIG_DIR = home })
afterEach(async () => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; await fs.rm(home, { recursive: true, force: true }) })

test('actual exchange contract saves one provider, keeps KSCC active and never claims directory proves access', async () => {
  const service = new ProviderService()
  const kscc = await service.upsertIntegratedProvider('kscc', { apiKey: 'old-key', baseUrl: 'http://kscc.test', modelCatalog: [{ id: 'old', capabilities: [] }] })
  const calls: string[] = []
  const request = (async (input, init) => {
    const url = new URL(String(input)); calls.push(url.pathname)
    if (calls.length === 1) {
      expect(init?.redirect).toBe('manual')
      expect(url.searchParams.get('sourceChannel')).toBe('tokenHub')
      expect(url.searchParams.get('sourceTokenType')).toBe('8')
      return new Response(null, { status: 302, headers: { location: 'https://aihub.seasungame.com/#access_token=fake-manager' } })
    }
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fake-manager')
    if (url.pathname.endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: SEASUN_GATEWAY, is_direct: false } })
    return Response.json({ code: 0, data: { apiKey: 'fake-model-key', models } })
  }) as typeof fetch
  const auth = new SeasunAuthService({ exchange: (raw, signal) => exchangeSeasunCallback(raw, signal, request) })
  const attempt = await auth.start()
  const result = await auth.complete({ ...attempt, callbackUrl: callback })
  expect(result.phase).toBe('connected')
  expect(result.modelAccess).toBe('unknown')
  expect(result.active).toBe(false)
  expect(JSON.stringify(result)).not.toMatch(/fake-model-key|fake-sso|fake-manager|completionSecret/)
  const index = await service.listProviders()
  expect(index.activeId).toBe(kscc.id)
  expect(index.providers).toHaveLength(2)
  const provider = index.providers.find(value => value.presetId === 'seasun')!
  expect(provider.models.main).toBe('')
  expect(provider.modelCatalog?.map(value => value.transport?.apiFormat)).toEqual(['openai_responses', 'openai_chat', 'anthropic'])
  expect(calls).toHaveLength(3)
  await auth.complete({ ...attempt, callbackUrl: callback })
  expect(calls).toHaveLength(3)
  expect(await fs.readFile(path.join(home, 'cc-haha/provider-integrations/seasun-state.json'), 'utf8')).not.toMatch(/fake-|token|secret/i)
})

test('cancel during exchange prevents saving even when transport ignores abort; expiration is fail closed', async () => {
  let finish!: (value: any) => void
  let saved = 0, now = 0
  const auth = new SeasunAuthService({ now: () => now, exchange: () => new Promise(resolve => { finish = resolve }), save: async () => { saved++; return { id: 'never' } } })
  const attempt = await auth.start()
  const pending = auth.complete({ ...attempt, callbackUrl: callback })
  expect((await auth.cancel(attempt)).phase).toBe('cancelled')
  finish({ apiKey: 'key', modelCatalog: parseSeasunModels(models), identityConnected: true })
  expect((await pending).phase).toBe('cancelled')
  expect(saved).toBe(0)
  const second = await auth.start(); now = second.expiresAt + 1
  expect((await auth.complete({ ...second, callbackUrl: callback })).phase).toBe('expired')
  expect(saved).toBe(0)
})

test('no coding models remains identity connected and unknown; malformed callbacks and desktop capability reject', async () => {
  const auth = new SeasunAuthService({ exchange: async () => ({ apiKey: '', modelCatalog: [], identityConnected: true }) })
  const attempt = await auth.start()
  expect((await auth.complete({ ...attempt, callbackUrl: callback })).identityConnected).toBe(true)
  expect((await new ProviderService().listProviders()).providers).toHaveLength(0)
  for (const value of [callback + '&token=duplicate', callback + '&unknown=x', callback.replace('tokenType=8', 'tokenType=1'), callback + '&name=%0a']) expect(() => parseSeasunCallback(value)).toThrow()
  expect(matchesDesktopCapability('same', 'same')).toBe(true)
  expect(matchesDesktopCapability('other', 'same')).toBe(false)
  const url = new URL('http://localhost/api/provider-integrations/seasun/start')
  expect((await handleApiRequest(new Request(url, { method: 'POST' }), url)).status).toBe(403)
  expect(parseSeasunModels(models).every(value => value.transport!.endpoint.startsWith(SEASUN_GATEWAY))).toBe(true)
})

test('Claude Code prefers Anthropic for multi-client models without changing Codex-only or Grok-only routes', () => {
  const catalog = parseSeasunModels([
    { public_model: 'deepseek-v4.1-flash-1017', enabled: true, available: true, status: 'active', clients: ['codex', 'grok', 'claude'], capabilities: ['responses', 'chat'] },
    ...models,
  ])
  expect(catalog[0]?.transport).toEqual({ apiFormat: 'anthropic', endpoint: `${SEASUN_GATEWAY}/anthropic/v1/messages` })
  expect(catalog.slice(1).map(value => value.transport?.apiFormat)).toEqual(['openai_responses', 'openai_chat', 'anthropic'])
})

test('direct GPT and Codex prefixes use Responses only for advertised Codex clients', () => {
  const entry = { public_model: 'gpt-6.3-astra', enabled: true, available: true, status: 'active', clients: ['claude', 'codex'], capabilities: ['chat'] }
  for (const model of ['codex-auto-review', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-reserve']) {
    expect(parseSeasunModels([{ ...entry, public_model: model }], SEASUN_DIRECT_GATEWAY)[0]?.transport?.endpoint).toBe(`${SEASUN_DIRECT_GATEWAY}/responses`)
  }
  for (const model of ['gpt-7-future', 'codex-next']) {
    expect(parseSeasunModels([{ ...entry, public_model: model }], SEASUN_DIRECT_GATEWAY)[0]?.transport?.apiFormat).toBe('openai_responses')
  }
  for (const model of ['deepseek-v4.1-flash-1017', 'glm-5.4', 'gptlike-new', 'my-codex-model']) {
    expect(parseSeasunModels([{ ...entry, public_model: model }], SEASUN_DIRECT_GATEWAY)[0]?.transport?.apiFormat).toBe('anthropic')
  }
  expect(parseSeasunModels([entry], SEASUN_GATEWAY)[0]?.transport?.apiFormat).toBe('anthropic')
  expect(parseSeasunModels([{ ...entry, clients: ['claude'] }], SEASUN_DIRECT_GATEWAY)[0]?.transport?.apiFormat).toBe('anthropic')
  expect(parseSeasunModels([{ ...entry, available: false }], SEASUN_DIRECT_GATEWAY)).toHaveLength(0)
})

test('Seasun catalog models keep the shared effort capabilities', () => {
  const [entry] = parseSeasunModels([{
    public_model: 'deepseek-v4.1-flash-1017',
    enabled: true,
    available: true,
    status: 'active',
    clients: ['claude'],
    capabilities: ['chat'],
  }])
  expect(entry?.capabilities).toEqual([
    'thinking',
    'effort',
    'adaptive_thinking',
    'xhigh_effort',
    'max_effort',
  ])
})

test('preserves valid provider context metadata and ignores invalid values', () => {
  const entry = { public_model: 'new-model', enabled: true, available: true, status: 'active', clients: ['claude'], capabilities: [] }
  expect(parseSeasunModels([{ ...entry, context_length: 256_000 }])[0]?.contextWindow).toBe(256_000)
  expect(parseSeasunModels([{ ...entry, context_length: '256000' }])[0]?.contextWindow).toBeUndefined()
  expect(parseSeasunModels([entry])[0]?.contextWindow).toBeUndefined()
  const model = 'deepseek-v4.1-flash-1017'
  const catalog = parseSeasunModels([{ ...entry, public_model: model, context_length: 256_000 }])
  const provider = { id: 'test', presetId: 'seasun', name: 'test', apiKey: 'fake', baseUrl: SEASUN_GATEWAY,
    apiFormat: 'anthropic' as const, runtimeKind: 'anthropic_compatible' as const,
    models: { main: model, haiku: model, sonnet: model, opus: model }, modelCatalog: catalog }
  const windows = JSON.parse(buildProviderManagedEnv(provider).CLAUDE_CODE_MODEL_CONTEXT_WINDOWS!)
  expect(windows[model]).toBe(256_000)
  const overridden = JSON.parse(buildProviderManagedEnv({ ...provider, modelContextWindows: { [model]: 128_000 } }).CLAUDE_CODE_MODEL_CONTEXT_WINDOWS!)
  expect(overridden[model]).toBe(128_000)
})


test('direct login saves a matching direct key and model-specific routes without ensure', async () => {
  const paths: string[] = []
  const request = (async (input, init) => {
    const url = new URL(String(input)); paths.push(url.pathname)
    if (url.pathname.endsWith('/it-sso/callback')) return new Response(null, { status: 302, headers: { location: 'https://aihub.seasungame.com/#access_token=fake-manager' } })
    const authorization = new Headers(init?.headers).get('Authorization')
    if (url.pathname === '/aidirect/v1/models') {
      expect(authorization).toBe('Bearer fake-direct-key')
      expect(init?.method ?? 'GET').toBe('GET')
      return Response.json({ data: [{ id: 'deepseek-v4.1-flash-1214' }, { id: 'gpt-6', type: 'chat' }, { id: 'gpt-image-2.6-flare', type: 'model' }, { id: 'unknown-model' }] })
    }
    expect(authorization).toBe('Bearer fake-manager')
    expect(init?.method ?? 'GET').toBe('GET')
    if (url.pathname.endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: SEASUN_DIRECT_GATEWAY, is_direct: true } })
    if (url.pathname.endsWith('/api-key')) return Response.json({ code: 0, data: { apiKey: 'routed-key-must-not-be-saved', models } })
    expect(url.pathname.endsWith('/direct-key')).toBe(true)
    return Response.json({ code: 0, data: { api_key: 'fake-direct-key', base_url: SEASUN_DIRECT_GATEWAY, key_status: 'active', lifecycle_status: 'active', configuration_status: 'configured' } })
  }) as typeof fetch
  const auth = new SeasunAuthService({ exchange: (raw, signal) => exchangeSeasunCallback(raw, signal, request) })
  const attempt = await auth.start()
  expect((await auth.complete({ ...attempt, callbackUrl: callback })).phase).toBe('connected')
  const provider = (await new ProviderService().listProviders()).providers.find(p => p.presetId === 'seasun')!
  expect(provider.apiKey).toBe('fake-direct-key')
  expect(provider.baseUrl).toBe(SEASUN_DIRECT_GATEWAY)
  expect(provider.modelCatalog?.slice(0, 3).map(m => m.transport?.endpoint)).toEqual([
    `${SEASUN_DIRECT_GATEWAY}/responses`, `${SEASUN_DIRECT_GATEWAY}/v1/chat/completions`, `${SEASUN_DIRECT_GATEWAY}/v1/messages`,
  ])
  expect(provider.modelCatalog?.slice(3).map(m => m.id)).toEqual(['deepseek-v4.1-flash-1214', 'gpt-6'])
  expect(provider.modelCatalog?.some(m => ['gpt-image-2.6-flare', 'unknown-model'].includes(m.id))).toBe(false)
  expect(provider.modelCatalog?.find(m => m.id === 'deepseek-v4.1-flash-1214')?.transport).toEqual({
    apiFormat: 'anthropic', endpoint: `${SEASUN_DIRECT_GATEWAY}/v1/messages`,
  })
  expect(provider.modelCatalog?.find(m => m.id === 'gpt-6')?.transport?.apiFormat).toBe('openai_responses')
  expect(paths).toHaveLength(5)
  expect(paths).toContain('/aidirect/v1/models')
  expect(paths.some(p => p.includes('ensure'))).toBe(false)
})

test('untrusted or mismatched manager routes fail before requesting model credentials', async () => {
  for (const route of [
    { base_url: SEASUN_DIRECT_GATEWAY, is_direct: false },
    { base_url: SEASUN_GATEWAY, is_direct: true },
    { base_url: SEASUN_DIRECT_GATEWAY, is_direct: 'true' },
    { base_url: `${SEASUN_DIRECT_GATEWAY}?secret=omit`, is_direct: true },
    { base_url: 'https://other.invalid/aidirect', is_direct: true },
    { base_url: 'http://aihub.seasungame.com/aidirect', is_direct: true },
  ]) {
    let calls = 0
    const request = (async () => { calls++; return Response.json({ code: 0, data: route }) }) as typeof fetch
    await expect(fetchSeasunModels({ accessToken: 'fake-manager' }, async () => {}, request)).rejects.toThrow()
    expect(calls).toBe(1)
    expect(() => parseSeasunRoute(route)).toThrow()
  }
})

test('missing, inactive or differently routed direct keys never fall back to the routed key or create keys', async () => {
  for (const invalid of [{ api_key: '' }, { key_status: 'disabled' }, { lifecycle_status: 'expired' }, { configuration_status: 'pending' }, { base_url: SEASUN_GATEWAY }]) {
    const paths: string[] = []
    const request = (async input => {
      const url = new URL(String(input)); paths.push(url.pathname)
      if (url.pathname.endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: SEASUN_DIRECT_GATEWAY, is_direct: true } })
      if (url.pathname.endsWith('/api-key')) return Response.json({ code: 0, data: { apiKey: 'fake-routed-key', models } })
      return Response.json({ code: 0, data: { api_key: 'fake-direct-key', base_url: SEASUN_DIRECT_GATEWAY, key_status: 'active', lifecycle_status: 'active', configuration_status: 'configured', ...invalid } })
    }) as typeof fetch
    await expect(fetchSeasunModels({ accessToken: 'fake-manager' }, async () => {}, request)).rejects.toMatchObject({ statusCode: 401, code: 'PROVIDER_RECONNECT_REQUIRED' })
    expect(paths.some(p => p.includes('ensure'))).toBe(false)
    expect(paths).toHaveLength(3)
  }
})


test('direct resolution uses the catalog without requiring a routed model key', async () => {
  const request = (async input => {
    const url = new URL(String(input))
    if (url.pathname === '/aidirect/v1/models') return Response.json({ data: [{ id: 'deepseek-v4.1-flash-1214' }] })
    if (url.pathname.endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: SEASUN_DIRECT_GATEWAY, is_direct: true } })
    if (url.pathname.endsWith('/api-key')) return Response.json({ code: 0, data: { models } })
    return Response.json({ code: 0, data: { api_key: 'fake-direct-key', base_url: SEASUN_DIRECT_GATEWAY, key_status: 'active', lifecycle_status: 'active', configuration_status: 'configured' } })
  }) as typeof fetch
  const result = await fetchSeasunModels({ accessToken: 'fake-manager' }, async () => {}, request)
  expect(result.apiKey).toBe('fake-direct-key')
  expect(result.modelCatalog.some(model => model.id === 'deepseek-v4.1-flash-1214')).toBe(true)
})

test('one total deadline covers route, catalog and direct key resolution', async () => {
  const total = new AbortController()
  let timeouts = 0, calls = 0
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() => ++timeouts === 1 ? total.signal : new AbortController().signal)
  try {
    const request = (async input => {
      calls++
      if (String(input).endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: SEASUN_DIRECT_GATEWAY, is_direct: true } })
      total.abort()
      return Response.json({ code: 0, data: { apiKey: 'fake-routed-key', models } })
    }) as typeof fetch
    await expect(fetchSeasunModels({ accessToken: 'fake-manager' }, async () => {}, request)).rejects.toThrow()
    expect(calls).toBe(2)
  } finally { timeout.mockRestore() }
})

test('caller cancellation during the direct listing fails the login resolution', async () => {
  const caller = new AbortController()
  const request = (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: SEASUN_DIRECT_GATEWAY, is_direct: true } })
    if (url.pathname.endsWith('/api-key')) return Response.json({ code: 0, data: { models } })
    if (url.pathname.endsWith('/direct-key')) return Response.json({ code: 0, data: { api_key: 'fake-direct-key', base_url: SEASUN_DIRECT_GATEWAY, key_status: 'active', lifecycle_status: 'active', configuration_status: 'configured' } })
    if (url.pathname === '/aidirect/v1/models') {
      return await new Promise<Response>((_, reject) => {
        const abort = () => reject(new DOMException('The operation was aborted', 'AbortError'))
        if (init?.signal?.aborted) return abort()
        init?.signal?.addEventListener('abort', abort, { once: true })
        queueMicrotask(() => caller.abort())
      })
    }
    throw new Error(`unexpected request: ${url.pathname}`)
  }) as typeof fetch
  await expect(fetchSeasunModels({ accessToken: 'fake-manager' }, async () => {}, request, caller.signal)).rejects.toThrow()
})
