import { afterAll, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { Stream } from '../utils/stream.js'
import { StructuredIO } from './structuredIO.js'
const configModule = { ...await import('../services/mcp/config.js') }
const contextModule = { ...await import('../commands/context/context-noninteractive.js') }
let disabled = false
let assembled: string[] = []
mock.module('../services/mcp/config.js', () => ({ ...configModule, getMcpConfigByName: () => undefined, isMcpServerDisabled: () => disabled, setMcpServerEnabled: (_: string, enabled: boolean) => { disabled = !enabled } }))
mock.module('../commands/context/context-noninteractive.js', () => ({ ...contextModule, collectContextData: async ({ options }: any) => { assembled = options.tools.map((t: any) => t.name); return {} } }))
const { __runHeadlessStreamingForTests } = await import('./print.js')
afterAll(() => { mock.module('../services/mcp/config.js', () => configModule); mock.module('../commands/context/context-noninteractive.js', () => contextModule) })
test('real local stdio MCP stays enabled and discoverable after disable, re-enable and reconcile', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-local-cycle-'))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string; VERSION: string } }
  const oldMacro = globals.MACRO
  globals.MACRO = { BUILD_TIME: '', VERSION: 'test' }
  const old = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  let state = getDefaultAppState()
  const input = new Stream<string>()
  const io = new StructuredIO(input)
  const output = __runHeadlessStreamingForTests(io, [], [], [], [], (() => undefined) as any, {}, () => state, (fn: any) => { state = fn(state) }, [], { outputFormat: 'stream-json' } as any)
  const it = output[Symbol.asyncIterator]()
  const send = async (id: string, request: object) => {
    input.enqueue(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`)
    for (;;) { const { value, done } = await it.next(); if (done) throw new Error('Missing response'); if (value.type === 'control_response' && value.response.request_id === id) { expect(value.response.subtype).toBe('success'); if (id === 'add') expect(value.response.response?.errors).toEqual({}); return } }
  }
  const servers = { fixture: { type: 'stdio', command: process.execPath, args: [resolve('src/cli/fixtures/mcp-stdio-fixture.mjs')] } }
  const hasTool = () => assembled.some(name => name === 'mcp__fixture__lookup')
  try {
    await send('add', { subtype: 'mcp_set_servers', servers })
    await send('context1', { subtype: 'get_context_usage', estimateOnly: true }); expect(hasTool()).toBe(true)
    const oldClient = state.mcp.clients.find(c => c.name === 'fixture')
    const oldTool = state.mcp.tools.find(t => t.name === 'mcp__fixture__lookup')
    expect(oldClient).toBeDefined(); expect(oldTool).toBeDefined()
    await send('disable', { subtype: 'mcp_toggle', serverName: 'fixture', enabled: false })
    await send('context2', { subtype: 'get_context_usage', estimateOnly: true }); expect(hasTool()).toBe(false)
    const context = { abortController: new AbortController(), setAppState: () => {}, options: { mcpClients: [oldClient] } }
    await expect(oldTool!.call({}, context as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture', message: { content: [] } } as any)).rejects.toThrow('retired')
    await send('enable', { subtype: 'mcp_toggle', serverName: 'fixture', enabled: true })
    await send('reconcile', { subtype: 'mcp_set_servers', servers })
    await send('context3', { subtype: 'get_context_usage', estimateOnly: true }); expect(hasTool()).toBe(true)
    expect(state.mcp.clients.find(c => c.name === 'fixture')?.type).toBe('connected')
    const reenabledClient = state.mcp.clients.find(c => c.name === 'fixture')
    const reenabledTool = state.mcp.tools.find(t => t.name === 'mcp__fixture__lookup')
    expect(reenabledClient).toBeDefined(); expect(reenabledTool).toBeDefined()
    await send('remove', { subtype: 'mcp_set_servers', servers: {} })
    const removedContext = { abortController: new AbortController(), setAppState: () => {}, options: { mcpClients: [reenabledClient] } }
    await expect(reenabledTool!.call({}, removedContext as any, (() => {}) as any, { type: 'assistant', uuid: 'fixture-removed', message: { content: [] } } as any)).rejects.toThrow('retired')
  } finally {
    await send('remove', { subtype: 'mcp_set_servers', servers: {} })
    input.done()
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
