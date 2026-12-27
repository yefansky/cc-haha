import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SeasunAuthService } from '../providerIntegrations/seasun/auth.js'
import { exchangeSeasunCallback, SEASUN_DIRECT_GATEWAY, SEASUN_MANAGER } from '../providerIntegrations/seasun/protocol.js'
import { ProviderService } from '../services/providerService.js'
import { handleApiRequest } from '../router.js'
import { reconnectSeasunProvider, refreshSeasunModelCatalog } from '../providerIntegrations/seasun/credentials.js'

const model = (id: string, clients = ['codex'], capabilities = ['responses']) => ({ public_model: id, clients, capabilities, enabled: true, available: true, status: 'active' })
let home: string
let previous: string | undefined
let originalFetch: typeof fetch
let directory: unknown
let directDirectory: unknown
let managerKey: string
let directKey: string
let unauthorized = false
let renewalRejected = false
let directModelsStatus = 200
let managerFailure: { path: 'base-url' | 'api-key' | 'direct-key'; status: number } | undefined
let directHang: AbortController | undefined
let directCallerAbort: AbortController | undefined
let direct = false
let calls: { path: string; authorization: string | null }[]
beforeEach(async () => {
  previous = process.env.CLAUDE_CONFIG_DIR
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'seasun-refresh-'))
  process.env.CLAUDE_CONFIG_DIR = home
  originalFetch = globalThis.fetch
  directory = [model('kept'), model('removed')]
  directDirectory = []
  managerKey = 'fake-model-key'
  directKey = 'fake-direct-key'
  unauthorized = false; renewalRejected = false; directModelsStatus = 200; managerFailure = undefined; directHang = undefined; directCallerAbort = undefined; direct = false; calls = []
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input))
    const authorization = new Headers(init?.headers).get('Authorization')
    calls.push({ path: url.pathname, authorization })
    if (url.pathname === '/aidirect/v1/models') {
      expect(url.origin).toBe('https://aihub.seasungame.com')
      expect(init?.redirect).toBe('error')
      expect(authorization).toMatch(/^Bearer fake-[a-z-]+-key$/)
      if (directHang || directCallerAbort) {
        return await new Promise<Response>((_, reject) => {
          const abort = () => reject(new DOMException('The operation was aborted', 'AbortError'))
          if (init?.signal?.aborted) return abort()
          init?.signal?.addEventListener('abort', abort, { once: true })
          queueMicrotask(() => (directHang ?? directCallerAbort)?.abort())
        })
      }
      if (directModelsStatus !== 200) return new Response('fake-direct-key must not leak', { status: directModelsStatus })
      return Response.json({ data: directDirectory })
    }
    expect(url.origin).toBe(new URL(SEASUN_MANAGER).origin)
    if (url.pathname.endsWith('/it-sso/callback')) return new Response(null, { status: 302, headers: { location: 'https://aihub.seasungame.com/#access_token=fake-manager&refresh_token=fake-refresh&expires_in=3600' } })
    if (url.pathname.endsWith('/auth/refresh')) {
      expect(authorization).toBeNull()
      expect(JSON.parse(String(init?.body))).toEqual({ refresh_token: 'fake-refresh' })
      if (renewalRejected) return new Response('fake-refresh must not leak', { status: 401 })
      return Response.json({ code: 0, data: { access_token: 'fake-renewed', refresh_token: 'fake-rotated', expires_in: 3600 } })
    }
    expect(init?.redirect).toBe('error')
    if (managerFailure && url.pathname.endsWith(`/${managerFailure.path}`)) return new Response('fake-manager must not leak', { status: managerFailure.status })
    if (unauthorized && authorization !== 'Bearer fake-renewed') return Response.json({}, { status: 401 })
    if (url.pathname.endsWith('/base-url')) return Response.json({ code: 0, data: { base_url: `https://aihub.seasungame.com/${direct ? 'aidirect' : 'airoute'}`, is_direct: direct } })
    if (url.pathname.endsWith('/direct-key')) return Response.json({ code: 0, data: { api_key: directKey, base_url: 'https://aihub.seasungame.com/aidirect', key_status: 'active', lifecycle_status: 'active', configuration_status: 'configured' } })
    expect(url.pathname).toBe('/aimanager/api/v1/auth/me/api-key')
    return Response.json({ code: 0, data: { apiKey: managerKey, models: directory } })
  }) as typeof fetch
})
afterEach(async () => {
  globalThis.fetch = originalFetch
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous
  await fs.rm(home, { recursive: true, force: true })
})
async function login() {
  const auth = new SeasunAuthService({ exchange: (raw, signal) => exchangeSeasunCallback(raw, signal) })
  const attempt = await auth.start()
  const result = await auth.complete({ ...attempt, callbackUrl: 'ccswitch://seasun-sso/callback?token=fake-sso&verifySign=fake-sign' })
  expect(result.phase).toBe('connected')
  return (await new ProviderService().listProviders()).providers.find(p => p.presetId === 'seasun')!
}
async function refresh(id: string) {
  const url = new URL(`http://localhost/api/providers/${id}/refresh-models`)
  return handleApiRequest(new Request(url, { method: 'POST' }), url)
}

test('login persists backend refresh credentials; a fresh service updates the directory through the real API without activation', async () => {
  const provider = await login()
  const service = new ProviderService()
  expect(provider.models.main).toBe('')
  await service.updateProvider(provider.id, { models: { main: 'kept', haiku: 'kept', sonnet: 'kept', opus: 'kept' } })
  expect(service.modelRefreshProviderIds([provider])).toEqual([provider.id])
  directory = [model('kept'), model('new-chat', ['grok'], ['chat']), model('new-claude', ['claude'], ['chat']), { ...model('disabled'), enabled: false }]
  const response = await refresh(provider.id)
  expect(response.status).toBe(200)
  const text = await response.text()
  expect(text).not.toMatch(/fake-manager|fake-refresh|fake-sso/)
  const saved = await service.getProvider(provider.id)
  expect(saved.models.main).toBe('kept')
  expect(saved.modelCatalog?.map(m => m.id)).toEqual(['kept', 'new-chat', 'new-claude'])
  expect(saved.modelCatalog?.map(m => m.transport?.apiFormat)).toEqual(['openai_responses', 'openai_chat', 'anthropic'])
  expect((await service.listProviders()).activeId).toBeNull()
  expect(calls.at(-1)?.authorization).toBe('Bearer fake-manager')
})

test('expired access token renews once with the refresh token and persists rotation for later startups', async () => {
  const provider = await login()
  unauthorized = true
  directory = [model('new-default')]
  expect((await refresh(provider.id)).status).toBe(200)
  expect((await new ProviderService().getProvider(provider.id)).models.main).toBe('')
  expect(calls.filter(c => c.path.endsWith('/auth/refresh'))).toHaveLength(1)
  expect((await refresh(provider.id)).status).toBe(200)
  expect(calls.filter(c => c.path.endsWith('/auth/refresh'))).toHaveLength(1)
  expect(calls.at(-1)?.authorization).toBe('Bearer fake-renewed')
})

test('old provider without manager credentials requests reconnect and retains its cache', async () => {
  const provider = await new ProviderService().upsertIntegratedProvider('seasun', { apiKey: 'old-key', baseUrl: 'https://aihub.seasungame.com/airoute', modelCatalog: [{ id: 'old', capabilities: [] }] })
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
  expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
  expect(calls).toHaveLength(0)
})

test('expired login without a refresh token preserves the provider and returns only the reconnect code', async () => {
  const request = globalThis.fetch
  globalThis.fetch = (async (input, init) => String(input).includes('/it-sso/callback')
    ? new Response(null, { status: 302, headers: { location: 'https://aihub.seasungame.com/#access_token=fake-manager' } })
    : request(input, init)) as typeof fetch
  const provider = await login()
  unauthorized = true
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual({ error: 'PROVIDER_RECONNECT_REQUIRED', message: 'Reconnect Seasun to refresh models' })
  expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
  expect(calls.some(c => c.path.endsWith('/auth/refresh'))).toBe(false)
})

test('rejected renewal does not loop or expose credentials and keeps the old catalog', async () => {
  const provider = await login()
  unauthorized = true
  const request = globalThis.fetch
  let renewals = 0
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/auth/refresh')) { renewals++; return new Response('fake-refresh must not leak', { status: 401 }) }
    return request(input, init)
  }) as typeof fetch
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.text()).not.toMatch(/fake-/)
  expect(renewals).toBe(1)
  expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
})

test('concurrent refreshes share the renewal and do not consume the same rotating token twice', async () => {
  const provider = await login()
  unauthorized = true
  const responses = await Promise.all([refresh(provider.id), refresh(provider.id), refresh(provider.id)])
  expect(responses.map(r => r.status)).toEqual([200, 200, 200])
  expect(calls.filter(c => c.path.endsWith('/auth/refresh'))).toHaveLength(1)
})

test('credentials are bound to the saved provider key and cannot silently refresh a different identity', async () => {
  const provider = await login()
  await new ProviderService().updateProvider(provider.id, { apiKey: 'another-key' })
  const before = calls.length
  expect((await refresh(provider.id)).status).toBe(401)
  expect(calls).toHaveLength(before)
})

test('connecting an identity with no assigned models clears the prior identity refresh credentials but preserves its cached provider', async () => {
  const provider = await login()
  directory = []
  const auth = new SeasunAuthService()
  const attempt = await auth.start()
  expect((await auth.complete({ ...attempt, callbackUrl: 'ccswitch://seasun-sso/callback?token=fake-new-user&verifySign=fake-sign' })).phase).toBe('connected')
  const before = calls.length
  expect((await refresh(provider.id)).status).toBe(401)
  expect(calls).toHaveLength(before)
  expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
})

test('a refresh whose deadline expires retains cached models and can be retried', async () => {
  const provider = await login()
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
  try {
    expect((await refresh(provider.id)).status).toBe(502)
    expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
  } finally { timeout.mockRestore() }
  expect((await refresh(provider.id)).status).toBe(200)
})

test('an explicit SSO relogin requirement does not attempt token renewal', async () => {
  const provider = await login()
  globalThis.fetch = (async () => Response.json({ reason: 'IT_SSO_RELOGIN_REQUIRED' }, { status: 401 })) as typeof fetch
  expect((await refresh(provider.id)).status).toBe(401)
  expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
})

for (const raw of [[], null, [{ public_model: 'missing-flags' }]]) {
  test(`invalid or empty catalog keeps last saved models: ${JSON.stringify(raw)}`, async () => {
    const provider = await login()
    directory = raw
    expect((await refresh(provider.id)).status).toBeGreaterThanOrEqual(400)
    expect((await new ProviderService().getProvider(provider.id)).modelCatalog).toEqual(provider.modelCatalog)
  })
}


test('refresh retains an explicit missing model instead of silently selecting a directory entry', async () => {
  const provider = await login()
  const service = new ProviderService()
  await service.updateProvider(provider.id, { models: { main: 'removed', haiku: 'removed', sonnet: 'removed', opus: 'removed' } })
  directory = [model('new-model')]
  expect((await refresh(provider.id)).status).toBe(200)
  const saved = await service.getProvider(provider.id)
  expect(saved.models.main).toBe('removed')
  expect(saved.modelCatalog?.map(m => m.id)).toEqual(['new-model'])
})

test('a provider without a selected model gives a selection error without contacting upstream', async () => {
  const provider = await login()
  const count = calls.length
  const result = await new ProviderService().testProvider(provider.id)
  expect(result.connectivity).toMatchObject({ success: false, error: 'MODEL_SELECTION_REQUIRED' })
  expect(calls).toHaveLength(count)
})


test('activation with no default is rejected without changing the active provider', async () => {
  const provider = await login()
  const service = new ProviderService()
  await expect(service.activateProvider(provider.id)).rejects.toThrow('Select a default model')
  expect((await service.listProviders()).activeId).toBeNull()
})


test('route mode changes require explicit reconnect and retain the previously confirmed key and cache', async () => {
  const provider = await login()
  direct = true
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
  expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  expect(calls.filter(c => c.path === '/aidirect/v1/models')).toHaveLength(0)
})

test('explicit reconnect commits the matching direct authorization and rebinds later refreshes', async () => {
  const provider = await login()
  direct = true
  const service = new ProviderService()
  await reconnectSeasunProvider(provider, async authorization => {
    await service.upsertIntegratedProvider('seasun', authorization)
  })
  const saved = await service.getProvider(provider.id)
  expect(saved.apiKey).toBe('fake-direct-key')
  expect(saved.baseUrl).toBe('https://aihub.seasungame.com/aidirect')
  expect((await refresh(provider.id)).status).toBe(200)
  expect(calls.every(c => !c.path.includes('ensure'))).toBe(true)
})

test('failed explicit reconnect commit leaves the old provider credential binding usable', async () => {
  const provider = await login()
  direct = true
  await expect(reconnectSeasunProvider(provider, async () => { throw new Error('save rejected') })).rejects.toThrow()
  direct = false
  expect((await refresh(provider.id)).status).toBe(200)
  expect((await new ProviderService().getProvider(provider.id)).apiKey).toBe(provider.apiKey)
})


test('direct reconnect carries a rotated manager token through every lookup and persists it for later refreshes', async () => {
  const provider = await login()
  direct = true
  unauthorized = true
  const before = calls.length
  const service = new ProviderService()
  await reconnectSeasunProvider(provider, async authorization => {
    await service.upsertIntegratedProvider('seasun', authorization)
  })
  const reconnectCalls = calls.slice(before)
  expect(reconnectCalls.filter(c => c.path.endsWith('/auth/refresh'))).toHaveLength(1)
  for (const suffix of ['/api-key', '/direct-key']) {
    expect(reconnectCalls.filter(c => c.path.endsWith(suffix)).map(c => c.authorization)).toEqual(['Bearer fake-renewed'])
  }
  const refreshedBefore = calls.length
  expect((await refresh(provider.id)).status).toBe(200)
  const refreshed = calls.slice(refreshedBefore)
  expect(refreshed.filter(c => c.path === '/aidirect/v1/models').map(c => c.authorization)).toEqual(['Bearer fake-direct-key'])
  expect(refreshed.filter(c => c.path !== '/aidirect/v1/models').every(c => c.authorization === 'Bearer fake-renewed')).toBe(true)
  expect(calls.filter(c => c.path === '/aidirect/v1/models').every(c => c.authorization === 'Bearer fake-direct-key')).toBe(true)
  expect(calls.filter(c => c.path.endsWith('/auth/refresh'))).toHaveLength(1)
})

test('a manager catalog missing the newest direct chat model is supplemented from /v1/models without changing known routes', async () => {
  const known = [
    model('gpt-6-sol', ['codex', 'claude'], ['chat']),
    model('grok-4.7', ['grok'], ['chat']),
    model('glm-5.4', ['claude'], ['chat']),
  ]
  directory = known
  direct = true
  const provider = await login()
  expect(provider.baseUrl).toBe('https://aihub.seasungame.com/aidirect')
  expect(provider.modelCatalog?.map(m => m.transport?.apiFormat)).toEqual(['openai_responses', 'openai_chat', 'anthropic'])
  directDirectory = [
    { id: 'gpt-6-sol' },
    { id: 'grok-4.7' },
    { id: 'glm-5.4' },
    { id: 'deepseek-v4.1-flash-1214' },
    { id: 'gpt-5.4' },
    { id: 'codex-auto-review' },
    { id: 'grok-4.8' },
    { id: 'unknown-model' },
    { id: 'gpt-image-2.6-flare', type: 'model' },
    { id: 'gpt-image-2' },
    { id: 'gpt-5-image' },
    { id: 'gemini-3-pro-image' },
  ]
  const response = await refresh(provider.id)
  expect(response.status).toBe(200)
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.modelCatalog?.map(m => m.id)).toEqual([
    'gpt-6-sol', 'grok-4.7', 'glm-5.4', 'deepseek-v4.1-flash-1214', 'gpt-5.4', 'codex-auto-review', 'grok-4.8',
  ])
  expect(saved.modelCatalog?.slice(0, 3)).toEqual(provider.modelCatalog)
  expect(saved.modelCatalog?.find(m => m.id === 'deepseek-v4.1-flash-1214')?.transport).toEqual({
    apiFormat: 'anthropic', endpoint: 'https://aihub.seasungame.com/aidirect/v1/messages',
  })
  expect(saved.modelCatalog?.find(m => m.id === 'grok-4.8')?.transport).toEqual({
    apiFormat: 'anthropic', endpoint: 'https://aihub.seasungame.com/aidirect/v1/messages',
  })
  expect(saved.modelCatalog?.find(m => m.id === 'gpt-5.4')?.transport).toEqual({
    apiFormat: 'openai_responses', endpoint: 'https://aihub.seasungame.com/aidirect/responses',
    features: { preserveReasoning: true, strictStream: true },
  })
  expect(saved.modelCatalog?.find(m => m.id === 'codex-auto-review')?.transport?.apiFormat).toBe('openai_responses')
  expect(saved.modelCatalog?.some(m => ['unknown-model', 'gpt-image-2.6-flare', 'gpt-image-2', 'gpt-5-image', 'gemini-3-pro-image'].includes(m.id))).toBe(false)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
  expect(calls.filter(c => c.path === '/aidirect/v1/models').every(c => c.authorization === 'Bearer fake-direct-key')).toBe(true)
})

test('manager 401 with an invalid refresh token falls back to the saved direct key and keeps known routes', async () => {
  directory = [model('kept'), model('grok-4.7', ['grok'], ['chat']), model('glm-5.4', ['claude'], ['chat'])]
  direct = true
  const provider = await login()
  const service = new ProviderService()
  await service.updateProvider(provider.id, { models: { main: 'kept', haiku: 'kept', sonnet: 'kept', opus: 'kept' } })
  const credentialsFile = path.join(home, 'cc-haha/provider-integrations/seasun-credentials.json')
  const credentialsBefore = await fs.readFile(credentialsFile, 'utf8')
  expect(provider.apiKey).toBe('fake-direct-key')
  unauthorized = true
  renewalRejected = true
  directDirectory = [
    { id: 'kept' },
    { id: 'grok-4.7' },
    { id: 'glm-5.4' },
    { id: 'deepseek-v4.1-flash-1214' },
    { id: 'gpt-5.4' },
    { id: 'unknown-model' },
    { id: 'gpt-image-2.6-flare', type: 'model' },
  ]
  const response = await refresh(provider.id)
  expect(response.status).toBe(200)
  expect(await response.text()).not.toMatch(/fake-manager|fake-refresh|fake-renewed/)
  const saved = await service.getProvider(provider.id)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
  expect(saved.models).toEqual({ main: 'kept', haiku: 'kept', sonnet: 'kept', opus: 'kept' })
  expect(await fs.readFile(credentialsFile, 'utf8')).toBe(credentialsBefore)
  expect(saved.modelCatalog?.slice(0, 3)).toEqual(provider.modelCatalog)
  expect(saved.modelCatalog?.map(m => m.id)).toEqual([
    'kept', 'grok-4.7', 'glm-5.4', 'deepseek-v4.1-flash-1214', 'gpt-5.4',
  ])
  expect(saved.modelCatalog?.find(m => m.id === 'deepseek-v4.1-flash-1214')?.transport).toEqual({
    apiFormat: 'anthropic', endpoint: 'https://aihub.seasungame.com/aidirect/v1/messages',
  })
  expect(calls.filter(c => c.path.endsWith('/auth/refresh'))).toHaveLength(1)
  const directCalls = calls.filter(c => c.path === '/aidirect/v1/models')
  expect(directCalls.length).toBeGreaterThan(0)
  expect(directCalls.every(c => c.authorization === 'Bearer fake-direct-key')).toBe(true)
})

for (const scenario of [
  { name: '500', status: 500, directory: [{ id: 'deepseek-v4.1-flash-1214' }] },
  { name: '401', status: 401, directory: [{ id: 'deepseek-v4.1-flash-1214' }] },
  { name: 'empty', status: 200, directory: [] },
  { name: 'malformed', status: 200, directory: { data: 'not-an-array' } },
]) {
  test(`manager 401 keeps the saved cache and returns the reconnect error when the direct catalog fails: ${scenario.name}`, async () => {
    direct = true
    const provider = await login()
    const beforeRefresh = calls.length
    unauthorized = true
    renewalRejected = true
    directModelsStatus = scenario.status
    directDirectory = scenario.directory
    const response = await refresh(provider.id)
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
    expect(calls.slice(beforeRefresh).some(c => c.path === '/aidirect/v1/models')).toBe(true)
    const saved = await new ProviderService().getProvider(provider.id)
    expect(saved.apiKey).toBe(provider.apiKey)
    expect(saved.baseUrl).toBe(provider.baseUrl)
    expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  })
}

test('manager 401 on a routed provider never uses the direct catalog fallback', async () => {
  const provider = await login()
  expect(provider.baseUrl).toBe('https://aihub.seasungame.com/airoute')
  unauthorized = true
  renewalRejected = true
  directDirectory = [{ id: 'deepseek-v4.1-flash-1214' }]
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
  expect(calls.filter(c => c.path === '/aidirect/v1/models')).toHaveLength(0)
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
})

test('a manager response with a changed direct model key still requires reconnect instead of using the direct catalog', async () => {
  direct = true
  const provider = await login()
  const beforeRefresh = calls.length
  directKey = 'fake-rotated-direct-key'
  directDirectory = [{ id: 'deepseek-v4.1-flash-1214' }]
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
  expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  expect(calls.slice(beforeRefresh).filter(c => c.path === '/aidirect/v1/models')).toHaveLength(0)
  expect(calls.filter(c => c.path === '/aidirect/v1/models').every(c => c.authorization === 'Bearer fake-direct-key')).toBe(true)
})

for (const scenario of [
  { name: '500', status: 500, directory: [] },
  { name: '401', status: 401, directory: [] },
  { name: 'empty', status: 200, directory: [] },
  { name: 'malformed', status: 200, directory: { data: 'not-an-array' } },
]) {
  test(`manager success keeps the manager catalog and known routes when the direct supplement fails: ${scenario.name}`, async () => {
    directory = [model('gpt-6-sol', ['claude', 'codex'], ['chat']), model('grok-4.7', ['grok'], ['chat'])]
    direct = true
    const provider = await login()
    const beforeRefresh = calls.length
    directModelsStatus = scenario.status
    directDirectory = scenario.directory
    const response = await refresh(provider.id)
    expect(response.status).toBe(200)
    expect(calls.slice(beforeRefresh).some(c => c.path === '/aidirect/v1/models')).toBe(true)
    const saved = await new ProviderService().getProvider(provider.id)
    expect(saved.modelCatalog).toEqual(provider.modelCatalog)
    expect(saved.modelCatalog?.map(m => m.transport?.apiFormat)).toEqual(['openai_responses', 'openai_chat'])
    expect(saved.apiKey).toBe(provider.apiKey)
    expect(saved.baseUrl).toBe(provider.baseUrl)
  })
}

for (const scenario of [
  { name: '500', status: 500, expected: 502 },
  { name: '403', status: 403, expected: 403 },
]) {
  test(`manager ${scenario.name} never triggers the direct fallback`, async () => {
    direct = true
    const provider = await login()
    const beforeRefresh = calls.length
    managerFailure = { path: 'base-url', status: scenario.status }
    directDirectory = [{ id: 'deepseek-v4.1-flash-1214' }]
    const response = await refresh(provider.id)
    expect(response.status).toBe(scenario.expected)
    expect(await response.text()).not.toMatch(/fake-manager|fake-direct-key/)
    expect(calls.slice(beforeRefresh).some(c => c.path === '/aidirect/v1/models')).toBe(false)
    const saved = await new ProviderService().getProvider(provider.id)
    expect(saved.modelCatalog).toEqual(provider.modelCatalog)
    expect(saved.apiKey).toBe(provider.apiKey)
    expect(saved.baseUrl).toBe(provider.baseUrl)
  })
}

for (const scenario of [
  { name: '500', status: 500, directory: [] },
  { name: 'empty', status: 200, directory: [] },
  { name: 'malformed', status: 200, directory: { data: 'not-an-array' } },
]) {
  test(`login keeps the manager catalog when the direct listing fails: ${scenario.name}`, async () => {
    directory = [model('known', ['claude'], ['chat'])]
    direct = true
    directModelsStatus = scenario.status
    directDirectory = scenario.directory
    const provider = await login()
    expect(provider.apiKey).toBe('fake-direct-key')
    expect(provider.baseUrl).toBe('https://aihub.seasungame.com/aidirect')
    expect(provider.modelCatalog?.map(m => m.id)).toEqual(['known'])
    expect(calls.filter(c => c.path === '/aidirect/v1/models')).toHaveLength(1)
  })
}

test('login keeps the manager catalog when the direct listing hangs until the internal deadline', async () => {
  directory = [model('known', ['claude'], ['chat'])]
  direct = true
  const hang = new AbortController()
  directHang = hang
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(hang.signal)
  try {
    const provider = await login()
    expect(provider.apiKey).toBe('fake-direct-key')
    expect(provider.baseUrl).toBe('https://aihub.seasungame.com/aidirect')
    expect(provider.modelCatalog?.map(m => m.id)).toEqual(['known'])
    expect(calls.filter(c => c.path === '/aidirect/v1/models')).toHaveLength(1)
  } finally {
    timeout.mockRestore()
  }
})

test('refresh saves the manager catalog when the direct supplement hangs until the shared deadline', async () => {
  directory = [model('known', ['claude'], ['chat'])]
  direct = true
  const provider = await login()
  const hang = new AbortController()
  directHang = hang
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(hang.signal)
  try {
    const response = await refresh(provider.id)
    expect(response.status).toBe(200)
    const saved = await new ProviderService().getProvider(provider.id)
    expect(saved.modelCatalog).toEqual(provider.modelCatalog)
    expect(saved.apiKey).toBe(provider.apiKey)
    expect(saved.baseUrl).toBe(provider.baseUrl)
    expect(calls.filter(c => c.path === '/aidirect/v1/models')).toHaveLength(2)
  } finally {
    timeout.mockRestore()
  }
})

test('manager 401 returns the reconnect error and keeps the cache when the direct fallback times out', async () => {
  direct = true
  const provider = await login()
  unauthorized = true
  renewalRejected = true
  const hang = new AbortController()
  directHang = hang
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(hang.signal)
  try {
    const response = await refresh(provider.id)
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
    const saved = await new ProviderService().getProvider(provider.id)
    expect(saved.modelCatalog).toEqual(provider.modelCatalog)
    expect(saved.apiKey).toBe(provider.apiKey)
    expect(saved.baseUrl).toBe(provider.baseUrl)
  } finally {
    timeout.mockRestore()
  }
})

test('refresh rejects without changing the saved catalog when the caller aborts during the direct supplement', async () => {
  directory = [model('known', ['claude'], ['chat'])]
  direct = true
  const provider = await login()
  const caller = new AbortController()
  directCallerAbort = caller
  await expect(refreshSeasunModelCatalog(provider, { signal: caller.signal })).rejects.toThrow()
  expect(caller.signal.aborted).toBe(true)
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
})

test('a direct provider without manager credentials never uses the direct fallback', async () => {
  const provider = await new ProviderService().upsertIntegratedProvider('seasun', {
    apiKey: 'saved-direct-key',
    baseUrl: SEASUN_DIRECT_GATEWAY,
    modelCatalog: [{ id: 'old', capabilities: [] }],
  })
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
  expect(calls).toHaveLength(0)
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  expect(saved.apiKey).toBe(provider.apiKey)
  expect(saved.baseUrl).toBe(provider.baseUrl)
})

test('a direct provider whose saved key no longer matches its manager credentials never uses the direct fallback', async () => {
  direct = true
  const provider = await login()
  await new ProviderService().updateProvider(provider.id, { apiKey: 'another-key' })
  const beforeRefresh = calls.length
  const response = await refresh(provider.id)
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: 'PROVIDER_RECONNECT_REQUIRED' })
  expect(calls).toHaveLength(beforeRefresh)
  expect(calls.filter(c => c.path === '/aidirect/v1/models')).toHaveLength(1)
  const saved = await new ProviderService().getProvider(provider.id)
  expect(saved.modelCatalog).toEqual(provider.modelCatalog)
  expect(saved.apiKey).toBe('another-key')
  expect(saved.baseUrl).toBe(provider.baseUrl)
})
