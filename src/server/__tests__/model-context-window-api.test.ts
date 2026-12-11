import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { handleModelsApi } from '../api/models.js'
import { ApiError } from '../middleware/errorHandler.js'
import { ProviderService } from '../services/providerService.js'
import { buildProviderManagedEnv } from '../services/providerRuntimeEnv.js'
import { MODEL_CONTEXT_WINDOWS_ENV_KEY, getModelContextWindowFromEnvValue } from '../../utils/model/modelContextWindows.js'

async function query(providerId: string, modelId: string, method = 'GET') {
  const url = new URL('http://localhost/api/models/context-window')
  url.searchParams.set('providerId', providerId)
  url.searchParams.set('modelId', modelId)
  return handleModelsApi(new Request(url, { method }), url, ['api', 'models', 'context-window'])
}

let oldDisable: string | undefined
beforeEach(() => { oldDisable = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT; delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT })
afterEach(() => {
  if (oldDisable === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
  else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = oldDisable
})

describe('model context window endpoint', () => {
  test('resolves the selected provider, preserves overrides, and never returns its credentials', async () => {
    const lookup = spyOn(ProviderService.prototype, 'getProvider').mockImplementation(async id => {
      if (id === 'missing') throw ApiError.notFound('Provider not found')
      return { id, name: id, presetId: 'custom', baseUrl: 'https://example.invalid', models: { main: 'model', haiku: '', sonnet: '', opus: '' }, apiKey: 'private-test-secret', modelContextWindows: { model: id === 'first' ? 256_000 : 1_000_000 } }
    })
    const runtime = spyOn(ProviderService.prototype, 'getProviderRuntimeEnv')
    try {
      const first = await query('first', 'model')
      expect(await first.json()).toEqual({ modelId: 'model', contextWindow: 256_000 })
      const second = await query('second', 'model')
      const text = await second.text()
      expect(JSON.parse(text)).toEqual({ modelId: 'model', contextWindow: 1_000_000 })
      expect(text).not.toContain('private-test-secret')
      expect(lookup.mock.calls.map(call => call[0])).toEqual(['first', 'second'])
      expect(runtime).not.toHaveBeenCalled()
      expect((await query('missing', 'model')).status).toBe(404)
    } finally { lookup.mockRestore(); runtime.mockRestore() }
  })

  test('reports unknown instead of treating the generic 200K runtime fallback as known', async () => {
    const lookup = spyOn(ProviderService.prototype, 'getProvider').mockResolvedValue({ id: 'custom', name: 'custom', presetId: 'custom', baseUrl: 'https://example.invalid', apiKey: '', models: { main: 'model', haiku: '', sonnet: '', opus: '' } })
    try {
      expect(await (await query('custom', 'unlisted-model')).json()).toEqual({ modelId: 'unlisted-model', contextWindow: null })
      expect(await (await query('custom', 'deepseek-v4-pro')).json()).toEqual({ modelId: 'deepseek-v4-pro', contextWindow: 1_000_000 })
    } finally { lookup.mockRestore() }
  })

  test('matches the actual runtime precedence for catalog and manually configured windows', async () => {
    const model = 'deepseek-v4.1-flash-1017'
    const provider = { id: 'seasun', name: 'seasun', presetId: 'seasun', baseUrl: 'https://aihub.seasungame.com/aidirect', apiKey: 'fake', models: { main: model, haiku: '', sonnet: '', opus: '' }, modelCatalog: [{ id: model, capabilities: [], contextWindow: 500_000 }], modelContextWindows: { [model]: 300_000 } }
    const lookup = spyOn(ProviderService.prototype, 'getProvider').mockResolvedValue(provider)
    try {
      const runtime = buildProviderManagedEnv(provider)
      const actual = await (await query('seasun', model)).json()
      expect(actual.contextWindow).toBe(300_000)
      expect(actual.contextWindow).toBe(getModelContextWindowFromEnvValue(model, runtime[MODEL_CONTEXT_WINDOWS_ENV_KEY]))
    } finally { lookup.mockRestore() }
  })

  test('handles official providers, explicit long-context opt-in, and the extended-context disable flag', async () => {
    expect(await (await query('claude-official', 'claude-haiku-4-5')).json()).toEqual({ modelId: 'claude-haiku-4-5', contextWindow: 200_000 })
    expect((await (await query('openai-official', 'gpt-5.4')).json()).contextWindow).toBeGreaterThan(200_000)
    expect((await (await query('grok-official', 'grok-4.5')).json()).contextWindow).toBeGreaterThan(0)
    expect((await (await query('claude-official', 'unknown[1m]')).json()).contextWindow).toBe(1_000_000)
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1'
    expect((await (await query('claude-official', 'claude-opus-4-8')).json()).contextWindow).toBe(200_000)
  })

  test('requires both identifiers and allows only GET', async () => {
    expect((await query('', 'model')).status).toBe(400)
    expect((await query('first', '')).status).toBe(400)
    expect((await query('first', 'model', 'POST')).status).toBe(405)
  })
})
