import '../../../preload.ts'
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { clearServerCache, connectToServer, fetchToolsForClient } from './client.js'
test('real local MCP child is disconnected and recreated on explicit cache clear', async () => {
  const name = 'local-cache-fixture'
  const config = { type: 'stdio' as const, command: process.execPath, args: [resolve('src/services/mcp/fixtures/cache-real-fixture.mjs')] }
  try {
    const first = await connectToServer(name, config)
    expect(first.type).toBe('connected')
    expect((await fetchToolsForClient(first)).some(t => t.name === 'mcp__local-cache-fixture__lookup')).toBe(true)
    await clearServerCache(name, config)
    const second = await connectToServer(name, config)
    expect(second.type).toBe('connected')
    expect(second).not.toBe(first)
    expect((await fetchToolsForClient(second)).some(t => t.name === 'mcp__local-cache-fixture__lookup')).toBe(true)
  } finally { await clearServerCache(name, config) }
}, 15000)
