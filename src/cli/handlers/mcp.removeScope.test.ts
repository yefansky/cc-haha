import { afterAll, beforeEach, expect, mock, test } from 'bun:test'

const configModule = { ...await import('../../services/mcp/config.js') }
const authModule = { ...await import('../../services/mcp/auth.js') }
const exitModule = { ...await import('../exit.js') }
const userConfig = { type: 'http' as const, url: 'https://user.fixture.invalid/', scope: 'user' as const }
let localConfig = { type: 'http' as const, url: 'https://local.fixture.invalid/', scope: 'local' as const }
const remove = mock(async () => {})
const clearTokens = mock(() => true)
const clearClient = mock(() => true)
const cliError = mock((message?: string) => { throw new Error(`error:${message}`) })
const cliOk = mock(() => { throw new Error('fixture-exit') })

mock.module('../../services/mcp/config.js', () => ({
  ...configModule,
  getMcpConfigByName: () => localConfig,
  getMcpConfigsByScope: (scope: string) => ({ servers: scope === 'user' ? { fixture: userConfig } : scope === 'local' ? { fixture: localConfig } : {}, errors: [] }),
  removeMcpConfig: remove,
}))
mock.module('../../services/mcp/auth.js', () => ({ ...authModule, clearServerTokensFromLocalStorage: clearTokens, clearMcpClientConfig: clearClient }))
mock.module('../exit.js', () => ({ ...exitModule, cliError, cliOk }))
const { mcpRemoveHandler } = await import('./mcp.js')

beforeEach(() => { localConfig = { type: 'http', url: 'https://local.fixture.invalid/', scope: 'local' }; remove.mockClear(); clearTokens.mockReset(); clearTokens.mockImplementation(() => true); clearClient.mockReset(); clearClient.mockImplementation(() => true); cliError.mockClear(); cliOk.mockClear() })
afterAll(() => {
  mock.module('../../services/mcp/config.js', () => configModule)
  mock.module('../../services/mcp/auth.js', () => authModule)
  mock.module('../exit.js', () => exitModule)
})

test('removing user scope clears credentials for that scope, not a higher-precedence local server', async () => {
  await expect(mcpRemoveHandler('fixture', { scope: 'user' })).rejects.toThrow('fixture-exit')
  expect(remove).toHaveBeenCalledWith('fixture', 'user')
  expect(clearTokens).toHaveBeenCalledWith('fixture', userConfig)
  expect(clearClient).toHaveBeenCalledWith('fixture', userConfig)
})

test('removing one scope preserves credentials shared with a remaining scope', async () => {
  localConfig = { ...localConfig, url: userConfig.url }
  await expect(mcpRemoveHandler('fixture', { scope: 'user' })).rejects.toThrow('fixture-exit')
  expect(remove).toHaveBeenCalledWith('fixture', 'user')
  expect(clearTokens).not.toHaveBeenCalled()
  expect(clearClient).not.toHaveBeenCalled()
})

test.each(['tokens', 'client'])('reports partial removal when %s cleanup fails', async failedPart => {
  if (failedPart === 'tokens') clearTokens.mockImplementation(() => false)
  else clearClient.mockImplementation(() => { throw new Error('fixture failure') })
  await expect(mcpRemoveHandler('fixture', { scope: 'user' })).rejects.toThrow('configuration was removed')
  expect(remove).toHaveBeenCalledWith('fixture', 'user')
  expect(clearTokens).toHaveBeenCalledWith('fixture', userConfig)
  expect(clearClient).toHaveBeenCalledWith('fixture', userConfig)
  expect(cliOk).not.toHaveBeenCalled()
})
