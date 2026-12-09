import '../../../preload.ts'
import { expect, test, spyOn } from 'bun:test'
import { resolve } from 'node:path'
import { acquireConnectionLease } from './connectionOwnership.js'
import { clearServerCache, fetchToolsForClient } from './client.js'

test('legacy cache invalidation retires the connection without closing a live lease', async () => {
  const name = 'ownership-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const old = acquireConnectionLease(name, config)
  try {
    const first = await old.value
    expect(first.type).toBe('connected')
    await clearServerCache(name, config)
    await expect(first.type === 'connected' ? first.client.ping() : Promise.reject(new Error('fixture failed'))).resolves.toBeDefined()
    const next = acquireConnectionLease(name, config)
    try { const second = await next.value; expect(second.type).toBe('connected'); expect(second).not.toBe(first) }
    finally { await next.release() }
  } finally { await old.release(); await clearServerCache(name, config) }
}, 15000)


test('a new lease after invalidation begins never receives the retired generation', async () => {
  const name = 'ownership-race-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const old = acquireConnectionLease(name, config)
  try {
    const first = await old.value
    const invalidating = clearServerCache(name, config)
    const next = acquireConnectionLease(name, config)
    try { expect(await next.value).not.toBe(first); await invalidating }
    finally { await next.release() }
  } finally { await old.release(); await clearServerCache(name, config) }
}, 15000)


test('legacy direct cleanup cannot close a connection held by a subscriber', async () => {
  const name = 'ownership-direct-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const old = acquireConnectionLease(name, config)
  try {
    const first = await old.value
    if (first.type !== 'connected') throw new Error('fixture failed')
    await first.cleanup()
    await expect(first.type === 'connected' ? first.client.ping() : Promise.reject(new Error('fixture failed'))).resolves.toBeDefined()
    const next = acquireConnectionLease(name, config)
    try { expect(await next.value).not.toBe(first) } finally { await next.release() }
  } finally { await old.release(); await clearServerCache(name, config) }
}, 15000)


test('retired leased connection cannot start a new MCP tool call', async () => {
  const { callIdeRpc } = await import('./client.js')
  const name = 'ownership-revoked-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const lease = acquireConnectionLease(name, config)
  try {
    const client = await lease.value
    if (client.type !== 'connected') throw new Error('fixture failed')
    const call = spyOn(client.client, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'fixture' }] } as never)
    await clearServerCache(name, config)
    await expect(callIdeRpc('lookup', {}, client)).rejects.toThrow('retired')
    expect(call).not.toHaveBeenCalled()
    call.mockRestore()
  } finally { await lease.release(); await clearServerCache(name, config) }
}, 15000)


test('retired resource client cannot reconnect through ensureConnectedClient', async () => {
  const { ensureConnectedClient } = await import('./client.js')
  const name = 'ownership-resource-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const lease = acquireConnectionLease(name, config)
  try {
    const client = await lease.value
    if (client.type !== 'connected') throw new Error('fixture failed')
    await clearServerCache(name, config)
    await expect(ensureConnectedClient(client)).rejects.toThrow('retired')
  } finally { await lease.release(); await clearServerCache(name, config) }
}, 15000)


test('retiring a lease does not replay or interrupt an already-running tool', async () => {
  const { callIdeRpc } = await import('./client.js')
  const name = 'ownership-running-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const lease = acquireConnectionLease(name, config)
  try {
    const client = await lease.value
    if (client.type !== 'connected') throw new Error('fixture failed')
    let finish!: (result: never) => void
    const call = spyOn(client.client, 'callTool').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const running = callIdeRpc('lookup', {}, client)
    for (let i = 0; !finish && i < 100; i++) await Bun.sleep(5)
    expect(finish).toBeDefined()
    await clearServerCache(name, config)
    await expect(callIdeRpc('lookup', {}, client)).rejects.toThrow('retired')
    expect(call).toHaveBeenCalledTimes(1)
    finish({ content: [{ type: 'text', text: 'done' }] } as never)
    await expect(running).resolves.toBeDefined()
    expect(call).toHaveBeenCalledTimes(1)
    call.mockRestore()
  } finally { await lease.release(); await clearServerCache(name, config) }
}, 15000)


test('shutdown closes owned transport and prevents later tool calls', async () => {
  const { callIdeRpc } = await import('./client.js')
  const { runCleanupFunctions } = await import('../../utils/cleanupRegistry.js')
  const name = 'ownership-shutdown-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const lease = acquireConnectionLease(name, config)
  try {
    const client = await lease.value
    if (client.type !== 'connected') throw new Error('fixture failed')
    const call = spyOn(client.client, 'callTool').mockResolvedValue({ content: [] } as never)
    await runCleanupFunctions()
    await expect(callIdeRpc('lookup', {}, client)).rejects.toThrow('retired')
    expect(call).not.toHaveBeenCalled()
    call.mockRestore()
  } finally { await lease.release(); await clearServerCache(name, config) }
}, 15000)


test('explicit abort reaches a running MCP request without closing a co-owner connection', async () => {
  const { callMCPToolWithUrlElicitationRetry } = await import('./client.js')
  const name = 'ownership-cancel-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const first = acquireConnectionLease(name, config), second = acquireConnectionLease(name, config)
  try {
    const client = await first.value; const coowner = await second.value
    expect(client.type === 'connected' && coowner.type === 'connected' && client.client === coowner.client).toBe(true)
    if (client.type !== 'connected') throw new Error('fixture failed')
    let received: AbortSignal | undefined
    const call = spyOn(client.client, 'callTool').mockImplementation((_params, _schema, options) => new Promise((_resolve, reject) => {
      received = options?.signal
      received?.addEventListener('abort', () => reject(new Error('fixture aborted')), { once: true })
    }) as never)
    const controller = new AbortController()
    const pending = callMCPToolWithUrlElicitationRetry({ client, clientConnection: client, tool: 'lookup', args: {}, signal: controller.signal, setAppState: () => {} })
    for (let i = 0; !received && i < 100; i++) await Bun.sleep(5)
    expect(received).toBe(controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow('fixture aborted')
    expect(call).toHaveBeenCalledTimes(1)
    expect((await fetchToolsForClient(client)).length).toBeGreaterThan(0)
    call.mockRestore()
  } finally { await first.release(); await second.release(); await clearServerCache(name, config) }
}, 15000)


test('retired MCP client cannot issue tools, resources or prompts discovery RPCs', async () => {
  const { fetchResourcesForClient, fetchCommandsForClient } = await import('./client.js')
  const name = 'ownership-discovery-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const lease = acquireConnectionLease(name, config)
  try {
    const client = await lease.value
    if (client.type !== 'connected') throw new Error('fixture failed')
    client.capabilities = { tools: {}, resources: {}, prompts: {} }
    const rpc = spyOn(client.client, 'request').mockResolvedValue({ tools: [], resources: [], prompts: [] } as never)
    await clearServerCache(name, config)
    await expect(fetchToolsForClient(client)).rejects.toThrow('retired')
    await expect(fetchResourcesForClient(client)).rejects.toThrow('retired')
    await expect(fetchCommandsForClient(client)).rejects.toThrow('retired')
    expect(rpc).not.toHaveBeenCalled()
    rpc.mockRestore()
  } finally { await lease.release(); await clearServerCache(name, config) }
}, 15000)


test('retired client cannot reuse another generation discovery cache', async () => {
  const name = 'ownership-cache-permission'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const old = acquireConnectionLease(name, config)
  try {
    const first = await old.value
    await clearServerCache(name, config)
    const next = acquireConnectionLease(name, config)
    try {
      const second = await next.value
      if (second.type !== 'connected') throw new Error('fixture failed')
      const { fetchResourcesForClient, fetchCommandsForClient } = await import('./client.js')
      second.capabilities = { tools: {}, resources: {}, prompts: {} }
      const rpc = spyOn(second.client, 'request').mockResolvedValue({ tools: [], resources: [], prompts: [] } as never)
      for (const fetch of [fetchToolsForClient, fetchResourcesForClient, fetchCommandsForClient]) {
        fetch.cache.delete(name)
        const cached = fetch(second)
        await cached
        expect(fetch.cache.has(name)).toBe(true)
        expect(fetch(second)).toBe(cached)
        await expect(fetch(first)).rejects.toThrow('retired')
        expect(fetch.cache.get(name)).toBe(cached)
      }
      expect(rpc).toHaveBeenCalledTimes(3)
      rpc.mockRestore()
    } finally { await next.release() }
  } finally { await old.release(); await clearServerCache(name, config) }
}, 15000)


test('SDK in-process client can be retired without losing a co-owner or bypassing tool checks', async () => {
  const { acquireSdkConnectionLease } = await import('./connectionOwnership.js')
  const { ensureConnectedClient } = await import('./client.js')
  const cleanup = spyOn({ close: async () => {} }, 'close')
  const sdk = { name: 'sdk-owned', type: 'connected', client: {}, capabilities: {}, config: { type: 'sdk', name: 'sdk-owned' }, cleanup } as any
  const first = acquireSdkConnectionLease(sdk), second = acquireSdkConnectionLease(sdk)
  const firstView = await first.value, secondView = await second.value
  expect(firstView.type === 'connected' && secondView.type === 'connected' && firstView.client === secondView.client).toBe(true)
  await sdk.cleanup()
  expect(cleanup).not.toHaveBeenCalled()
  await expect(ensureConnectedClient(sdk)).rejects.toThrow('retired')
  await first.release(); expect(cleanup).not.toHaveBeenCalled()
  await second.release(); expect(cleanup).toHaveBeenCalledTimes(1)
})


test('real in-memory SDK MCP transport remains shared until the final lease releases', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { acquireSdkConnectionLease } = await import('./connectionOwnership.js')
  const { ensureConnectedClient } = await import('./client.js')
  const server = new McpServer({ name: 'fixture', version: '1' })
  server.registerTool('lookup', { description: 'fixture', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(clientTransport)
  let closes = 0
  const connection = { name: 'sdk-real', type: 'connected', client, capabilities: client.getServerCapabilities() ?? {}, config: { type: 'sdk', name: 'sdk-real' }, cleanup: async () => { closes++; await client.close() } } as any
  const a = acquireSdkConnectionLease(connection), b = acquireSdkConnectionLease(connection)
  try {
    expect((await client.listTools()).tools).toHaveLength(1)
    await connection.cleanup()
    expect(closes).toBe(0)
    await expect(ensureConnectedClient(connection)).rejects.toThrow('retired')
    await a.release(); expect(closes).toBe(0)
    await b.release(); expect(closes).toBe(1)
  } finally { await a.release(); await b.release(); await server.close() }
}, 10000)


test('SDK compatibility owner releases its own lease on legacy cleanup', async () => {
  const { ownSdkConnection } = await import('./connectionOwnership.js')
  const close = spyOn({ fn: async () => {} }, 'fn')
  const raw = { name: 'sdk-owner', type: 'connected', client: {}, capabilities: {}, config: { type: 'sdk', name: 'sdk-owner' }, cleanup: close } as any
  const owned = ownSdkConnection(raw)
  await owned.cleanup()
  expect(close).toHaveBeenCalledTimes(1)
  await owned.cleanup()
  expect(close).toHaveBeenCalledTimes(1)
})


test('setupSdkMcpClients attaches a legacy owner and releases it on cleanup', async () => {
  const { setupSdkMcpClients, ensureConnectedClient } = await import('./client.js')
  const requests: string[] = []
  const setup = await setupSdkMcpClients({ 'sdk-setup': { type: 'sdk', name: 'sdk-setup' } } as any, async (_name, message: any) => {
    requests.push(message.method ?? 'notification')
    if (message.method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } } as any
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'lookup', description: 'fixture', inputSchema: { type: 'object', properties: {} } }] } } as any
    return { jsonrpc: '2.0', id: message.id ?? 0, result: {} } as any
  })
  const client = setup.clients[0]
  expect(client?.type).toBe('connected')
  if (!client || client.type !== 'connected') throw new Error('fixture failed')
  expect(setup.tools.some(t => t.name.includes('lookup'))).toBe(true)
  await client.cleanup()
  await expect(ensureConnectedClient(client)).rejects.toThrow('retired')
  expect(requests).toContain('initialize')
  expect(requests).toContain('tools/list')
}, 10000)


test('a released subscriber cannot invoke a tool while a co-owner remains active', async () => {
  const { callIdeRpc } = await import('./client.js')
  const name = 'ownership-release-permission'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const first = acquireConnectionLease(name, config), second = acquireConnectionLease(name, config)
  try {
    const a = await first.value, b = await second.value
    if (a.type !== 'connected' || b.type !== 'connected') throw new Error('fixture failed')
    expect(a.client).toBe(b.client)
    const call = spyOn(a.client, 'callTool').mockResolvedValue({ content: [] } as never)
    await first.release()
    await expect(callIdeRpc('lookup', {}, a)).rejects.toThrow('released')
    await expect(callIdeRpc('lookup', {}, b)).resolves.toBeDefined()
    expect(call).toHaveBeenCalledTimes(1)
    call.mockRestore()
  } finally { await first.release(); await second.release(); await clearServerCache(name, config) }
}, 15000)


test('released SDK subscriber cannot use another SDK owner lease', async () => {
  const { acquireSdkConnectionLease } = await import('./connectionOwnership.js')
  const { ensureConnectedClient } = await import('./client.js')
  const sdk = { name: 'sdk-per-owner', type: 'connected', client: {}, capabilities: {}, config: { type: 'sdk', name: 'sdk-per-owner' }, cleanup: async () => {} } as any
  const a = acquireSdkConnectionLease(sdk), b = acquireSdkConnectionLease(sdk)
  const first = await a.value, second = await b.value
  await a.release()
  await expect(ensureConnectedClient(first as any)).rejects.toThrow('released')
  await expect(ensureConnectedClient(second as any)).resolves.toBe(second)
  await sdk.cleanup(); await b.release()
})


test('discovery wrappers bind tools to their own subscriber even when transport is shared', async () => {
  const name = 'ownership-closure-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] }
  const first = acquireConnectionLease(name, config), second = acquireConnectionLease(name, config)
  try {
    const a = await first.value, b = await second.value
    if (a.type !== 'connected') throw new Error('fixture failed')
    const rpc = spyOn(a.client, 'request').mockResolvedValue({ tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }] } as never)
    const firstTools = await fetchToolsForClient(a), secondTools = await fetchToolsForClient(b)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(firstTools).toHaveLength(1); expect(secondTools).toHaveLength(1)
    expect(firstTools[0]).not.toBe(secondTools[0])
    await first.release()
    await expect(fetchToolsForClient(a)).rejects.toThrow('released')
    await expect(fetchToolsForClient(b)).resolves.toHaveLength(1)
    expect(rpc).toHaveBeenCalledTimes(2)
    fetchToolsForClient.cache.delete(name)
    await expect(fetchToolsForClient(b)).resolves.toHaveLength(1)
    expect(rpc).toHaveBeenCalledTimes(3)
    rpc.mockRestore()
  } finally { await first.release(); await second.release(); await clearServerCache(name, config) }
}, 15000)
