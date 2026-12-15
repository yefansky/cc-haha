import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHeadlessProviderRuntime } from './headlessProviderRuntime.js'
import type { SavedProvider } from '../types/provider.js'
import { loadNetworkSettings } from './networkSettings.js'
import { HOST_TOOL_SEARCH_MARKER, HOST_TOOL_SEARCH_MODEL } from '../../utils/managedEnvConstants.js'
import { SEASUN_DIRECT_GATEWAY, seasunModelEndpoint } from '../providerIntegrations/seasun/protocol.js'

let configDir: string
const previousConfig = process.env.CLAUDE_CONFIG_DIR
beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'cc-haha-headless-env-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  await mkdir(join(configDir, 'cc-haha'), { recursive: true })
  await writeFile(join(configDir, 'cc-haha', 'providers.json'), JSON.stringify({ activeId: 'desktop-default', providers: [] }))
})
afterAll(async () => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  await rm(configDir, { recursive: true, force: true })
})
const provider = (id: string, baseUrl: string, apiFormat = 'anthropic'): SavedProvider => ({
  id, presetId: 'custom', name: id, apiKey: `key-${id}`, baseUrl, apiFormat,
  models: { main: 'old', haiku: 'old', sonnet: 'old', opus: 'old' },
} as SavedProvider)

test('special official OAuth runtimes fail explicitly before creating proxy or consulting identity', async () => {
  const before = await readFile(join(configDir, 'cc-haha/providers.json'), 'utf8')
  for (const runtimeKind of ['openai_oauth', 'grok_oauth'] as const) {
    await expect(createHeadlessProviderRuntime({ ...provider('official', 'http://127.0.0.1:1', 'openai_responses'), runtimeKind }, 'm', configDir)).rejects.toMatchObject({ code: 'RUNTIME_UNSUPPORTED' })
  }
  expect(await readFile(join(configDir, 'cc-haha/providers.json'), 'utf8')).toBe(before)
})

test('host-managed explicit env defeats inherited routing without mutating GUI selection or provider', async () => {
  const source = provider('one', 'http://127.0.0.1:1')
  const baseline = await readFile(join(configDir, 'cc-haha/providers.json'), 'utf8')
  const runtime = await createHeadlessProviderRuntime(source, 'chosen-model', configDir, { ANTHROPIC_API_KEY: 'stale', ANTHROPIC_BASE_URL: 'stale', CLAUDE_CODE_OAUTH_TOKEN: 'stale' })
  try {
    expect(runtime.env.ANTHROPIC_BASE_URL).toBe(source.baseUrl)
    expect(runtime.env.ANTHROPIC_MODEL).toBe('chosen-model')
    expect(runtime.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(runtime.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1')
    expect(runtime.env.CC_HAHA_TRACE_API_CALLS).toBe('0')
    expect(runtime.env.CALLER_DIR).toBe(configDir)
    expect(source.models.main).toBe('old')
    expect(await readFile(join(configDir, 'cc-haha/providers.json'), 'utf8')).toBe(baseline)
  } finally { runtime.dispose() }
})

test('isolated loopback proxy reuses real translation and rejects other scopes', async () => {
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const body = await req.json() as any
    expect(req.headers.get('authorization')).toBe('Bearer key-two')
    expect(body.model).toBe('loopback-model')
    return Response.json({ id: 'chat-1', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
  } })
  const runtime = await createHeadlessProviderRuntime(provider('two', `http://127.0.0.1:${upstream.port}/v1`, 'openai_chat'), 'loopback-model', configDir)
  try {
    const response = await fetch(`${runtime.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'loopback-model', max_tokens: 20, messages: [{ role: 'user', content: 'OK' }] }) })
    expect(response.status).toBe(200)
    const message = await response.json() as any
    expect(message.content[0].text).toBe('OK')
    expect(message.usage.input_tokens).toBe(3)
    expect(runtime.secrets).toContain(new URL(runtime.env.ANTHROPIC_BASE_URL!).pathname.split('/').at(-1)!)
    const origin = new URL(runtime.env.ANTHROPIC_BASE_URL!).origin
    expect((await fetch(`${origin}/proxy/v1/messages`, { method: 'POST' })).status).toBe(404)
  } finally { runtime.dispose(); upstream.stop(true) }
})

test('scoped Seasun marker is temporary and proxy forwards only the supported beta', async () => {
  const endpoint = seasunModelEndpoint(SEASUN_DIRECT_GATEWAY, 'anthropic')
  const source: SavedProvider = { ...provider('seasun-fixture', SEASUN_DIRECT_GATEWAY, 'openai_responses'), presetId: 'seasun', modelCatalog: [
    { id: HOST_TOOL_SEARCH_MODEL, capabilities: [], transport: { apiFormat: 'anthropic', endpoint } },
    { id: 'other-model', capabilities: [], transport: { apiFormat: 'anthropic', endpoint } },
  ] }
  const originalFetch = globalThis.fetch
  const betas: Array<string | null> = []
  globalThis.fetch = (async (_input, init) => {
    betas.push(new Headers(init?.headers).get('anthropic-beta'))
    return Response.json({ id: 'fixture', type: 'message', role: 'assistant', model: HOST_TOOL_SEARCH_MODEL, content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
  }) as typeof fetch
  try {
    for (const config of [source, { ...source, toolSearchEnabled: false }, { ...source, disableExperimentalBetas: true }, { ...source, presetId: 'kscc' }]) {
      const runtime = await createHeadlessProviderRuntime(config, HOST_TOOL_SEARCH_MODEL, configDir, { [HOST_TOOL_SEARCH_MARKER.toLowerCase()]: 'stale' })
      try {
        expect(runtime.env[HOST_TOOL_SEARCH_MARKER]).toBe(config === source ? HOST_TOOL_SEARCH_MODEL : undefined)
        expect(runtime.env.ENABLE_TOOL_SEARCH).toBeUndefined()
        if (config.presetId === 'kscc') continue
        const response = await originalFetch(`${runtime.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-beta': 'other, advanced-tool-use-2025-11-20' }, body: JSON.stringify({ model: HOST_TOOL_SEARCH_MODEL, max_tokens: 20, messages: [{ role: 'user', content: 'fixture' }] }) })
        expect(response.status).toBe(200)
        if (config === source) {
          const withoutBeta = await originalFetch(`${runtime.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: HOST_TOOL_SEARCH_MODEL, max_tokens: 20, messages: [{ role: 'user', content: 'fixture' }] }) })
          expect(withoutBeta.status).toBe(200)
          const other = await originalFetch(`${runtime.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-beta': 'advanced-tool-use-2025-11-20' }, body: JSON.stringify({ model: 'other-model', max_tokens: 20, messages: [{ role: 'user', content: 'fixture' }] }) })
          expect(other.status).toBe(200)
        }
      } finally { runtime.dispose() }
    }
    expect(betas).toEqual(['advanced-tool-use-2025-11-20', null, null, null, null])
  } finally { globalThis.fetch = originalFetch }
})

test('read-only network snapshot preserves legacy index bytes while ordinary GUI load retains upgrade behavior', async () => {
  const index = join(configDir, 'cc-haha/providers.json')
  const legacy = JSON.stringify({ activeId: 'legacy-invalid', providers: [] })
  await writeFile(index, legacy)
  await writeFile(join(configDir, 'settings.json'), JSON.stringify({ network: { aiRequestTimeoutMs: 1, proxy: { mode: 'direct' } } }))
  expect((await loadNetworkSettings({ readOnly: true })).aiRequestTimeoutMs).toBe(30000)
  expect(await readFile(index, 'utf8')).toBe(legacy)
  expect((await loadNetworkSettings()).proxy.mode).toBe('direct')
  expect(await readFile(index, 'utf8')).not.toBe(legacy)
})

test('availability checks the upstream credential even when a proxy supplies a placeholder', async () => {
  const { ProviderService } = await import('./providerService.js')
  const service = new ProviderService()
  const account = provider('gateway', 'https://example.invalid', 'openai_chat')
  expect(await service.hasProviderCredentials(account)).toBe(true)
  expect(await service.hasProviderCredentials({ ...account, apiKey: '' })).toBe(false)
  expect(await service.hasProviderCredentials({ ...account, apiKey: '  ' })).toBe(false)
  expect(await service.hasProviderCredentials({ ...account, apiKey: '', authStrategy: 'dual_dummy' })).toBe(true)
})
