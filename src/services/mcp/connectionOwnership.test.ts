import '../../../preload.ts'
import { expect, test } from 'bun:test'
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
    expect((await fetchToolsForClient(first)).length).toBeGreaterThan(0)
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
