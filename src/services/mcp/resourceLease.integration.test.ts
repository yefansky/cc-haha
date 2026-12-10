import '../../../preload.ts'
import { expect, test } from 'bun:test'
import { clearServerCache, connectToServer, revokeServerCache } from './client.js'
import { ReadMcpResourceTool } from '../../tools/ReadMcpResourceTool/ReadMcpResourceTool.js'
import { ownSdkConnection } from './connectionOwnership.js'

test('active MCP resource read survives cache invalidation without repeating the request', async () => {
  let calls = 0; let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'resource-session' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'resources/read') { calls++; await gate; return Response.json({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: 'test://item', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'leased-resource'; const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    const pending = ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)
    for (let i = 0; calls === 0 && i < 100; i++) await Bun.sleep(5)
    expect(calls).toBe(1)
    await clearServerCache(name, config)
    finish()
    await expect(pending).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    expect(calls).toBe(1)
  } finally { finish(); await clearServerCache(name, config); server.stop(true) }
}, 15000)

test('SDK resource lease finishes an active read and rejects new reads after retirement', async () => {
  let calls = 0; let closes = 0; let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const connection: any = {
    type: 'connected', name: 'sdk-resource', config: { type: 'sdk', name: 'sdk-resource', scope: 'dynamic' },
    capabilities: { resources: {} },
    client: { async request() { calls++; await gate; return { contents: [{ uri: 'test://item', text: 'ok' }] } } },
    async cleanup() { closes++ },
  }
  const owned = ownSdkConnection(connection)
  const context: any = { options: { mcpClients: [owned] } }
  const pending = ReadMcpResourceTool.call({ server: connection.name, uri: 'test://item' }, context, (() => {}) as any, {} as any)
  try {
    for (let i = 0; calls === 0 && i < 100; i++) await Bun.sleep(5)
    expect(calls).toBe(1)
    await revokeServerCache(connection.name, connection.config, owned)
    expect(closes).toBe(0)
    await expect(ReadMcpResourceTool.call({ server: connection.name, uri: 'test://item' }, context, (() => {}) as any, {} as any)).rejects.toThrow('retired')
    finish()
    await expect(pending).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    expect(calls).toBe(1)
    expect(closes).toBe(1)
  } finally { finish(); await pending.catch(() => {}) }
}, 15000)

test('SDK retirement during resource setup never starts a read on the closed client', async () => {
  let calls = 0; let closes = 0
  const connection: any = {
    type: 'connected', name: 'sdk-setup', config: { type: 'sdk', name: 'sdk-setup', scope: 'dynamic' },
    capabilities: { resources: {} },
    client: { async request() { calls++; return { contents: [{ uri: 'test://item', text: 'ok' }] } } },
    async cleanup() { closes++ },
  }
  const pending = ReadMcpResourceTool.call({ server: connection.name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)
  await connection.cleanup()
  await expect(pending).rejects.toThrow()
  expect(calls).toBe(0)
  expect(closes).toBe(1)
}, 15000)

test('explicit SDK disable prevents subsequent resource calls', async () => {
  let calls = 0
  const connection: any = {
    type: 'connected', name: 'sdk-disabled', config: { type: 'sdk', name: 'sdk-disabled', scope: 'dynamic' },
    capabilities: { resources: {} },
    client: { async request() { calls++; return { contents: [{ uri: 'test://item', text: 'ok' }] } } },
    async cleanup() {},
  }
  const owned = ownSdkConnection(connection)
  await revokeServerCache(connection.name, connection.config, owned)
  await expect(ReadMcpResourceTool.call({ server: connection.name, uri: 'test://item' }, { options: { mcpClients: [owned] } } as any, (() => {}) as any, {} as any)).rejects.toThrow()
  expect(calls).toBe(0)
}, 15000)

test('HTTP cache invalidation during resource setup never starts a read', async () => {
  let calls = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'setup-session' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'resources/read') { calls++; return Response.json({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: 'test://item', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'http-setup'; const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    const pending = ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)
    await revokeServerCache(name, config)
    await expect(pending).rejects.toThrow()
    expect(calls).toBe(0)
  } finally { await clearServerCache(name, config); server.stop(true) }
}, 15000)

test('a normally closed HTTP transport can reconnect for a later resource read', async () => {
  let calls = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'reconnect-session' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'resources/read') { calls++; return Response.json({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: 'test://item', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'http-reconnect'; const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    if (connection.type !== 'connected') throw new Error('fixture did not connect')
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)).resolves.toBeDefined()
    await connection.client.close()
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    expect(calls).toBe(2)
    await revokeServerCache(name, config)
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)).rejects.toThrow('retired')
    expect(calls).toBe(2)
    const reenabled = await connectToServer(name, config)
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [reenabled] } } as any, (() => {}) as any, {} as any)).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    expect(calls).toBe(3)
  } finally { await clearServerCache(name, config); server.stop(true) }
}, 15000)

test('revoking a pending HTTP connection cannot invalidate a later re-enabled connection', async () => {
  let initializations = 0; let reads = 0; let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': `generation-${initializations}` }
    if (message.method === 'initialize') {
      const number = ++initializations
      if (number === 1) await gate
      headers['mcp-session-id'] = `generation-${number}`
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    }
    if (message.method === 'resources/read') { reads++; return Response.json({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: 'test://item', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'pending-reenable'; const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const oldPromise = connectToServer(name, config)
    for (let i = 0; initializations === 0 && i < 100; i++) await Bun.sleep(5)
    expect(initializations).toBe(1)
    // The pending connection must keep its revocation epoch alive before a
    // client has been published, even when a collection happens here.
    Bun.gc(true)
    const revoke = revokeServerCache(name, config)
    const newPromise = connectToServer(name, config)
    const fresh = await newPromise
    expect(fresh.type).toBe('connected')
    release()
    const old = await oldPromise
    await revoke
    expect(old.type).toBe('connected')
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [old] } } as any, (() => {}) as any, {} as any)).rejects.toThrow('retired')
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [fresh] } } as any, (() => {}) as any, {} as any)).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    expect(reads).toBe(1)
  } finally { release(); await clearServerCache(name, config); server.stop(true) }
}, 15000)

test('revoking one configuration leaves a same-name connection in another scope usable', async () => {
  const makeServer = () => Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'scope-session' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'resources/read') return Response.json({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: 'test://item', text: 'ok' }] } }, { headers })
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const a = makeServer(); const b = makeServer(); const name = 'same-name-scopes'
  const firstConfig = { type: 'http' as const, url: `http://127.0.0.1:${a.port}/mcp`, scope: 'local' as const }
  const secondConfig = { type: 'http' as const, url: `http://127.0.0.1:${b.port}/mcp`, scope: 'project' as const }
  try {
    const first = await connectToServer(name, firstConfig)
    const second = await connectToServer(name, secondConfig)
    await revokeServerCache(name, firstConfig)
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [first] } } as any, (() => {}) as any, {} as any)).rejects.toThrow('retired')
    await expect(ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [second] } } as any, (() => {}) as any, {} as any)).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
  } finally { await clearServerCache(name, firstConfig); await clearServerCache(name, secondConfig); a.stop(true); b.stop(true) }
}, 15000)
