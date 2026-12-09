import { createHash } from 'node:crypto'

// Experimental: explicit disable is separate from cache eviction or transport loss.
// Cache keys may contain credentials; keep only their digest in this new index.
const epochs = new Map<string, number>()
const clientEpochs = new WeakMap<object, { key: string; epoch: number }>()

function digest(key: string): string { return createHash('sha256').update(key).digest('hex') }
export function currentRevocationEpoch(key: string): number { return epochs.get(digest(key)) ?? 0 }
export function revokeEpoch(key: string): void { const hash = digest(key); epochs.set(hash, (epochs.get(hash) ?? 0) + 1) }
export function registerClientEpoch(client: object, key: string, epoch: number): void { clientEpochs.set(client, { key: digest(key), epoch }) }
export function isClientRevoked(client: object): boolean {
  const stamp = clientEpochs.get(client)
  return !!stamp && (epochs.get(stamp.key) ?? 0) !== stamp.epoch
}
