import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type { Tool } from '../Tool.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
} from '../services/mcp/types.js'
import { Stream } from '../utils/stream.js'
import { StructuredIO } from './structuredIO.js'

const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY
process.env.ANTHROPIC_API_KEY = 'test-key'

const mcpClient = { ...await import('../services/mcp/client.js') }
const mcpConfig = { ...await import('../services/mcp/config.js') }
const mcpAuth = { ...await import('../services/mcp/auth.js') }
const pluginInstall = { ...await import('../utils/plugins/headlessPluginInstall.js') }
const contextModule = { ...await import('../commands/context/context-noninteractive.js') }
let assembledTools: Tool[] = []
const fixtureTool = { name: 'mcp__test-server__lookup', isReadOnly: () => true, isEnabled: () => true } as unknown as Tool

let resolveDynamicConnect: ((client: ConnectedMCPServer) => void) | undefined
let deferDynamicConnect = false
let isDisabled = false
let hasConfig = true
let resolvePluginInstall: ((installed: boolean) => void) | undefined
let deferPluginInstall = false
let resolveReconnect: ((result: ReturnType<typeof reconnectResult>) => void) | undefined
const cleanup = mock(async () => {})
const clearServerCache = mock(async () => {})
const revokeServerCache = mock(async () => {})
const revokeServerTokens = mock(async (): Promise<'cleared' | 'changed' | 'failed'> => 'cleared')
let resolveOAuth: (() => void) | undefined
const performMCPOAuthFlow = mock((_name: string, _config: unknown, onUrl: (url: string) => void) => {
  onUrl('http://127.0.0.1/fixture')
  return new Promise<void>(resolve => { resolveOAuth = resolve })
})

function reconnectResult(
  client: MCPServerConnection = connectedClient(),
  withAssets = false,
) {
  return {
    name: 'test-server',
    client,
    tools: withAssets ? [{ name: 'mcp__test-server__lookup' } as Tool] : [],
    commands: withAssets
      ? [{ name: 'mcp__test-server__prompt', description: '', argumentHint: '' }]
      : [],
    resources: withAssets
      ? [{
          server: 'test-server',
          uri: 'test://resource',
          name: 'resource',
        }]
      : [],
  }
}

function connectedClient(): ConnectedMCPServer {
  return {
    name: 'test-server',
    type: 'connected',
    client: {} as ConnectedMCPServer['client'],
    capabilities: {},
    config: { type: 'sse', url: 'https://example.com/mcp' },
    cleanup,
  }
}

function failedClient(): MCPServerConnection {
  return {
    name: 'test-server',
    type: 'failed',
    config: { type: 'sse', url: 'https://example.com/mcp' },
    error: 'reconnect failed',
  }
}

mock.module('../services/mcp/client.js', () => ({
  ...mcpClient,
  reconnectMcpServerImpl: () =>
    new Promise<ReturnType<typeof reconnectResult>>(resolve => {
      resolveReconnect = resolve
    }),
  clearServerCache,
  revokeServerCache,
  connectToServer: async (_name: string, config: ConnectedMCPServer['config']) => deferDynamicConnect ? new Promise<ConnectedMCPServer>(resolve => { resolveDynamicConnect = resolve }) : { ...connectedClient(), config },
  fetchToolsForClient: async () => [fixtureTool],
}))

mock.module('../services/mcp/config.js', () => ({
  ...mcpConfig,
  getAllMcpConfigs: async () => ({ servers: { 'test-server': { type: 'sse', url: 'https://example.com/new-mcp' } }, errors: [] }),
  getMcpConfigByName: () =>
    hasConfig
      ? {
          type: 'sse',
          url: 'https://example.com/mcp',
        }
      : undefined,
  isMcpServerDisabled: () => isDisabled,
  setMcpServerEnabled: (_name: string, enabled: boolean) => {
    isDisabled = !enabled
  },
}))

mock.module('../services/mcp/auth.js', () => ({ ...mcpAuth, revokeServerTokens, performMCPOAuthFlow }))
mock.module('../utils/plugins/headlessPluginInstall.js', () => ({ ...pluginInstall, installPluginsForHeadless: () => deferPluginInstall ? new Promise<boolean>(resolve => { resolvePluginInstall = resolve }) : Promise.resolve(false) }))
mock.module('../commands/context/context-noninteractive.js', () => ({ ...contextModule, collectContextData: async ({ options }: any) => { assembledTools = options.tools; return {} } }))

const { __runHeadlessStreamingForTests } = await import('./print.js')

function startHeadless(input: Stream<string>, initialClient?: MCPServerConnection) {
  const io = new StructuredIO(input)
  let state = getDefaultAppState()
  state = {
    ...state,
    mcp: {
      ...state.mcp,
      clients: [
        initialClient ?? {
          name: 'test-server',
          type: 'disabled',
          config: { type: 'sse', url: 'https://example.com/mcp' },
        },
        {
          name: 'other-server',
          type: 'pending',
          config: { type: 'stdio', command: 'other' },
        },
      ],
      tools: [{ name: 'mcp__test-server__old' } as Tool],
      commands: [
        { name: 'mcp__test-server__old', description: '', argumentHint: '' },
      ],
      resources: { 'test-server': [] },
    },
  }
  const output = __runHeadlessStreamingForTests(
    io,
    [],
    [],
    [],
    [],
    (() => undefined) as unknown as CanUseToolFn,
    {},
    () => state,
    update => {
      state = update(state)
    },
    [],
    { outputFormat: 'stream-json' },
  )
  return { io, output, getState: () => state }
}

async function nextControlResponse(output: AsyncIterable<unknown>) {
  for await (const message of output) {
    if ((message as { type?: string }).type === 'control_response') return message
  }
  throw new Error('Missing control response')
}

afterEach(() => {
  hasConfig = true
  deferDynamicConnect = false
  resolveDynamicConnect = undefined
  isDisabled = false
  resolveReconnect = undefined
  resolveOAuth = undefined
  deferPluginInstall = false
  resolvePluginInstall = undefined
  clearServerCache.mockClear()
  revokeServerCache.mockClear()
  revokeServerTokens.mockReset()
  revokeServerTokens.mockImplementation(async () => 'cleared')
  cleanup.mockClear()
})

afterAll(() => {
  mock.module('../services/mcp/client.js', () => mcpClient)
  mock.module('../services/mcp/config.js', () => mcpConfig)
  mock.module('../services/mcp/auth.js', () => mcpAuth)
  mock.module('../utils/plugins/headlessPluginInstall.js', () => pluginInstall)
  mock.module('../commands/context/context-noninteractive.js', () => contextModule)
  if (originalAnthropicApiKey === undefined) {
    delete process.env.ANTHROPIC_API_KEY
  } else {
    process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey
  }
})

describe('headless MCP reconnect races', () => {
  test('keeps a server disabled when reconnect resolves after disable', async () => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'reconnect-1',
        request: { subtype: 'mcp_reconnect', serverName: 'test-server' },
      })}\n`,
    )

    await Bun.sleep(0)
    isDisabled = true
    resolveReconnect?.(reconnectResult(connectedClient(), true))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: 'reconnect-1', subtype: 'success' },
    })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(clearServerCache).not.toHaveBeenCalled()
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.clients[1]?.name).toBe('other-server')
    input.done()
  })

  test('keeps a server disabled when enable reconnect loses to disable', async () => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'toggle-1',
        request: {
          subtype: 'mcp_toggle',
          serverName: 'test-server',
          enabled: true,
        },
      })}\n`,
    )

    await Bun.sleep(0)
    isDisabled = true
    resolveReconnect?.(reconnectResult(connectedClient(), true))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: 'toggle-1', subtype: 'success' },
    })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(clearServerCache).not.toHaveBeenCalled()
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.clients[1]?.name).toBe('other-server')
    input.done()
  })

  test.each([
    ['mcp_reconnect', 'missing-reconnect'],
    ['mcp_toggle', 'missing-toggle'],
  ] as const)('rejects %s when the server config is missing', async (subtype, requestId) => {
    hasConfig = false
    const input = new Stream<string>()
    const { output } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'missing-server' }
          : { subtype, serverName: 'missing-server', enabled: false },
      })}\n`,
    )

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: {
        request_id: requestId,
        subtype: 'error',
        error: 'Server not found: missing-server',
      },
    })
    input.done()
  })

  test('disables and clears a connected server', async () => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input, connectedClient())
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'toggle-disable',
        request: {
          subtype: 'mcp_toggle',
          serverName: 'test-server',
          enabled: false,
        },
      })}\n`,
    )

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: 'toggle-disable', subtype: 'success' },
    })
    expect(revokeServerCache).toHaveBeenCalledWith(
      'test-server',
      { type: 'sse', url: 'https://example.com/mcp' },
      expect.objectContaining({ type: 'connected' }),
    )
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.clients[1]?.name).toBe('other-server')
    input.done()
  })

  test.each([
    ['mcp_reconnect', 'reconnect-success'],
    ['mcp_toggle', 'toggle-success'],
  ] as const)('stores a successful %s result', async (subtype, requestId) => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'test-server' }
          : { subtype, serverName: 'test-server', enabled: true },
      })}\n`,
    )

    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(connectedClient(), true))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: { request_id: requestId, subtype: 'success' },
    })
    expect(getState().mcp.clients[0]?.type).toBe('connected')
    expect(getState().mcp.tools).toHaveLength(1)
    expect(getState().mcp.commands).toHaveLength(1)
    expect(getState().mcp.resources['test-server']).toHaveLength(1)
    input.done()
  })

  test.each([
    ['mcp_reconnect', 'reconnect-failed'],
    ['mcp_toggle', 'toggle-failed'],
  ] as const)('reports a failed %s result', async (subtype, requestId) => {
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    input.enqueue(
      `${JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'test-server' }
          : { subtype, serverName: 'test-server', enabled: true },
      })}\n`,
    )

    await Bun.sleep(0)
    resolveReconnect?.(reconnectResult(failedClient()))

    await expect(nextControlResponse(output)).resolves.toMatchObject({
      type: 'control_response',
      response: {
        request_id: requestId,
        subtype: 'error',
        error: 'reconnect failed',
      },
    })
    expect(getState().mcp.clients[0]?.type).toBe('failed')
    input.done()
  })
})

test.each(['mcp_reconnect', 'mcp_toggle'] as const)(
  'preserves a later enable while stale %s cleanup is pending',
  async subtype => {
    let finishCleanup!: () => void
    const cleanupFinished = new Promise<void>(resolve => { finishCleanup = resolve })
    cleanup.mockImplementationOnce(() => cleanupFinished)
    const input = new Stream<string>()
    const { output, getState } = startHeadless(input)
    const iterator = output[Symbol.asyncIterator]()
    const nextResponse = async () => {
      while (true) {
        const { value, done } = await iterator.next()
        if (done) throw new Error('Missing control response')
        if (value.type === 'control_response') return value
      }
    }
    try {
      input.enqueue(`${JSON.stringify({
        type: 'control_request',
        request_id: 'old-reconnect',
        request: subtype === 'mcp_reconnect'
          ? { subtype, serverName: 'test-server' }
          : { subtype, serverName: 'test-server', enabled: true },
      })}\n`)
      await Bun.sleep(0)
      isDisabled = true
      resolveReconnect?.(reconnectResult())
      // Cleanup may wait on transport shutdown. It must not postpone the
      // disabled state write into a future enable operation.
      const response = nextResponse()
      const responded = await Promise.race([
        response.then(() => true),
        Bun.sleep(100).then(() => false),
      ])
      expect(responded).toBe(true)
      expect(getState().mcp.clients[0]?.type).toBe('disabled')
      input.enqueue(`${JSON.stringify({
        type: 'control_request',
        request_id: 'new-enable',
        request: { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true },
      })}\n`)
      await Bun.sleep(0)
      const newer = connectedClient()
      resolveReconnect?.(reconnectResult(newer, true))
      await nextResponse()
      expect(isDisabled).toBe(false)
      expect(getState().mcp.clients[0]).toBe(newer)
      finishCleanup()
      await cleanupFinished
      await Bun.sleep(0)
      expect(getState().mcp.clients[0]).toBe(newer)
      expect(getState().mcp.tools).toHaveLength(1)
      expect(getState().mcp.commands).toHaveLength(1)
      expect(getState().mcp.resources['test-server']).toHaveLength(1)
    } finally {
      finishCleanup()
      input.done()
    }
  },
)


test('clear auth reconnect cannot restore a server disabled while it was connecting', async () => {
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input)
  try {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'clear', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    expect(revokeServerCache).toHaveBeenCalledWith('test-server', expect.objectContaining({ type: 'sse' }))
    isDisabled = true
    resolveReconnect!(reconnectResult(connectedClient(), true))
    await nextControlResponse(output)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(getState().mcp.clients[0]?.type).toBe('disabled')
    expect(getState().mcp.tools.some(t => t.name?.startsWith('mcp__test-server__'))).toBe(false)
  } finally { input.done() }
})

test('clear auth revokes the old connection before waiting for token removal', async () => {
  let finishTokens!: () => void
  revokeServerTokens.mockImplementationOnce(() => new Promise<'cleared'>(resolve => { finishTokens = () => resolve('cleared') }))
  const input = new Stream<string>()
  const { output } = startHeadless(input, connectedClient())
  try {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'clear-delayed', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    for (let i = 0; !finishTokens && i < 50; i++) await Bun.sleep(5)
    expect(finishTokens).toBeDefined()
    expect(revokeServerCache).toHaveBeenCalledTimes(1)
    isDisabled = true
    finishTokens()
    await nextControlResponse(output)
    expect(resolveReconnect).toBeUndefined()
  } finally {
    finishTokens?.()
    input.done()
  }
})

test('slow connection cleanup does not delay clearing credentials', async () => {
  let finishCache!: () => void
  revokeServerCache.mockImplementationOnce(() => new Promise<void>(resolve => { finishCache = resolve }))
  const input = new Stream<string>()
  const { output } = startHeadless(input, connectedClient())
  try {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'slow-cache', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    for (let i = 0; !finishCache && i < 50; i++) await Bun.sleep(5)
    expect(finishCache).toBeDefined()
    expect(revokeServerTokens).toHaveBeenCalledTimes(1)
    finishCache()
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    resolveReconnect!(reconnectResult())
    await nextControlResponse(output)
  } finally {
    finishCache?.()
    input.done()
  }
})

test('clear auth reports credentials changed instead of reconnecting', async () => {
  revokeServerTokens.mockImplementationOnce(async () => 'changed')
  const input = new Stream<string>()
  const { output } = startHeadless(input, connectedClient())
  try {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'changed-credentials', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    expect(await nextControlResponse(output)).toMatchObject({ response: { subtype: 'error', error: 'MCP credentials changed during clear auth' } })
    expect(resolveReconnect).toBeUndefined()
  } finally { input.done() }
})

test('clear auth reports storage failure instead of reconnecting', async () => {
  revokeServerTokens.mockImplementationOnce(async () => 'failed')
  const input = new Stream<string>()
  const { output } = startHeadless(input, connectedClient())
  try {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'failed-credentials', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    expect(await nextControlResponse(output)).toMatchObject({ response: { subtype: 'error', error: 'Failed to clear MCP credentials from storage' } })
    expect(resolveReconnect).toBeUndefined()
  } finally { input.done() }
})

test('clear auth does not reconnect an old config after a background plugin refresh', async () => {
  deferPluginInstall = true
  let finishTokens!: () => void
  revokeServerTokens.mockImplementationOnce(() => new Promise<'cleared'>(resolve => { finishTokens = () => resolve('cleared') }))
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input, connectedClient())
  try {
    for (let i = 0; !resolvePluginInstall && i < 100; i++) await Bun.sleep(5)
    expect(resolvePluginInstall).toBeDefined()
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'clear-before-plugin', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    for (let i = 0; !finishTokens && i < 50; i++) await Bun.sleep(5)
    expect(finishTokens).toBeDefined()
    deferDynamicConnect = true
    resolvePluginInstall!(true)
    for (let i = 0; !resolveDynamicConnect && i < 100; i++) await Bun.sleep(5)
    expect(resolveDynamicConnect).toBeDefined()
    const newer = { ...connectedClient(), config: { type: 'sse' as const, url: 'https://example.com/new-mcp' } }
    resolveDynamicConnect!(newer)
    await Bun.sleep(20)
    finishTokens()
    const response = nextControlResponse(output)
    const completed = await Promise.race([response, Bun.sleep(250).then(() => undefined)])
    expect(completed).toMatchObject({ response: { subtype: 'error', error: 'MCP clear auth was superseded' } })
    expect(resolveReconnect).toBeUndefined()
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(newer)
  } finally {
    finishTokens?.()
    resolvePluginInstall?.(false)
    resolveDynamicConnect?.(connectedClient())
    resolveReconnect?.(reconnectResult())
    input.done()
  }
}, 15000)

test.each([true, false])('superseded clear-auth reconnect handles shared=%s with a pending plugin refresh', async sharedTransport => {
  deferPluginInstall = true
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input, connectedClient())
  try {
    for (let i = 0; !resolvePluginInstall && i < 100; i++) await Bun.sleep(5)
    expect(resolvePluginInstall).toBeDefined()
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: 'clear-before-refresh', request: { subtype: 'mcp_clear_auth', serverName: 'test-server' } })}\n`)
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    const oldReconnect = resolveReconnect!
    deferDynamicConnect = true
    resolvePluginInstall!(true)
    for (let i = 0; !resolveDynamicConnect && i < 100; i++) await Bun.sleep(5)
    expect(resolveDynamicConnect).toBeDefined()
    const shared = { ...connectedClient(), config: { type: 'sse' as const, url: 'https://example.com/new-mcp' } }
    const staleCleanup = mock(async () => {})
    const stale = sharedTransport ? shared : { ...connectedClient(), cleanup: staleCleanup }
    oldReconnect(reconnectResult(stale, true))
    expect(await nextControlResponse(output)).toMatchObject({ response: { subtype: 'error', error: 'MCP clear auth was superseded' } })
    expect(cleanup).not.toHaveBeenCalled()
    resolveDynamicConnect!(shared)
    await Bun.sleep(30)
    expect(cleanup).not.toHaveBeenCalled()
    expect(staleCleanup).toHaveBeenCalledTimes(sharedTransport ? 0 : 1)
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(shared)
  } finally {
    resolvePluginInstall?.(false)
    resolveDynamicConnect?.(connectedClient())
    resolveReconnect?.(reconnectResult())
    input.done()
  }
}, 15000)


test('dynamic server tools disappear on disable and return after re-enable in the actual request pool', async () => {
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input)
  const iterator = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) { const { value, done } = await iterator.next(); if (done) throw new Error('Missing response'); if (value.type === 'control_response' && value.response.request_id === id) return value }
  }
  try {
    await send('add', { subtype: 'mcp_set_servers', servers: { 'test-server': { type: 'sse', url: 'https://example.com/mcp' } } })
    await send('before', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(true)
    await send('disable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
    await send('disabled-context', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(false)
    expect(getState().mcp.tools.some(t => t.name === fixtureTool.name)).toBe(false)
    const enabled = send('enable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true })
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    resolveReconnect!(reconnectResult(connectedClient(), true))
    await enabled
    await send('enabled-context', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(true)
    expect(getState().mcp.clients.find(c => c.name === 'test-server')?.type).toBe('connected')
    expect(getState().mcp.tools.some(t => t.name === fixtureTool.name)).toBe(true)
    expect(getState().mcp.resources['test-server']).toHaveLength(1)
    // A subsequent no-op reconciliation reprojects the dynamic state into
    // AppState; a stale disabled client must not overwrite the active one.
    await send('reconcile', { subtype: 'mcp_set_servers', servers: { 'test-server': { type: 'sse', url: 'https://example.com/mcp' } } })
    expect(getState().mcp.clients.find(c => c.name === 'test-server')?.type).toBe('connected')
    await send('after-reconcile', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(true)
    resolveReconnect = undefined
    const clear = send('clear-auth', { subtype: 'mcp_clear_auth', serverName: 'test-server' })
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    const refreshed = connectedClient()
    resolveReconnect!(reconnectResult(refreshed, true))
    await clear
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(refreshed)
    await send('reconcile-after-auth', { subtype: 'mcp_set_servers', servers: { 'test-server': { type: 'sse', url: 'https://example.com/mcp' } } })
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(refreshed)
    await send('context-after-auth', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(true)
  } finally { input.done() }
}, 15000)


test('a background OAuth reconnect cannot replace a later explicit enable', async () => {
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input)
  const iterator = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) { const { value, done } = await iterator.next(); if (done) throw new Error('Missing response'); if (value.type === 'control_response' && value.response.request_id === id) return value }
  }
  try {
    await send('auth', { subtype: 'mcp_authenticate', serverName: 'test-server' })
    expect(resolveOAuth).toBeDefined(); resolveOAuth!()
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    const oldReconnect = resolveReconnect!; resolveReconnect = undefined
    await send('disable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
    const enabled = send('enable', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true })
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    const newer = connectedClient(); resolveReconnect!(reconnectResult(newer, true)); await enabled
    const old = connectedClient(); oldReconnect(reconnectResult(old, true)); await Bun.sleep(20)
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(newer)
  } finally { input.done() }
}, 15000)

test('a background OAuth reconnect cannot replace a later clear-auth reconnect', async () => {
  const input = new Stream<string>()
  const { output, getState } = startHeadless(input)
  const iterator = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) {
      const { value, done } = await iterator.next()
      if (done) throw new Error('Missing response')
      if (value.type === 'control_response' && value.response.request_id === id) return value
    }
  }
  try {
    await send('auth-before-clear', { subtype: 'mcp_authenticate', serverName: 'test-server' })
    resolveOAuth!()
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    const oldReconnect = resolveReconnect!
    resolveReconnect = undefined
    const clear = send('clear-after-auth', { subtype: 'mcp_clear_auth', serverName: 'test-server' })
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined()
    const shared = connectedClient()
    oldReconnect(reconnectResult(shared, true))
    await Bun.sleep(10)
    expect(cleanup).not.toHaveBeenCalled()
    resolveReconnect!(reconnectResult(shared, true))
    await clear
    await Bun.sleep(20)
    expect(cleanup).not.toHaveBeenCalled()
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(shared)
  } finally { input.done() }
}, 15000)


test('superseded OAuth must not close a shared client while enable is pending', async () => {
  const input = new Stream<string>(); const { output, getState } = startHeadless(input)
  const iterator = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) { const { value, done } = await iterator.next(); if (done) throw new Error('Missing response'); if (value.type === 'control_response' && value.response.request_id === id) return value }
  }
  try {
    await send('auth-shared', { subtype: 'mcp_authenticate', serverName: 'test-server' }); resolveOAuth!()
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    const oldReconnect = resolveReconnect!; resolveReconnect = undefined
    await send('disable-shared', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: false })
    const enabled = send('enable-shared', { subtype: 'mcp_toggle', serverName: 'test-server', enabled: true })
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    const shared = connectedClient(); oldReconnect(reconnectResult(shared, true)); await Bun.sleep(10)
    expect(cleanup).not.toHaveBeenCalled()
    resolveReconnect!(reconnectResult(shared, true)); await enabled
    await Bun.sleep(20)
    expect(cleanup).not.toHaveBeenCalled()
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(shared)
  } finally { input.done() }
}, 15000)


test('background OAuth cannot override a dynamic configuration being added', async () => {
  const input = new Stream<string>(); const { output, getState } = startHeadless(input)
  const iterator = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) { const { value, done } = await iterator.next(); if (done) throw new Error('Missing response'); if (value.type === 'control_response' && value.response.request_id === id) return value }
  }
  try {
    await send('auth-dynamic', { subtype: 'mcp_authenticate', serverName: 'test-server' }); resolveOAuth!()
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined(); const oldReconnect = resolveReconnect!
    deferDynamicConnect = true
    const add = send('dynamic-add', { subtype: 'mcp_set_servers', servers: { 'test-server': { type: 'sse', url: 'https://example.com/mcp' } } })
    for (let i = 0; !resolveDynamicConnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveDynamicConnect).toBeDefined()
    const shared = connectedClient(); oldReconnect(reconnectResult(shared, true)); await Bun.sleep(10)
    expect(cleanup).not.toHaveBeenCalled()
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).not.toBe(shared)
    resolveDynamicConnect!(shared); await add
    await Bun.sleep(20)
    expect(cleanup).not.toHaveBeenCalled()
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(shared)
    await send('dynamic-context', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(true)
  } finally { input.done() }
}, 15000)

test('different stale OAuth client closes after dynamic connection publishes', async () => {
  const input = new Stream<string>(); const { output, getState } = startHeadless(input)
  const iterator = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) { const { value, done } = await iterator.next(); if (done) throw new Error('Missing response'); if (value.type === 'control_response' && value.response.request_id === id) return value }
  }
  try {
    await send('auth-dynamic', { subtype: 'mcp_authenticate', serverName: 'test-server' }); resolveOAuth!()
    for (let i = 0; !resolveReconnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveReconnect).toBeDefined(); const oldReconnect = resolveReconnect!
    deferDynamicConnect = true
    const add = send('dynamic-add', { subtype: 'mcp_set_servers', servers: { 'test-server': { type: 'sse', url: 'https://example.com/mcp' } } })
    for (let i = 0; !resolveDynamicConnect && i < 50; i++) await Bun.sleep(5)
    expect(resolveDynamicConnect).toBeDefined()
    const staleCleanup = mock(async () => {}); const stale = { ...connectedClient(), cleanup: staleCleanup }; const shared = connectedClient(); oldReconnect(reconnectResult(stale, true)); await Bun.sleep(10)
    expect(staleCleanup).not.toHaveBeenCalled()
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).not.toBe(shared)
    resolveDynamicConnect!(shared); await add
    await Bun.sleep(20)
    expect(staleCleanup).toHaveBeenCalledTimes(1)
    expect(getState().mcp.clients.find(c => c.name === 'test-server')).toBe(shared)
    await send('dynamic-context', { subtype: 'get_context_usage', estimateOnly: true })
    expect(assembledTools.some(t => t.name === fixtureTool.name)).toBe(true)
  } finally { input.done() }
}, 15000)
