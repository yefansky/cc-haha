import '../../../preload.ts'
import { expect, test } from 'bun:test'
import { clearServerCache, connectToServer, fetchToolsForClient, fetchResourcesForClient, fetchCommandsForClient, revokeServerCache } from './client.js'

test('active MCP tool call retains its connection through cache invalidation', async () => {
  let calls = 0; let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'lease-session' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'wait', description: 'fixture', inputSchema: { type: 'object', properties: {} } }] } }, { headers })
    if (message.method === 'tools/call') { calls++; await gate; return Response.json({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'leased-tool-call'; const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    const tools = await fetchToolsForClient(connection)
    expect((await tools[0]!.checkPermissions({}, {} as any)).behavior).toBe('passthrough')
    const context = { abortController: new AbortController(), setAppState: () => {}, options: { mcpClients: [connection] } }
    const pending = tools[0]!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture', message: { content: [] } } as any)
    for (let i = 0; calls === 0 && i < 100; i++) await Bun.sleep(5)
    expect(calls).toBe(1)
    await clearServerCache(name, config)
    finish()
    await expect(pending).resolves.toBeDefined()
    expect(calls).toBe(1)
    await expect(tools[0]!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture-later', message: { content: [] } } as any)).resolves.toBeDefined()
    expect(calls).toBe(2)
  } finally { finish(); await clearServerCache(name, config); server.stop(true) }
}, 15000)

test('explicit disable blocks a stale tool before reconnecting or making a call', async () => {
  let calls = 0; let initializations = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'disabled-tool-session' }
    if (message.method === 'initialize') { initializations++; return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers }) }
    if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'mutate', description: 'fixture', inputSchema: { type: 'object', properties: {} } }] } }, { headers })
    if (message.method === 'tools/call') { calls++; return Response.json({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'disabled-tool'; const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    const tools = await fetchToolsForClient(connection)
    await revokeServerCache(name, config)
    await expect(fetchToolsForClient(connection)).rejects.toThrow('retired')
    await expect(fetchResourcesForClient(connection)).rejects.toThrow('retired')
    await expect(fetchCommandsForClient(connection)).rejects.toThrow('retired')
    const context = { abortController: new AbortController(), setAppState: () => {}, options: { mcpClients: [connection] } }
    await expect(tools[0]!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture', message: { content: [] } } as any)).rejects.toThrow()
    expect(calls).toBe(0)
    expect(initializations).toBe(1)
  } finally { await clearServerCache(name, config); server.stop(true) }
}, 15000)
