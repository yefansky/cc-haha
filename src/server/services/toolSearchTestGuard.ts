import { appendFileSync } from 'node:fs'
import net from 'node:net'

if (!process.env.CC_HAHA_TEST_GUARD_MARKER) throw new Error('Missing test guard marker')
appendFileSync(process.env.CC_HAHA_TEST_GUARD_MARKER, 'preloaded\n')
const originalFetch = globalThis.fetch
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('OUTBOUND_BLOCKED')
  return originalFetch(input, init)
}) as typeof fetch
let blocked = false
try { globalThis.fetch('https://outside.invalid') } catch { blocked = true }
if (!blocked) throw new Error('Test fetch guard was not installed')
appendFileSync(process.env.CC_HAHA_TEST_GUARD_MARKER, 'fetch-blocked\n')
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args: any[]) {
  const first = args[0]
  const host = typeof first === 'object' ? first.host || 'localhost' : typeof args[1] === 'string' ? args[1] : 'localhost'
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('OUTBOUND_BLOCKED')
  return originalConnect.apply(this, args as any)
} as typeof net.Socket.prototype.connect
