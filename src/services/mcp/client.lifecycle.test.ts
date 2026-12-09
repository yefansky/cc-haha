import '../../../preload.ts'
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  clearServerCache,
  connectToServer,
  fetchToolsForClient,
  getServerCacheKey,
} from './client.js'

const config = { type: 'sse' as const, url: 'http://127.0.0.1:1/mcp' }
const name = 'lifecycle-test'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve }
}

async function connect() {
  const result = await connectToServer(name, config)
  if (result.type !== 'connected') throw new Error(`Fixture failed: ${result.type}`)
  return result
}

afterEach(async () => {
  await clearServerCache(name, config)
  mock.restore()
})

describe('MCP connection ownership', () => {
  test('clearing an absent connection does not start a server', async () => {
    const open = spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    await clearServerCache(name, config)
    expect(open).not.toHaveBeenCalled()
  })

  test('an old close preserves a newer connection and its tools', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const old = await connect()
    const finishClose = deferred()
    old.client.close = async () => {
      await finishClose.promise
      old.client.onclose?.()
    }
    const closing = old.cleanup()
    connectToServer.cache.delete(getServerCacheKey(name, config))
    const newer = await connect()
    const newTools = fetchToolsForClient(newer)
    await newTools
    finishClose.resolve()
    await closing
    expect(await connectToServer(name, config) === newer).toBe(true)
    expect(fetchToolsForClient(newer)).toBe(newTools)
  })

  test('a clear that finishes late does not evict a new connection', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const old = await connect()
    const finishClose = deferred()
    old.client.close = async () => {
      await finishClose.promise
      old.client.onclose?.()
    }
    const clearing = clearServerCache(name, config)
    await Bun.sleep(0)
    // Re-enable creates its own connection while the old cleanup is pending.
    const newer = await connect()
    finishClose.resolve()
    await clearing
    expect(newer === old).toBe(false)
    expect(await connectToServer(name, config) === newer).toBe(true)
  })

  test('closing an old configuration evicts its own key without evicting the newer configuration', async () => {
    spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const otherConfig = { type: 'sse' as const, url: 'http://127.0.0.1:2/mcp' }
    const old = await connect()
    const newer = await connectToServer(name, otherConfig)
    if (newer.type !== 'connected') throw new Error('fixture failed')
    old.client.onclose?.()
    expect(connectToServer.cache.has(getServerCacheKey(name, config))).toBe(false)
    expect(await connectToServer(name, otherConfig)).toBe(newer)
    await clearServerCache(name, otherConfig)
  })

})
