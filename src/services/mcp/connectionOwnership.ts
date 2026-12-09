import { connectToServer, getServerCacheKey } from './client.js'
import type { MCPServerConnection, ScopedMcpServerConfig } from './types.js'

type Record = { refs: number; retired: boolean; pending: Promise<MCPServerConnection>; cleanup?: Promise<void> }
const current = new Map<string, Record>()
const byPromise = new WeakMap<Promise<MCPServerConnection>, Record>()
const byClient = new WeakMap<object, Record>()

export function acquireConnectionLease(name: string, config: ScopedMcpServerConfig) {
  const key = getServerCacheKey(name, config)
  let record = current.get(key)
  if (!record || record.retired) {
    const pending = connectToServer(name, config)
    record = { refs: 0, retired: false, pending }
    current.set(key, record); byPromise.set(pending, record)
    const registered = record
    void pending.then(client => { if (client.type === 'connected') byClient.set(client.client, registered) })
  }
  const selected = record
  selected.refs++
  let released = false
  return { value: selected.pending, release: async () => {
    if (released) return
    released = true; selected.refs--
    if (selected.refs === 0 && selected.retired) {
      try { await cleanup(selected) }
      finally { if (current.get(key) === selected) current.delete(key) }
    }
  } }
}

async function cleanup(record: Record): Promise<void> {
  record.cleanup ??= record.pending.then(async client => { if (client.type === 'connected') await client.cleanup() })
  await record.cleanup
}

// Called by the existing cache invalidation after detaching its cache entry.
// True means ownership handled cleanup and the caller must not close it.
export async function retireLeasedConnection(pending: Promise<MCPServerConnection> | undefined): Promise<boolean> {
  if (!pending) return false
  const record = byPromise.get(pending)
  if (!record) return false
  record.retired = true
  if (record.refs === 0) await cleanup(record)
  return true
}

// Compatibility bridge for legacy callers holding the raw connected object.
export function deferCleanupForOwnedClient(client: object): boolean {
  const record = byClient.get(client)
  if (!record || record.refs === 0) return false
  record.retired = true
  return true
}

export function isOwnedClientRetired(client: object): boolean { return byClient.get(client)?.retired === true }
