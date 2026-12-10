import '../../../preload.ts'
import { afterAll, expect, mock, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { getOriginalCwd, setCwdState, setOriginalCwd } from '../../bootstrap/state.js'
import { getServerKey } from '../../services/mcp/auth.js'
import { addMcpConfig, getMcpConfigsByScope } from '../../services/mcp/config.js'
import { _setGlobalConfigCacheForTesting, enableConfigs, getProjectPathForConfig } from '../../utils/config.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { getGlobalClaudeFile } from '../../utils/env.js'
import { getSecureStorage } from '../../utils/secureStorage/index.js'

const exitModule = { ...await import('../exit.js') }
mock.module('../exit.js', () => ({ ...exitModule, cliOk: () => { throw new Error('fixture-exit') }, cliError: (message: string) => { throw new Error(message) } }))
const { mcpRemoveHandler } = await import('./mcp.js')
afterAll(() => mock.module('../exit.js', () => exitModule))

function resetCaches() {
  getGlobalClaudeFile.cache.clear?.()
  getProjectPathForConfig.cache.clear?.()
  _setGlobalConfigCacheForTesting(null)
}

test('CLI deletion preserves a registered second project credential in real isolated storage', async () => {
  const tmpDir = await fs.mkdtemp('G:/tmp/cc-haha-upstream-tools-test/cli-shared-delete-')
  const projectA = path.join(tmpDir, 'a'), projectB = path.join(tmpDir, 'b')
  await fs.mkdir(projectA); await fs.mkdir(projectB)
  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR, oldNodeEnv = process.env.NODE_ENV, oldCwd = getOriginalCwd()
  const name = 'cli-shared-fixture'
  const serverConfig = { type: 'http' as const, url: 'https://fixture.invalid/mcp' }
  try {
    process.env.CLAUDE_CONFIG_DIR = tmpDir; process.env.NODE_ENV = 'development'
    setOriginalCwd(projectA); setCwdState(projectA); resetCaches(); enableConfigs()
    for (const cwd of [projectA, projectB]) await runWithCwdOverride(cwd, () => addMcpConfig(name, serverConfig, 'local'))
    const key = getServerKey(name, serverConfig)
    const storage = getSecureStorage()
    expect(storage.update({ mcpOAuth: { [key]: { serverName: name, serverUrl: serverConfig.url, accessToken: 'fixture-only-token', expiresAt: 1 } } }).success).toBe(true)
    await expect(runWithCwdOverride(projectA, () => mcpRemoveHandler(name, { scope: 'local' }))).rejects.toThrow('fixture-exit')
    expect(storage.read()?.mcpOAuth?.[key]?.accessToken).toBe('fixture-only-token')
    expect(runWithCwdOverride(projectA, () => getMcpConfigsByScope('local').servers[name])).toBeUndefined()
    expect(runWithCwdOverride(projectB, () => getMcpConfigsByScope('local').servers[name])).toBeDefined()
    await expect(runWithCwdOverride(projectB, () => mcpRemoveHandler(name, { scope: 'local' }))).rejects.toThrow('fixture-exit')
    expect(storage.read()?.mcpOAuth?.[key]).toBeUndefined()
    expect(runWithCwdOverride(projectB, () => getMcpConfigsByScope('local').servers[name])).toBeUndefined()
  } finally {
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfigDir
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv
    setOriginalCwd(oldCwd); setCwdState(oldCwd); resetCaches()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}, 15000)
