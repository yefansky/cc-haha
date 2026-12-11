import { expect, test } from 'bun:test'
import { getToolSearchMode, isToolSearchEnabled, isToolSearchEnabledOptimistic } from './toolSearch.js'
import { HOST_TOOL_SEARCH_MARKER, HOST_TOOL_SEARCH_MODEL } from './managedEnvConstants.js'
import { TOOL_SEARCH_TOOL_NAME } from '../tools/ToolSearchTool/prompt.js'

test('host marker permits only the selected model and leaves explicit modes unchanged', async () => {
  const keys = ['ENABLE_TOOL_SEARCH', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', HOST_TOOL_SEARCH_MARKER, 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS', 'ANTHROPIC_BASE_URL'] as const
  const old = keys.map(key => process.env[key])
  try {
    delete process.env.ENABLE_TOOL_SEARCH
    delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env[HOST_TOOL_SEARCH_MARKER] = HOST_TOOL_SEARCH_MODEL
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1234/proxy'
    expect(isToolSearchEnabledOptimistic()).toBe(true)
    const tools = [{ name: TOOL_SEARCH_TOOL_NAME }] as any
    const permission = async () => ({} as any)
    expect(await isToolSearchEnabled(HOST_TOOL_SEARCH_MODEL, tools, permission, [])).toBe(true)
    expect(await isToolSearchEnabled('other-model', tools, permission, [])).toBe(false)
    for (const [value, mode] of [['false', 'standard'], ['true', 'tst'], ['auto:50', 'tst-auto']] as const) {
      process.env.ENABLE_TOOL_SEARCH = value
      expect(getToolSearchMode()).toBe(mode)
    }
    delete process.env.ENABLE_TOOL_SEARCH
    process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1'
    expect(isToolSearchEnabledOptimistic()).toBe(false)
    delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
    delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
    expect(isToolSearchEnabledOptimistic()).toBe(false)
  } finally {
    keys.forEach((key, index) => { if (old[index] === undefined) delete process.env[key]; else process.env[key] = old[index] })
  }
})
