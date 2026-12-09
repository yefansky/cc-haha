import { afterAll, expect, mock, test } from 'bun:test'
import React from 'react'
import { render } from 'ink'
import { PassThrough } from 'node:stream'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ConnectedMCPServer } from './types.js'
const appModule = { ...await import('../../state/AppState.js') }
const clientModule = { ...await import('./client.js') }
const configModule = { ...await import('./config.js') }
let disabled = false
const clearCache = mock(async () => {})
let deliver: ((result: any) => void) | undefined
let state = getDefaultAppState()
const store = { getState: () => state, setState: (fn: any) => { state = fn(state) }, subscribe: () => () => {} }
mock.module('../../state/AppState.js', () => ({ ...appModule, useAppStateStore: () => store, useSetAppState: () => store.setState, useAppState: (fn: any) => fn(state) }))
mock.module('./client.js', () => ({ ...clientModule, clearServerCache: clearCache, getMcpToolsCommandsAndResources: async (callback: any) => { deliver = callback } }))
mock.module('./config.js', () => ({ ...configModule, getClaudeCodeMcpConfigs: async () => ({ servers: { test: { type: 'stdio', command: 'fixture' } }, errors: [] }), fetchClaudeAIMcpConfigsIfEligible: async () => ({}), doesEnterpriseMcpConfigExist: () => false, isMcpServerDisabled: () => disabled }))
const { useManageMCPConnections } = await import('./useManageMCPConnections.js')
function Harness() { useManageMCPConnections(undefined); return null }
afterAll(() => { mock.module('../../state/AppState.js', () => appModule); mock.module('./client.js', () => clientModule); mock.module('./config.js', () => configModule) })
test('a connection queued before disable cannot revive tools at batch flush', async () => {
  const app = render(<Harness />, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitOnCtrlC: false, patchConsole: false })
  const cleanup = mock(async () => {})
  try {
    for (let i = 0; !deliver && i < 50; i++) await Bun.sleep(5)
    expect(deliver).toBeDefined()
    const client = { name: 'test', type: 'connected', client: {}, capabilities: {}, config: { type: 'stdio', command: 'fixture' }, cleanup } as unknown as ConnectedMCPServer
    deliver!({ name: 'test', client, tools: [{ name: 'mcp__test__danger' }], commands: [], resources: [] })
    disabled = true
    await Bun.sleep(30)
    expect(state.mcp.clients.find(c => c.name === 'test')?.type).not.toBe('connected')
    expect(state.mcp.tools.some(t => t.name === 'mcp__test__danger')).toBe(false)
    expect(cleanup).toHaveBeenCalledTimes(1)
  } finally { app.unmount() }
}, 10000)


test('a delayed old close cannot clear or reconnect the replacement or change permissions', async () => {
  disabled = false
  state = getDefaultAppState()
  deliver = undefined
  clearCache.mockClear()
  const app = render(<Harness />, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitOnCtrlC: false, patchConsole: false })
  try {
    for (let i = 0; !deliver && i < 50; i++) await Bun.sleep(5)
    expect(deliver).toBeDefined()
    const makeClient = () => ({ name: 'test', type: 'connected', client: {}, capabilities: {}, config: { type: 'stdio', command: 'fixture' }, cleanup: async () => {} }) as unknown as ConnectedMCPServer
    const old = makeClient(), newer = makeClient()
    deliver!({ name: 'test', client: old, tools: [], commands: [], resources: [] })
    await Bun.sleep(30)
    const onOldClose = old.client.onclose!
    deliver!({ name: 'test', client: newer, tools: [], commands: [], resources: [] })
    await Bun.sleep(30)
    const permission = state.toolPermissionContext
    onOldClose()
    await Bun.sleep(30)
    expect(clearCache).not.toHaveBeenCalled()
    expect((state.mcp.clients.find(c => c.name === 'test') as ConnectedMCPServer).client).toBe(newer.client)
    expect(state.toolPermissionContext).toEqual(permission)
  } finally { app.unmount() }
}, 10000)
