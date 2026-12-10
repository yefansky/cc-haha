import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import type { Tool, Tools } from '../Tool.js'

const analyzeModule = { ...await import('./analyzeContext.js') }
const contextModule = { ...await import('./context.js') }
const apiModule = { ...await import('./api.js') }
const originalMode = process.env.ENABLE_TOOL_SEARCH
const originalBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
const countTokens = mock(async (schemas: any[]): Promise<number | null> => schemas[0].fixtureModel === 'model-b' ? 20 : schemas[0].fixtureWeight)
mock.module('./analyzeContext.js', () => ({ ...analyzeModule, countToolSchemasTokens: countTokens, TOOL_TOKEN_COUNT_OVERHEAD: 0 }))
mock.module('./api.js', () => ({ ...apiModule, toolToAPISchema: async (tool: Tool & { fixtureWeight: number }, options: { model: string; getToolPermissionContext: () => Promise<any>; agents: any[] }) => { if (tool.fixtureWeight === -1) throw new Error('fixture schema failure'); return { name: tool.name, fixtureWeight: (await options.getToolPermissionContext()).fixtureWeight ?? options.agents[0]?.fixtureWeight ?? tool.fixtureWeight, fixtureModel: options.model } } }))
mock.module('./context.js', () => ({ ...contextModule, getContextWindowForModel: () => 1000 }))
const { isToolSearchEnabled } = await import('./toolSearch.js')
const permissions = async () => ({} as any)
const makeTools = (weight: number, suffix: string): Tools => [
  { name: 'ToolSearch' },
  { name: `mcp__fixture__${suffix}`, isMcp: true, fixtureWeight: weight, prompt: async () => '' },
] as unknown as Tools

beforeEach(() => { process.env.ENABLE_TOOL_SEARCH = 'auto:10'; delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; countTokens.mockReset(); countTokens.mockImplementation(async schemas => schemas[0].fixtureModel === 'model-b' ? 20 : schemas[0].fixtureWeight) })
afterAll(() => {
  if (originalMode === undefined) delete process.env.ENABLE_TOOL_SEARCH; else process.env.ENABLE_TOOL_SEARCH = originalMode
  if (originalBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = originalBetas
  mock.module('./analyzeContext.js', () => analyzeModule)
  mock.module('./context.js', () => contextModule)
  mock.module('./api.js', () => apiModule)
})

test('auto search recounts when the model changes for the same tool names', async () => {
  const tools = makeTools(200, 'model')
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
  expect(await isToolSearchEnabled('model-b', tools, permissions, [])).toBe(false)
  expect(countTokens).toHaveBeenCalledTimes(2)
})

test('auto search recounts a changed definition with the same tool name', async () => {
  const small = makeTools(20, 'schema')
  const large = makeTools(200, 'schema')
  expect(await isToolSearchEnabled('model-a', small, permissions, [])).toBe(false)
  expect(await isToolSearchEnabled('model-a', large, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(2)
})

test('auto search shares concurrent and repeated identical counts', async () => {
  const tools = makeTools(200, 'same')
  const results = await Promise.all([
    isToolSearchEnabled('model-a', tools, permissions, []),
    isToolSearchEnabled('model-a', tools, permissions, []),
  ])
  expect(results).toEqual([true, true])
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(1)
})

test('a failed count is not cached and the next request retries', async () => {
  const tools = makeTools(200, 'retry')
  countTokens.mockImplementationOnce(async () => null)
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(false)
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(2)
})

test.each([Number.NaN, Number.POSITIVE_INFINITY, -1])('an invalid count %s falls back and is retried', async invalid => {
  const tools = makeTools(200, `invalid-${String(invalid)}`)
  countTokens.mockImplementationOnce(async () => invalid)
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(false)
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(2)
})

test('permission-dependent schema changes trigger a fresh count', async () => {
  let fixtureWeight = 20
  const dynamicPermissions = async () => ({ fixtureWeight } as any)
  const tools = makeTools(20, 'permission')
  expect(await isToolSearchEnabled('model-a', tools, dynamicPermissions, [])).toBe(false)
  fixtureWeight = 200
  expect(await isToolSearchEnabled('model-a', tools, dynamicPermissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(2)
})

test('agent-dependent schema changes trigger a fresh count', async () => {
  const tools = makeTools(20, 'agent')
  expect(await isToolSearchEnabled('model-a', tools, permissions, [{ fixtureWeight: 20 } as any])).toBe(false)
  expect(await isToolSearchEnabled('model-a', tools, permissions, [{ fixtureWeight: 200 } as any])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(2)
})

test('endpoint changes do not reuse a count from the previous provider context', async () => {
  const before = process.env.ANTHROPIC_BASE_URL
  try {
    const tools = makeTools(200, 'endpoint')
    process.env.ANTHROPIC_BASE_URL = 'https://first.fixture.invalid'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    process.env.ANTHROPIC_BASE_URL = 'https://second.fixture.invalid'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(2)
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = before
  }
})

test('fallback model changes do not reuse a count from the previous context', async () => {
  const before = process.env.ANTHROPIC_SMALL_FAST_MODEL
  try {
    const tools = makeTools(200, 'fallback-model')
    process.env.ANTHROPIC_SMALL_FAST_MODEL = 'fixture-small-a'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    process.env.ANTHROPIC_SMALL_FAST_MODEL = 'fixture-small-b'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(2)
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_SMALL_FAST_MODEL; else process.env.ANTHROPIC_SMALL_FAST_MODEL = before
  }
})

test('an in-flight count is discarded if the endpoint changes before it completes', async () => {
  const before = process.env.ANTHROPIC_BASE_URL
  let finish!: (value: number | null) => void
  try {
    const tools = makeTools(200, 'endpoint-inflight')
    process.env.ANTHROPIC_BASE_URL = 'https://first.fixture.invalid'
    countTokens.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = isToolSearchEnabled('model-a', tools, permissions, [])
    for (let i = 0; !finish && i < 50; i++) await Bun.sleep(5)
    expect(finish).toBeDefined()
    process.env.ANTHROPIC_BASE_URL = 'https://second.fixture.invalid'
    finish(200)
    expect(await pending).toBe(false) // character fallback for the fixture
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    process.env.ANTHROPIC_BASE_URL = 'https://first.fixture.invalid'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(3)
  } finally {
    finish?.(null)
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = before
  }
})

test('explicit off and always-on modes do not invoke auto counting', async () => {
  const tools = makeTools(200, 'modes')
  process.env.ENABLE_TOOL_SEARCH = 'false'
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(false)
  process.env.ENABLE_TOOL_SEARCH = 'true'
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
  expect(countTokens).not.toHaveBeenCalled()
})

test('an unsupported model keeps tool search disabled without counting', async () => {
  expect(await isToolSearchEnabled('claude-haiku-fixture', makeTools(200, 'unsupported'), permissions, [])).toBe(false)
  expect(countTokens).not.toHaveBeenCalled()
})

test('schema rendering failure falls back without caching the failure', async () => {
  const broken = makeTools(-1, 'render-failure')
  expect(await isToolSearchEnabled('model-a', broken, permissions, [])).toBe(false)
  expect(countTokens).not.toHaveBeenCalled()
  expect(await isToolSearchEnabled('model-a', makeTools(200, 'render-failure'), permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(1)
})

test('cached counts expire without changing tool availability', async () => {
  let now = 100_000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const tools = makeTools(200, 'expiry')
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    now += 60_001
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(2)
  } finally { clock.mockRestore() }
})

test('the count cache evicts the least recently used entry at its limit', async () => {
  const tools = Array.from({ length: 33 }, (_, i) => makeTools(200, `bounded-${i}`))
  for (const item of tools) expect(await isToolSearchEnabled('model-a', item, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(33)
  expect(await isToolSearchEnabled('model-a', tools[0]!, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(34)
  expect(await isToolSearchEnabled('model-a', tools[32]!, permissions, [])).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(34)
})

test('an expired failing count cannot evict its successful replacement', async () => {
  let now = 200_000
  let finish!: (value: number | null) => void
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const tools = makeTools(200, 'late-failure')
    countTokens.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = isToolSearchEnabled('model-a', tools, permissions, [])
    for (let i = 0; !finish && i < 50; i++) await Bun.sleep(5)
    expect(finish).toBeDefined()
    now += 60_001
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    finish(null)
    expect(await pending).toBe(false)
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(2)
  } finally { finish?.(null); clock.mockRestore() }
})

test.each([
  ['ANTHROPIC_FOUNDRY_BASE_URL', 'CLAUDE_CODE_USE_FOUNDRY'],
  ['ANTHROPIC_FOUNDRY_RESOURCE', 'CLAUDE_CODE_USE_FOUNDRY'],
  ['ANTHROPIC_BEDROCK_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK'],
  ['ANTHROPIC_VERTEX_PROJECT_ID', 'CLAUDE_CODE_USE_VERTEX'],
  ['AWS_PROFILE', 'CLAUDE_CODE_USE_BEDROCK'],
  ['GCLOUD_PROJECT', 'CLAUDE_CODE_USE_VERTEX'],
  ['GOOGLE_CLOUD_PROJECT', 'CLAUDE_CODE_USE_VERTEX'],
])('auto search recounts after %s changes', async (name, providerFlag) => {
  const previous = process.env[name]
  const flags = ['CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']
  const previousFlags = flags.map(flag => process.env[flag])
  try {
    for (const flag of flags) delete process.env[flag]
    process.env[providerFlag] = '1'
    const tools = makeTools(200, `routing-${name}`)
    process.env[name] = 'fixture-route-one'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    process.env[name] = 'fixture-route-two'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(2)
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous
    flags.forEach((flag, index) => { const value = previousFlags[index]; if (value === undefined) delete process.env[flag]; else process.env[flag] = value })
  }
})


test('a pending count is discarded when the Foundry endpoint changes', async () => {
  const before = process.env.ANTHROPIC_FOUNDRY_BASE_URL
  const flags = ['CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']
  const previousFlags = flags.map(flag => process.env[flag])
  let finish!: (value: number | null) => void
  try {
    for (const flag of flags) delete process.env[flag]
    process.env.CLAUDE_CODE_USE_FOUNDRY = '1'
    const tools = makeTools(200, 'foundry-inflight')
    process.env.ANTHROPIC_FOUNDRY_BASE_URL = 'https://first.fixture.invalid'
    countTokens.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = isToolSearchEnabled('model-a', tools, permissions, [])
    for (let i = 0; !finish && i < 50; i++) await Bun.sleep(5)
    expect(finish).toBeDefined()
    process.env.ANTHROPIC_FOUNDRY_BASE_URL = 'https://second.fixture.invalid'
    finish(200)
    expect(await pending).toBe(false)
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    process.env.ANTHROPIC_FOUNDRY_BASE_URL = 'https://first.fixture.invalid'
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    expect(countTokens).toHaveBeenCalledTimes(3)
  } finally {
    finish?.(null)
    if (before === undefined) delete process.env.ANTHROPIC_FOUNDRY_BASE_URL; else process.env.ANTHROPIC_FOUNDRY_BASE_URL = before
    flags.forEach((flag, index) => { const value = previousFlags[index]; if (value === undefined) delete process.env[flag]; else process.env[flag] = value })
  }
})

test('estimate-only auto search uses local fallback without requesting remote counts', async () => {
  const tools = makeTools(200, 'estimate-no-cache')
  expect(await isToolSearchEnabled('model-a', tools, permissions, [], 'fixture', { estimateOnly: true })).toBe(false)
  expect(countTokens).not.toHaveBeenCalled()
})

test('estimate-only auto search reuses completed counts without requesting again', async () => {
  const tools = makeTools(200, 'estimate-cached')
  expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
  expect(await isToolSearchEnabled('model-a', tools, permissions, [], 'fixture', { estimateOnly: true })).toBe(true)
  expect(countTokens).toHaveBeenCalledTimes(1)
})

test('estimate-only auto search does not wait for a pending count', async () => {
  let finish!: (value: number | null) => void
  const tools = makeTools(200, 'estimate-inflight')
  countTokens.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = isToolSearchEnabled('model-a', tools, permissions, [])
  try {
    for (let i = 0; !finish && i < 50; i++) await Bun.sleep(5)
    expect(finish).toBeDefined()
    const result = await Promise.race([
      isToolSearchEnabled('model-a', tools, permissions, [], 'fixture', { estimateOnly: true }),
      Bun.sleep(200).then(() => 'timeout'),
    ])
    expect(result).toBe(false)
    expect(countTokens).toHaveBeenCalledTimes(1)
  } finally {
    finish?.(200)
    await pending
  }
})

test('estimate-only ignores expired and changed schemas without requesting counts', async () => {
  const clock = spyOn(Date, 'now')
  try {
    clock.mockReturnValue(100000)
    const tools = makeTools(200, 'estimate-expiry')
    expect(await isToolSearchEnabled('model-a', tools, permissions, [])).toBe(true)
    clock.mockReturnValue(160001)
    expect(await isToolSearchEnabled('model-a', tools, permissions, [], 'fixture', { estimateOnly: true })).toBe(false)
    expect(await isToolSearchEnabled('model-a', makeTools(201, 'estimate-expiry'), permissions, [], 'fixture', { estimateOnly: true })).toBe(false)
    expect(countTokens).toHaveBeenCalledTimes(1)
  } finally {
    clock.mockRestore()
  }
})
