import { afterAll, beforeEach, expect, mock, test } from 'bun:test'

const sdkAuth = { ...await import('@modelcontextprotocol/sdk/client/auth.js') }
const secureStorage = { ...await import('../../utils/secureStorage/index.js') }
let data: any = {}
let finishDiscovery: (() => void) | undefined
let failWrite = false
let updateCount = 0
let failUpdateNumber = 0

mock.module('../../utils/secureStorage/index.js', () => ({
  ...secureStorage,
  getSecureStorage: () => ({
    read: () => structuredClone(data),
    update: (next: unknown) => { updateCount++; if (failWrite || updateCount === failUpdateNumber) return { success: false }; data = structuredClone(next); return { success: true } },
  }),
}))
mock.module('@modelcontextprotocol/sdk/client/auth.js', () => ({
  ...sdkAuth,
  discoverOAuthServerInfo: () => new Promise(resolve => { finishDiscovery = () => resolve({}) }),
}))

const { getServerKey, revokeServerTokens, performMCPOAuthFlow, clearMcpClientConfig } = await import('./auth.js')
const config = { type: 'http' as const, url: 'https://fixture.invalid/' }
const key = getServerKey('fixture', config)

beforeEach(() => { data = {}; finishDiscovery = undefined; failWrite = false; updateCount = 0; failUpdateNumber = 0 })
afterAll(() => {
  mock.module('../../utils/secureStorage/index.js', () => secureStorage)
  mock.module('@modelcontextprotocol/sdk/client/auth.js', () => sdkAuth)
})

test('late revocation preserves newly stored credentials', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1 } } }
  const revocation = revokeServerTokens('fixture', config)
  for (let i = 0; !finishDiscovery && i < 50; i++) await Bun.sleep(5)
  expect(finishDiscovery).toBeDefined()
  data.mcpOAuth[key] = { serverName: 'fixture', serverUrl: config.url, accessToken: 'new-fixture-token', expiresAt: 2 }
  finishDiscovery!()
  expect(await revocation).toBe('changed')
  expect(data.mcpOAuth[key]?.accessToken).toBe('new-fixture-token')
})

test('unchanged credentials are cleared after revocation', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1 } } }
  const revocation = revokeServerTokens('fixture', config)
  for (let i = 0; !finishDiscovery && i < 50; i++) await Bun.sleep(5)
  expect(finishDiscovery).toBeDefined()
  finishDiscovery!()
  expect(await revocation).toBe('cleared')
  expect(data.mcpOAuth[key]).toBeUndefined()
})

test('reauthentication does not restore old step-up data over changed credentials', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1, stepUpScope: 'old-scope' } } }
  const revocation = revokeServerTokens('fixture', config, { preserveStepUpState: true })
  for (let i = 0; !finishDiscovery && i < 50; i++) await Bun.sleep(5)
  expect(finishDiscovery).toBeDefined()
  data.mcpOAuth[key] = { serverName: 'fixture', serverUrl: config.url, accessToken: 'new-fixture-token', expiresAt: 2, stepUpScope: 'new-scope' }
  finishDiscovery!()
  expect(await revocation).toBe('changed')
  expect(data.mcpOAuth[key]).toMatchObject({ accessToken: 'new-fixture-token', stepUpScope: 'new-scope' })
})

test('reauthentication preserves step-up scope when credentials are unchanged', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1, stepUpScope: 'retained-scope' } } }
  const revocation = revokeServerTokens('fixture', config, { preserveStepUpState: true })
  for (let i = 0; !finishDiscovery && i < 50; i++) await Bun.sleep(5)
  expect(finishDiscovery).toBeDefined()
  finishDiscovery!()
  expect(await revocation).toBe('cleared')
  expect(data.mcpOAuth[key]).toMatchObject({ accessToken: '', stepUpScope: 'retained-scope' })
})

test('failure to update storage does not report cleared credentials', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1 } } }
  failWrite = true
  const revocation = revokeServerTokens('fixture', config)
  for (let i = 0; !finishDiscovery && i < 50; i++) await Bun.sleep(5)
  expect(finishDiscovery).toBeDefined()
  finishDiscovery!()
  expect(await revocation).toBe('failed')
  expect(data.mcpOAuth[key]?.accessToken).toBe('old-fixture-token')
})

test('failure to restore step-up state is reported after token removal', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1, stepUpScope: 'retained-scope' } } }
  failUpdateNumber = 2
  const revocation = revokeServerTokens('fixture', config, { preserveStepUpState: true })
  for (let i = 0; !finishDiscovery && i < 50; i++) await Bun.sleep(5)
  expect(finishDiscovery).toBeDefined()
  finishDiscovery!()
  expect(await revocation).toBe('failed')
  expect(data.mcpOAuth[key]).toBeUndefined()
})

test('authentication stops if existing credentials cannot be removed', async () => {
  data = { mcpOAuth: { [key]: { serverName: 'fixture', serverUrl: config.url, accessToken: 'old-fixture-token', expiresAt: 1 } } }
  failWrite = true
  const controller = new AbortController()
  const flow = performMCPOAuthFlow('fixture', config, () => {}, controller.signal, { skipBrowserOpen: true })
  try {
    const result = await Promise.race([flow.then(() => 'resolved', error => error.message), Bun.sleep(250).then(() => 'pending')])
    expect(result).toBe('Failed to clear MCP credentials from storage')
    expect(finishDiscovery).toBeUndefined()
    expect(data.mcpOAuth[key]?.accessToken).toBe('old-fixture-token')
  } finally {
    controller.abort()
    finishDiscovery?.()
    void flow.catch(() => {})
  }
})

test('client configuration cleanup reports a failed storage write', () => {
  data = { mcpOAuthClientConfig: { [key]: { clientSecret: 'fixture-secret' } } }
  failWrite = true
  expect(clearMcpClientConfig('fixture', config)).toBe(false)
  expect(data.mcpOAuthClientConfig[key]).toBeDefined()
  failWrite = false
  expect(clearMcpClientConfig('fixture', config)).toBe(true)
  expect(data.mcpOAuthClientConfig[key]).toBeUndefined()
})
