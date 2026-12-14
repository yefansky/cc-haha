import { expect, test } from 'bun:test'
import { SEASUN_DIRECT_GATEWAY, SEASUN_GATEWAY, seasunModelEndpoint } from './protocol.js'
import { isSeasunToolSearchCapable } from './toolSearchCapability.js'

const model = 'deepseek-v4.1-flash-1017'
const transport = { apiFormat: 'anthropic' as const, endpoint: seasunModelEndpoint(SEASUN_DIRECT_GATEWAY, 'anthropic') }
const provider = { presetId: 'seasun', baseUrl: SEASUN_DIRECT_GATEWAY, apiFormat: 'openai_responses' as const, modelCatalog: [{ id: model, capabilities: [], transport }] }

test('recognizes only the scoped Seasun model and direct Anthropic route', () => {
  expect(isSeasunToolSearchCapable(provider, model)).toBe(true)
  expect(isSeasunToolSearchCapable(provider, 'unknown-model')).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, presetId: 'kscc' }, model)).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, apiFormat: 'anthropic' }, model)).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, baseUrl: SEASUN_GATEWAY }, model)).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, modelCatalog: [{ id: model, capabilities: [], transport: { ...transport, endpoint: seasunModelEndpoint(SEASUN_GATEWAY, 'anthropic') } }] }, model)).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, modelCatalog: [{ id: model, capabilities: [], transport: { ...transport, apiFormat: 'openai_responses' } }] }, model)).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, toolSearchEnabled: false }, model)).toBe(false)
  expect(isSeasunToolSearchCapable({ ...provider, disableExperimentalBetas: true }, model)).toBe(false)
})
