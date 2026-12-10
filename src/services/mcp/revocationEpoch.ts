import { createHash } from 'node:crypto'

// Experimental: explicit disable is separate from cache eviction or transport loss.
// Cache keys may contain credentials; keep only their digest in this new index.
type Epoch = { readonly hash: string; revoked: boolean }
const epochs = new Map<string, WeakRef<Epoch>>()
const clientEpochs = new WeakMap<object, Epoch>()
const finalized = new FinalizationRegistry<{ hash: string; ref: WeakRef<Epoch> }>(({ hash, ref }) => {
  if (epochs.get(hash) === ref) epochs.delete(hash)
})
export function __revocationEpochCountForTests(): number { return epochs.size }

function digest(key: string): string { return createHash('sha256').update(key).digest('hex') }
export function currentRevocationEpoch(key: string): Epoch {
  const hash = digest(key)
  const existing = epochs.get(hash)?.deref()
  if (existing) return existing
  const epoch: Epoch = { hash, revoked: false }
  const ref = new WeakRef(epoch)
  epochs.set(hash, ref)
  finalized.register(epoch, { hash, ref })
  return epoch
}
export function revokeEpoch(key: string): void {
  const hash = digest(key)
  const epoch = epochs.get(hash)?.deref()
  if (epoch) epoch.revoked = true
  epochs.delete(hash)
}
export function registerClientEpoch(client: object, key: string, epoch: Epoch): void {
  if (epoch.hash !== digest(key)) throw new Error('MCP connection epoch does not match configuration')
  clientEpochs.set(client, epoch)
}
export function isClientRevoked(client: object): boolean {
  return clientEpochs.get(client)?.revoked ?? false
}
