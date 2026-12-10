import { afterAll, beforeEach, expect, mock, test } from 'bun:test'

const configModule = { ...await import('../../services/mcp/config.js') }
const authModule = { ...await import('../../services/mcp/auth.js') }
const configUtils = { ...await import('../../utils/config.js') }
const cwdUtils = { ...await import('../../utils/cwd.js') }
const exitModule = { ...await import('../exit.js') }
const userConfig = { type: 'http' as const, url: 'https://user.fixture.invalid/', scope: 'user' as const }
let localConfig = { type: 'http' as const, url: 'https://local.fixture.invalid/', scope: 'local' as const }
const otherProject = 'G:/tmp/cc-haha-fixture-other-project'
let otherProjectConfig: typeof localConfig | undefined
let removedScope: string | undefined
let scanFailure: 'invalid' | 'throw' | undefined
const remove = mock(async (_name: string, scope: string) => { removedScope = scope })
const clearTokens = mock(() => true)
const clearClient = mock(() => true)
const cliError = mock((message?: string) => { throw new Error(`error:${message}`) })
const cliOk = mock(() => { throw new Error('fixture-exit') })

mock.module('../../services/mcp/config.js', () => ({
  ...configModule,
  getMcpConfigByName: () => localConfig,
  getMcpConfigsByScope: (scope: string) => {
    if (removedScope && scope === 'project' && scanFailure === 'throw') throw new Error('fixture read failure')
    const isOtherProject = cwdUtils.getCwd().replaceAll('\\', '/') === otherProject
    const config = scope === 'user' ? (removedScope === 'user' ? undefined : userConfig) : scope === 'local' ? (isOtherProject ? otherProjectConfig : removedScope === 'local' ? undefined : localConfig) : undefined
    return { servers: config ? { fixture: config } : {}, errors: removedScope && scope === 'project' && scanFailure === 'invalid' ? [{ path: 'mcpServers.fixture', message: 'fixture invalid' }] : [] }
  },
  removeMcpConfig: remove,
}))
mock.module('../../services/mcp/auth.js', () => ({ ...authModule, clearServerTokensFromLocalStorage: clearTokens, clearMcpClientConfig: clearClient }))
mock.module('../../utils/config.js', () => ({ ...configUtils, getGlobalConfig: () => ({ projects: otherProjectConfig ? { [otherProject]: {} } : {} }) }))
mock.module('../exit.js', () => ({ ...exitModule, cliError, cliOk }))
const { mcpRemoveHandler } = await import('./mcp.js')

beforeEach(() => { localConfig = { type: 'http', url: 'https://local.fixture.invalid/', scope: 'local' }; otherProjectConfig = undefined; removedScope = undefined; scanFailure = undefined; remove.mockClear(); clearTokens.mockReset(); clearTokens.mockImplementation(() => true); clearClient.mockReset(); clearClient.mockImplementation(() => true); cliError.mockClear(); cliOk.mockClear() })
afterAll(() => {
  mock.module('../../services/mcp/config.js', () => configModule)
  mock.module('../../services/mcp/auth.js', () => authModule)
  mock.module('../../utils/config.js', () => configUtils)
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

test('removing a local server preserves credentials used by a different registered project', async () => {
  otherProjectConfig = { ...localConfig }
  await expect(mcpRemoveHandler('fixture', { scope: 'local' })).rejects.toThrow('fixture-exit')
  expect(remove).toHaveBeenCalledWith('fixture', 'local')
  expect(clearTokens).not.toHaveBeenCalled()
  expect(clearClient).not.toHaveBeenCalled()
})

test.each(['invalid', 'throw'] as const)('retains credentials when shared reference inspection is %s', async failure => {
  scanFailure = failure
  await expect(mcpRemoveHandler('fixture', { scope: 'user' })).rejects.toThrow('shared references could not be checked')
  expect(remove).toHaveBeenCalledWith('fixture', 'user')
  expect(clearTokens).not.toHaveBeenCalled()
  expect(clearClient).not.toHaveBeenCalled()
  expect(cliOk).not.toHaveBeenCalled()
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
