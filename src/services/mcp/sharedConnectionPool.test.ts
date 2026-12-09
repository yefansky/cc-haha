import { describe, expect, test } from 'bun:test'
import { SharedConnectionPool } from './sharedConnectionPool.js'

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }

describe('shared MCP connection ownership', () => {
  test('cancelling one subscriber does not abort or close another subscriber', async () => {
    const create = deferred<object>(); let aborts = 0; let closes = 0
    const pool = new SharedConnectionPool<object>((_key, signal) => { signal.addEventListener('abort', () => aborts++); return create.promise }, async () => { closes++ })
    const a = pool.acquire('key'), b = pool.acquire('key')
    a.release(); expect(aborts).toBe(0)
    const client = {}; create.resolve(client)
    expect(await b.value).toBe(client); expect(closes).toBe(0)
    b.release(); await Bun.sleep(0); expect(closes).toBe(1)
  })
  test('last release aborts only its generation and closes a late result once', async () => {
    const first = deferred<object>(), second = deferred<object>(); let count = 0; const aborted: number[] = []; const closed: object[] = []
    const pool = new SharedConnectionPool<object>((_key, signal) => { const id = count++; signal.addEventListener('abort', () => aborted.push(id)); return id === 0 ? first.promise : second.promise }, async c => { closed.push(c) })
    const old = pool.acquire('key'); await Bun.sleep(0); old.release(); expect(aborted).toEqual([0])
    const current = pool.acquire('key'); const oldClient = {}, newClient = {}
    second.resolve(newClient); expect(await current.value).toBe(newClient)
    first.resolve(oldClient); await Bun.sleep(0)
    expect(closed).toEqual([oldClient]); expect(aborted).toEqual([0])
    current.release(); await Bun.sleep(0); expect(closed).toEqual([oldClient, newClient])
  })
  test('bounded wait reports a stuck cleanup without force-closing another connection', async () => {
    const closing = deferred<void>(); let closes = 0
    const pool = new SharedConnectionPool<object>(async () => ({}), async () => { closes++; await closing.promise })
    const lease = pool.acquire('key'); await lease.value; lease.release()
    expect(await pool.waitForCleanup(10)).toBe(false); expect(closes).toBe(1)
    closing.resolve(); expect(await pool.waitForCleanup(100)).toBe(true)
  })
})

test('same underlying connection from overlapping generations is kept for active subscriber', async () => {
  const a = deferred<object>(), b = deferred<object>(); let count = 0; let closes = 0
  const pool = new SharedConnectionPool<object>(() => count++ === 0 ? a.promise : b.promise, async () => { closes++ })
  const first = pool.acquire('key'); await Bun.sleep(0); first.release()
  const next = pool.acquire('key'); await Bun.sleep(0)
  const shared = {}; a.resolve(shared); await Bun.sleep(0); expect(closes).toBe(0)
  b.resolve(shared); expect(await next.value).toBe(shared); expect(closes).toBe(0)
  next.release(); await Bun.sleep(0); expect(closes).toBe(1)
})

test('a new generation waits while its key cleanup is running', async () => {
  const cleanup = deferred<void>(); let creates = 0
  const pool = new SharedConnectionPool<object>(async () => { creates++; return {} }, async () => { await cleanup.promise })
  const first = pool.acquire('key'); await first.value; first.release(); await Bun.sleep(0)
  const second = pool.acquire('key'); await Bun.sleep(0)
  expect(creates).toBe(1)
  cleanup.resolve(); await second.value; expect(creates).toBe(2)
  second.release()
})

test('failed cleanup blocks reacquisition rather than risking a still-live connection', async () => {
  let creates = 0
  const pool = new SharedConnectionPool<object>(async () => { creates++; return {} }, async () => { throw new Error('close failed') })
  const first = pool.acquire('key'); await first.value; first.release(); await Bun.sleep(0)
  const next = pool.acquire('key')
  await expect(next.value).rejects.toThrow('close failed')
  expect(creates).toBe(1)
  next.release()
})

test('release before creation prevents the transport from starting', async () => {
  let starts = 0
  const pool = new SharedConnectionPool<object>(async () => { starts++; return {} }, async () => {})
  const lease = pool.acquire('key'); lease.release()
  await expect(lease.value).rejects.toThrow('cancelled')
  expect(starts).toBe(0)
})

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { resolve } from 'node:path'

test('real stdio cancellation waits for transport teardown before acquisition settles', async () => {
  let transport: StdioClientTransport | undefined
  let closeCompleted = false
  const pool = new SharedConnectionPool<Client>(async (_key, signal) => {
    const client = new Client({ name: 'lease-test', version: '1.0' })
    transport = new StdioClientTransport({ command: process.execPath, args: [resolve('src/services/mcp/fixtures/unresponsive-child.mjs')] })
    let closePromise: Promise<void> | undefined
    const abort = () => { closePromise = transport!.close().then(() => { closeCompleted = true }) }
    signal.addEventListener('abort', abort, { once: true })
    try { await client.connect(transport, { signal }); return client }
    catch (error) { if (closePromise) await closePromise; throw error }
    finally { signal.removeEventListener('abort', abort) }
  }, async client => { await client.close() })
  const lease = pool.acquire('unresponsive')
  for (let i = 0; !transport?.pid && i < 100; i++) await Bun.sleep(10)
  const childPid = transport?.pid
  expect(childPid).toBeGreaterThan(0)
  const started = Date.now()
  lease.release()
  await expect(lease.value).rejects.toThrow()
  expect(closeCompleted).toBe(true)
  expect(Date.now() - started).toBeGreaterThanOrEqual(1800)
  expect(transport?.pid).toBeNull()
  const alive = () => { try { process.kill(childPid!, 0); return true } catch { return false } }
  for (let i = 0; alive() && i < 100; i++) await Bun.sleep(10)
  expect(alive()).toBe(false)
}, 10000)

test('bounded drain reports an acquisition that ignores cancellation', async () => {
  const creation = deferred<object>(); let closed = 0
  const pool = new SharedConnectionPool<object>(() => creation.promise, async () => { closed++ })
  const lease = pool.acquire('stuck'); await Bun.sleep(0); lease.release()
  expect(await pool.waitForIdle(10)).toBe(false)
  creation.resolve({}); await lease.value
  expect(await pool.waitForIdle(100)).toBe(true)
  expect(closed).toBe(1)
})

test('legacy invalidation prevents new leases without closing existing owners', async () => {
  let creates = 0; const closed: object[] = []
  const pool = new SharedConnectionPool<object>(async () => ({ id: ++creates }), async client => { closed.push(client) })
  const first = pool.acquire('key'), coowner = pool.acquire('key')
  const old = await first.value; expect(await coowner.value).toBe(old)
  pool.invalidate('key')
  const replacement = pool.acquire('key'); const current = await replacement.value
  expect(current).not.toBe(old); expect(closed).toEqual([])
  first.release(); await Bun.sleep(0); expect(closed).toEqual([])
  coowner.release(); await Bun.sleep(0); expect(closed).toEqual([old])
  replacement.release(); await Bun.sleep(0); expect(closed).toEqual([old, current])
})
