import { expect, test } from 'bun:test'
import { __revocationEpochCountForTests, currentRevocationEpoch, isClientRevoked, registerClientEpoch, revokeEpoch } from './revocationEpoch.js'

test('revoking unused configurations does not retain an entry for each one', () => {
  const before = __revocationEpochCountForTests()
  for (let i = 0; i < 2000; i++) revokeEpoch(`unused-fixture-${i}`)
  expect(__revocationEpochCountForTests()).toBe(before)
})

test('revocation retires old clients, preserves new clients and releases the retired index', () => {
  const before = __revocationEpochCountForTests()
  const key = 'fixture-config'
  const oldEpoch = currentRevocationEpoch(key)
  const oldClient = {}
  registerClientEpoch(oldClient, key, oldEpoch)
  expect(isClientRevoked(oldClient)).toBe(false)
  revokeEpoch(key)
  expect(isClientRevoked(oldClient)).toBe(true)
  expect(__revocationEpochCountForTests()).toBe(before)
  const newEpoch = currentRevocationEpoch(key)
  const newClient = {}
  registerClientEpoch(newClient, key, newEpoch)
  expect(isClientRevoked(newClient)).toBe(false)
  expect(isClientRevoked(oldClient)).toBe(true)
  revokeEpoch(key)
  expect(isClientRevoked(newClient)).toBe(true)
})

test('a connection that completes after revocation remains retired', () => {
  const key = 'pending-fixture'
  const started = currentRevocationEpoch(key)
  revokeEpoch(key)
  const lateClient = {}
  registerClientEpoch(lateClient, key, started)
  expect(isClientRevoked(lateClient)).toBe(true)
})

test('live clients retain their epoch through garbage collection and isolate configurations', () => {
  const first = {}, second = {}
  const firstEpoch = currentRevocationEpoch('first-fixture')
  registerClientEpoch(first, 'first-fixture', firstEpoch)
  registerClientEpoch(second, 'second-fixture', currentRevocationEpoch('second-fixture'))
  Bun.gc(true)
  revokeEpoch('first-fixture')
  expect(isClientRevoked(first)).toBe(true)
  expect(isClientRevoked(second)).toBe(false)
  expect(() => registerClientEpoch({}, 'wrong-key', firstEpoch)).toThrow('does not match')
  revokeEpoch('second-fixture')
})

test('collecting a retired epoch does not remove the replacement epoch', async () => {
  const key = 'replacement-fixture'
  function startRetiredEpoch() {
    const old = currentRevocationEpoch(key)
    revokeEpoch(key)
    return new WeakRef(old)
  }
  const retired = startRetiredEpoch()
  const replacement = currentRevocationEpoch(key)
  const client = {}
  registerClientEpoch(client, key, replacement)
  for (let i = 0; i < 40 && retired.deref(); i++) {
    await Bun.sleep(10)
    Bun.gc(true)
  }
  expect(retired.deref()).toBeUndefined()
  await Bun.sleep(50)
  expect(isClientRevoked(client)).toBe(false)
  revokeEpoch(key)
  expect(isClientRevoked(client)).toBe(true)
}, 5000)

test('matches generation semantics across interleaved starts, completions and revocations', () => {
  const keys = Array.from({ length: 12 }, (_, i) => `interleave-fixture-${i}`)
  const generations = new Map(keys.map(key => [key, 0]))
  const pending: Array<{ key: string; generation: number; epoch: ReturnType<typeof currentRevocationEpoch> }> = []
  const clients: Array<{ key: string; generation: number; value: object }> = []
  let seed = 0x31ca77
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
  for (let step = 0; step < 6000; step++) {
    const key = keys[(next() >>> 8) % keys.length]!
    switch ((next() >>> 8) % 4) {
      case 0:
        pending.push({ key, generation: generations.get(key)!, epoch: currentRevocationEpoch(key) })
        break
      case 1:
        generations.set(key, generations.get(key)! + 1)
        revokeEpoch(key)
        break
      case 2:
        if (pending.length) {
          const request = pending.splice((next() >>> 8) % pending.length, 1)[0]!
          const value = {}
          registerClientEpoch(value, request.key, request.epoch)
          clients.push({ key: request.key, generation: request.generation, value })
        }
        break
      default:
        if (clients.length) {
          const client = clients[(next() >>> 8) % clients.length]!
          expect(isClientRevoked(client.value)).toBe(client.generation !== generations.get(client.key))
        }
    }
  }
  expect(clients.length).toBeGreaterThan(100)
  for (const client of clients) expect(isClientRevoked(client.value)).toBe(client.generation !== generations.get(client.key))
  for (const key of keys) revokeEpoch(key)
})
