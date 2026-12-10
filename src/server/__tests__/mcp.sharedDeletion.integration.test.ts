import '../../../preload.ts'
import { expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { getOriginalCwd, setCwdState, setOriginalCwd } from '../../bootstrap/state.js'
import { clearServerCache, connectToServer } from '../../services/mcp/client.js'
import { getMcpConfigsByScope } from '../../services/mcp/config.js'
import { ReadMcpResourceTool } from '../../tools/ReadMcpResourceTool/ReadMcpResourceTool.js'
import { _setGlobalConfigCacheForTesting, getProjectPathForConfig } from '../../utils/config.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { getGlobalClaudeFile } from '../../utils/env.js'
import { handleMcpApi } from '../api/mcp.js'

function resetCaches() {
  getGlobalClaudeFile.cache.clear?.()
  getProjectPathForConfig.cache.clear?.()
  _setGlobalConfigCacheForTesting(null)
}

async function request(method: string, pathname: string, body?: unknown) {
  const url = new URL(pathname, 'http://localhost:3456')
  const req = new Request(url, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  return handleMcpApi(req, url, url.pathname.split('/').filter(Boolean))
}

test('deleting one project keeps another project shared HTTP resource connection usable', async () => {
  const parent = 'G:/tmp/cc-haha-upstream-tools-test'
  const tmpDir = await fs.mkdtemp(path.join(parent, 'shared-delete-'))
  const projectA = path.join(tmpDir, 'a'), projectB = path.join(tmpDir, 'b')
  await fs.mkdir(projectA); await fs.mkdir(projectB)
  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR, oldNodeEnv = process.env.NODE_ENV
  const oldCwd = getOriginalCwd()
  let reads = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const message = await req.json() as any
    if (!message.id && message.method?.startsWith('notifications/')) return new Response(null, { status: 202 })
    const headers = { 'content-type': 'application/json', 'mcp-session-id': 'shared-delete-fixture' }
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'fixture', version: '1' } } }, { headers })
    if (message.method === 'resources/read') { reads++; return Response.json({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: 'test://item', text: 'ok' }] } }, { headers }) }
    return Response.json({ jsonrpc: '2.0', id: message.id, result: {} }, { headers })
  } })
  const name = 'shared-delete-fixture'
  let config: ReturnType<typeof getMcpConfigsByScope>['servers'][string] | undefined
  try {
    process.env.CLAUDE_CONFIG_DIR = tmpDir
    process.env.NODE_ENV = 'development'
    setOriginalCwd(projectA); setCwdState(projectA); resetCaches()
    for (const cwd of [projectA, projectB]) {
      const response = await request('POST', '/api/mcp', { cwd, name, scope: 'local', config: { type: 'http', url: `http://127.0.0.1:${server.port}/mcp` } })
      expect(response.status).toBe(201)
    }
    config = runWithCwdOverride(projectB, () => getMcpConfigsByScope('local').servers[name])
    expect(config).toBeDefined()
    const connection = await connectToServer(name, config!)
    expect(connection.type).toBe('connected')
    const read = () => ReadMcpResourceTool.call({ server: name, uri: 'test://item' }, { options: { mcpClients: [connection] } } as any, (() => {}) as any, {} as any)
    await expect(read()).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    const removed = await request('DELETE', `/api/mcp/${name}?scope=local&cwd=${encodeURIComponent(projectA)}`)
    expect(removed.status).toBe(200)
    await expect(read()).resolves.toMatchObject({ data: { contents: [{ text: 'ok' }] } })
    expect(reads).toBe(2)
    const lastRemoved = await request('DELETE', `/api/mcp/${name}?scope=local&cwd=${encodeURIComponent(projectB)}`)
    expect(lastRemoved.status).toBe(200)
    await expect(read()).rejects.toThrow('retired')
    expect(reads).toBe(2)
  } finally {
    if (config) await clearServerCache(name, config)
    server.stop(true)
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfigDir
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv
    setOriginalCwd(oldCwd); setCwdState(oldCwd); resetCaches()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}, 15000)
