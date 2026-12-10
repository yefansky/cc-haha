import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import React from 'react'
import { Box, Text, render } from 'ink'
import { PassThrough } from 'node:stream'

const appModule = { ...await import('../../state/AppState.js') }
const inkModule = { ...await import('../../ink.js') }
const authModule = { ...await import('../../services/mcp/auth.js') }
const clientModule = { ...await import('../../services/mcp/client.js') }
const managerModule = { ...await import('../../services/mcp/MCPConnectionManager.js') }
const selectModule = { ...await import('../CustomSelect/index.js') }
const keybindingModule = { ...await import('../../keybindings/useKeybinding.js') }
const exitModule = { ...await import('../../hooks/useExitOnCtrlCDWithKeybindings.js') }
const terminalModule = { ...await import('../../hooks/useTerminalSize.js') }
let choose: ((value: string) => Promise<void>) | undefined
const revoke = mock(async (): Promise<'cleared' | 'changed' | 'failed'> => 'changed')
const clearCache = mock(async () => {})
const authenticate = mock(async () => {})
const reconnect = mock(async () => ({ client: { type: 'connected' } }))
const complete = mock(() => {})
const appState = { mcp: { clients: [], tools: [], commands: [], resources: {} } }
const setAppState = mock(() => {})

mock.module('../../ink.js', () => ({ ...inkModule, Box, Text, useTheme: () => ['dark'], useInput: () => {}, color: () => (s: string) => s }))
mock.module('../../state/AppState.js', () => ({ ...appModule, useAppState: (select: any) => select(appState), useSetAppState: () => setAppState }))
mock.module('../../services/mcp/auth.js', () => ({ ...authModule, revokeServerTokens: revoke, performMCPOAuthFlow: authenticate }))
mock.module('../../services/mcp/client.js', () => ({ ...clientModule, clearServerCache: clearCache }))
mock.module('../../services/mcp/MCPConnectionManager.js', () => ({ ...managerModule, useMcpReconnect: () => reconnect, useMcpToggleEnabled: () => mock(async () => {}) }))
mock.module('../CustomSelect/index.js', () => ({ ...selectModule, Select: ({ onChange }: any) => { choose = onChange; return null } }))
mock.module('../../keybindings/useKeybinding.js', () => ({ ...keybindingModule, useKeybinding: () => {} }))
mock.module('../../hooks/useExitOnCtrlCDWithKeybindings.js', () => ({ ...exitModule, useExitOnCtrlCDWithKeybindings: () => ({ pending: false }) }))
mock.module('../../hooks/useTerminalSize.js', () => ({ ...terminalModule, useTerminalSize: () => ({ columns: 100, rows: 30 }) }))

const { MCPRemoteServerMenu } = await import('./MCPRemoteServerMenu.js')
const server = { name: 'fixture', transport: 'http', scope: 'user', isAuthenticated: true, config: { type: 'http', url: 'https://fixture.invalid/' }, client: { type: 'failed' } } as any

beforeEach(() => { choose = undefined; revoke.mockReset(); revoke.mockImplementation(async () => 'changed'); clearCache.mockClear(); authenticate.mockClear(); reconnect.mockClear(); complete.mockClear(); setAppState.mockClear() })
afterAll(() => {
  mock.module('../../ink.js', () => inkModule)
  mock.module('../../state/AppState.js', () => appModule)
  mock.module('../../services/mcp/auth.js', () => authModule)
  mock.module('../../services/mcp/client.js', () => clientModule)
  mock.module('../../services/mcp/MCPConnectionManager.js', () => managerModule)
  mock.module('../CustomSelect/index.js', () => selectModule)
  mock.module('../../keybindings/useKeybinding.js', () => keybindingModule)
  mock.module('../../hooks/useExitOnCtrlCDWithKeybindings.js', () => exitModule)
  mock.module('../../hooks/useTerminalSize.js', () => terminalModule)
})

test.each(['clear-auth', 'reauth'])('menu reports changed credentials and stops %s', async action => {
  const stdout = new PassThrough()
  let frame = ''
  stdout.on('data', chunk => { frame += chunk.toString() })
  const app = render(<MCPRemoteServerMenu server={server} serverToolsCount={0} onViewTools={() => {}} onCancel={() => {}} onComplete={complete} />, { stdout, stderr: new PassThrough(), stdin: new PassThrough(), exitOnCtrlC: false, patchConsole: false })
  try {
    for (let i = 0; !choose && i < 50; i++) await Bun.sleep(5)
    expect(choose).toBeDefined()
    await choose!(action)
    for (let i = 0; !frame.includes('credentials changed') && i < 50; i++) await Bun.sleep(10)
    expect(frame).toContain('credentials changed')
    expect(clearCache).not.toHaveBeenCalled()
    expect(authenticate).not.toHaveBeenCalled()
    expect(setAppState).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  } finally { app.unmount() }
}, 15000)

test.each(['clear-auth', 'reauth'])('menu reports storage failure and stops %s', async action => {
  revoke.mockImplementation(async () => 'failed')
  const stdout = new PassThrough()
  let frame = ''
  stdout.on('data', chunk => { frame += chunk.toString() })
  const app = render(<MCPRemoteServerMenu server={server} serverToolsCount={0} onViewTools={() => {}} onCancel={() => {}} onComplete={complete} />, { stdout, stderr: new PassThrough(), stdin: new PassThrough(), exitOnCtrlC: false, patchConsole: false })
  try {
    for (let i = 0; !choose && i < 50; i++) await Bun.sleep(5)
    expect(choose).toBeDefined()
    await choose!(action)
    for (let i = 0; !frame.includes('Failed to clear MCP credentials') && i < 50; i++) await Bun.sleep(10)
    expect(frame).toContain('Failed to clear MCP credentials')
    expect(clearCache).not.toHaveBeenCalled()
    expect(authenticate).not.toHaveBeenCalled()
    expect(setAppState).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  } finally { app.unmount() }
}, 15000)

test.each(['clear-auth', 'reauth'])('menu continues %s when credentials are unchanged', async action => {
  revoke.mockImplementation(async () => 'cleared')
  const app = render(<MCPRemoteServerMenu server={server} serverToolsCount={0} onViewTools={() => {}} onCancel={() => {}} onComplete={complete} />, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitOnCtrlC: false, patchConsole: false })
  try {
    for (let i = 0; !choose && i < 50; i++) await Bun.sleep(5)
    expect(choose).toBeDefined()
    await choose!(action)
    if (action === 'clear-auth') {
      expect(clearCache).toHaveBeenCalledTimes(1)
      expect(setAppState).toHaveBeenCalledTimes(1)
      expect(complete).toHaveBeenCalledWith('Authentication cleared for fixture.')
      expect(authenticate).not.toHaveBeenCalled()
    } else {
      expect(authenticate).toHaveBeenCalledTimes(1)
      expect(reconnect).toHaveBeenCalledTimes(1)
      expect(complete).toHaveBeenCalledWith('Authentication successful. Reconnected to fixture.')
      expect(clearCache).not.toHaveBeenCalled()
    }
  } finally { app.unmount() }
}, 15000)
