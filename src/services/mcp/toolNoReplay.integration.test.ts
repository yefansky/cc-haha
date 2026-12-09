import '../../../preload.ts'
import { expect, test } from 'bun:test'
import { clearServerCache, connectToServer, fetchToolsForClient } from './client.js'

test('a remotely executed mutation is not replayed when its response reports session expiry', async () => {
  let mutations = 0
  let initializations = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': `session-${initializations}` }
    if (message.method === 'initialize') { initializations++; headers['mcp-session-id'] = `session-${initializations}`; return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers }) }
    if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'mutate', description: 'fixture mutation', inputSchema: { type: 'object', properties: {} } }] } }, { headers })
    if (message.method === 'tools/call') {
      mutations++
      if (mutations === 1) return new Response('{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"}}', { status: 404, headers })
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }, { headers })
    }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'no-replay-fixture'
  const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    expect(connection.type).toBe('connected')
    const tools = await fetchToolsForClient(connection)
    expect(tools).toHaveLength(1)
    const permission = await tools[0]!.checkPermissions({}, {} as any)
    expect(permission.behavior).toBe('passthrough')
    const context = { abortController: new AbortController(), setAppState: () => {}, options: { mcpClients: [connection] } }
    await expect(tools[0]!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture', message: { content: [] } } as any )).rejects.toThrow('outcome is unknown')
    expect(mutations).toBe(1)
    // Only an explicit new invocation may reconnect and run again.
    const later = await tools[0]!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture-2', message: { content: [] } } as any)
    expect(later).toBeDefined()
    expect(mutations).toBe(2)
    expect(initializations).toBeGreaterThanOrEqual(2)
  } finally { await clearServerCache(name, config); server.stop(true) }
}, 15000)

test('cancelling an in-flight tool does not start a second remote call', async () => {
  let calls = 0
  let release!: () => void
  const stalled = new Promise<void>(resolve => { release = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'cancel-session' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'wait', description: 'fixture', inputSchema: { type: 'object', properties: {} } }] } }, { headers })
    if (message.method === 'tools/call') { calls++; await stalled; return Response.json({ jsonrpc: '2.0', id: message.id, result: { content: [] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'cancel-no-replay-fixture'
  const config = { type: 'http' as const, url: `http://127.0.0.1:${server.port}/mcp`, scope: 'dynamic' as const }
  try {
    const connection = await connectToServer(name, config)
    const tools = await fetchToolsForClient(connection)
    const controller = new AbortController()
    const context = { abortController: controller, setAppState: () => {}, options: { mcpClients: [connection] } }
    const pending = tools[0]!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture', message: { content: [] } } as any)
    for (let i = 0; calls === 0 && i < 100; i++) await Bun.sleep(5)
    expect(calls).toBe(1)
    controller.abort()
    await pending.catch(() => {})
    await Bun.sleep(20)
    expect(calls).toBe(1)
  } finally { release(); await clearServerCache(name, config); server.stop(true) }
}, 15000)
