import { connectToServer, getServerCacheKey } from './client.js'
import type { MCPServerConnection, ScopedMcpServerConfig } from './types.js'

type Record = { refs: number; retired: boolean; pending: Promise<MCPServerConnection>; cleanup?: Promise<void>; close?: () => Promise<void> }
const current = new Map<string, Record>()
const byPromise = new WeakMap<Promise<MCPServerConnection>, Record>()
const byClient = new WeakMap<object, Record>()
const releasedViews = new WeakSet<object>()
const leaseViews = new WeakSet<object>()

export function acquireConnectionLease(name: string, config: ScopedMcpServerConfig) {
  const key = getServerCacheKey(name, config)
  let record = current.get(key)
  const cached = connectToServer.cache.get(key)
  if (record && !record.retired && cached !== record.pending) {
    record.retired = true
    if (record.refs === 0) void cleanup(record)
  }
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
  let view: MCPServerConnection | undefined
  const value = selected.pending.then(client => {
    view = { ...client }
    leaseViews.add(view)
    if (released) releasedViews.add(view)
    return view
  })
  return { value, release: async () => {
    if (released) return
    released = true
    if (view) releasedViews.add(view)
    selected.refs--
    if (selected.refs === 0 && selected.retired) {
      try { await cleanup(selected) }
      finally { if (current.get(key) === selected) current.delete(key) }
    }
  } }
}

async function cleanup(record: Record): Promise<void> {
  record.cleanup ??= record.pending.then(async client => { if (record.close) await record.close(); else if (client.type === 'connected') await client.cleanup() })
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

/** Experimental SDK adapter. SDK owns its transport, never call connectToServer. */
export function acquireSdkConnectionLease(client: Extract<MCPServerConnection, { type: 'connected' }>) {
  if (client.config.type !== 'sdk') throw new Error('Expected an SDK MCP server')
  let record = byClient.get(client.client)
  if (!record) {
    const close = client.cleanup.bind(client)
    const pending = Promise.resolve(client)
    record = { refs: 0, retired: false, pending, close }
    byClient.set(client.client, record)
    const owned = record
    client.cleanup = async () => {
      owned.retired = true
      if (owned.refs === 0) await cleanup(owned)
    }
  }
  if (record.retired) throw new Error(`MCP connection "${client.name}" was retired`)
  const owned = record
  owned.refs++
  let released = false
  let view: MCPServerConnection | undefined
  const value = owned.pending.then(connection => {
    view = { ...connection }
    leaseViews.add(view)
    if (released) releasedViews.add(view)
    return view
  })
  return { value, release: async () => {
    if (released) return
    released = true
    if (view) releasedViews.add(view)
    owned.refs--
    if (owned.refs === 0 && owned.retired) await cleanup(owned)
  } }
}
export function ownSdkConnection(client: Extract<MCPServerConnection, { type: 'connected' }>) {
  const lease = acquireSdkConnectionLease(client)
  return { ...client, cleanup: async () => { await client.cleanup(); await lease.release() } }
}

export function isConnectionLeaseReleased(view: object): boolean { return releasedViews.has(view) }

export function isConnectionLeaseView(view: object): boolean { return leaseViews.has(view) }
