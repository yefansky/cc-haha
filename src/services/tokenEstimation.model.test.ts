import { afterAll, expect, mock, spyOn, test } from 'bun:test'

const oldFetch = globalThis.fetch
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as unknown as typeof fetch
const client = await import('./api/client.js')
const providers = await import('../utils/model/providers.js')
const models = await import('../utils/model/model.js')
const betas = await import('../utils/betas.js')
const vcr = await import('./vcr.js')
const sendCount = mock(async (_request: unknown) => ({ input_tokens: 123 }))
const clientSpy = spyOn(client, 'getAnthropicClient').mockImplementation(async () => ({ beta: { messages: { countTokens: sendCount } } }) as any)
const providerSpy = spyOn(providers, 'getAPIProvider').mockReturnValue('firstParty')
const modelSpy = spyOn(models, 'getMainLoopModel').mockReturnValue('main-fixture')
const normalizeSpy = spyOn(models, 'normalizeModelStringForAPI').mockImplementation(model => model)
const betasSpy = spyOn(betas, 'getModelBetas').mockReturnValue([])
const vcrSpy = spyOn(vcr, 'withTokenCountVCR').mockImplementation(async (_messages, _tools, run) => run())
const { countMessagesTokensWithAPI } = await import('./tokenEstimation.js')

afterAll(() => {
  clientSpy.mockRestore(); providerSpy.mockRestore(); modelSpy.mockRestore(); normalizeSpy.mockRestore(); betasSpy.mockRestore(); vcrSpy.mockRestore()
  globalThis.fetch = oldFetch
})

test('token count request uses the explicit model and preserves main-model fallback', async () => {
  expect(await countMessagesTokensWithAPI([], [], 'subagent-fixture')).toBe(123)
  expect(sendCount).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'subagent-fixture' }))
  expect(await countMessagesTokensWithAPI([], [])).toBe(123)
  expect(sendCount).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'main-fixture' }))
})
