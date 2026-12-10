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
