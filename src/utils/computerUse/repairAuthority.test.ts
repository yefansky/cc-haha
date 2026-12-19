import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createExitPermits, createRepairLedger, validateRepairAuthority } from './repairAuthority.js'
import { validateRecipe } from './recipes/validate.js'

const data = JSON.parse(readFileSync(new URL('./repair-contracts.example.json', import.meta.url), 'utf8'))
const parsed = validateRecipe(JSON.parse(readFileSync(new URL('./recipes/examples/bench-preview-a.v1.json', import.meta.url), 'utf8')))
if (!parsed.ok) throw new Error('Invalid fixture')
const recipe = parsed.recipe

test('contracts are bounded logical declarations, not paths, secrets, or arbitrary effects', () => {
  expect(validateRepairAuthority(data).success).toBe(true)
  expect(validateRepairAuthority({ ...data, path: 'C:\\private' }).success).toBe(false)
  expect(validateRepairAuthority({ ...data, contracts: [{ ...data.contracts[0], effect: { ...data.contracts[0].effect, field: 'value', equals: 'business document' } }] }).success).toBe(false)
  expect(validateRepairAuthority({ ...data, contracts: [data.contracts[0], data.contracts[0]] }).success).toBe(false)
  expect(validateRepairAuthority({ ...data, contracts: [data.contracts[0], { ...data.contracts[0], id: 'conflict', effect: { ...data.contracts[0].effect, field: 'expanded' } }] }).success).toBe(false)
  expect(validateRepairAuthority({ ...data, contracts: [{ ...data.contracts[0], kind: 'submit' }] }).success).toBe(false)
})

test('one shared deadline and action balance cover every reserved batch', () => {
  let now = 10; const controller = new AbortController()
  const ledger = createRepairLedger({ startedAt: 10, deadline: 100, actions: 3, now: () => now, signal: controller.signal })
  expect(ledger.reserve(2, controller.signal)).toBe(true)
  expect(ledger.reserve(2, controller.signal)).toBe(false)
  expect(ledger.remaining()).toBe(1)
  now = 100; expect(ledger.reserve(1, controller.signal)).toBe(false)
  now = 11; expect(ledger.reserve(1, controller.signal)).toBe(false)
  now = 50; expect(ledger.reserve(1, controller.signal)).toBe(false)
})

test('opaque exit is bound to exact plan, inputs and ledger, consumed once before revalidation', async () => {
  let now = 10; const controller = new AbortController()
  const ledger = createRepairLedger({ startedAt: 10, deadline: 100, actions: 2, now: () => now, signal: controller.signal })
  const permits = createExitPermits(ledger), fact = { sessionId: 'session', generation: 'generation', windowId: 'w-1', observationId: 'o-1', scopeId: 'scope', contractDigest: 'digest', exitId: 'exit' }
  expect(permits.issue({ ...fact, scopeId: '' })).toBeUndefined()
  expect(permits.issue({ ...fact, scopeId: undefined } as never)).toBeUndefined()
  const token = permits.issue(fact)!, inputs = { board: '画板 A', scale: '2 倍' }
  expect(permits.bind(token, 'checkMore', recipe, inputs)).toBe(true)
  expect(await permits.consume(token, recipe, inputs, controller.signal, async observed => observed.scopeId === 'other')).toBeUndefined()
  expect(await permits.consume(token, recipe, inputs, controller.signal, async () => true)).toBeUndefined()
  const good = permits.issue(fact)!; expect(permits.bind(good, 'checkMore', recipe, inputs)).toBe(true)
  expect(await permits.consume(good, recipe, inputs, controller.signal, async () => true)).toEqual({ entry: 'checkMore', startedAt: 10, deadline: 100 })
  expect(await permits.consume(good, recipe, inputs, controller.signal, async () => true)).toBeUndefined()
  const stale = permits.issue(fact)!; expect(permits.bind(stale, 'checkMore', recipe, inputs)).toBe(true)
  now = 100; expect(await permits.consume(stale, recipe, inputs, controller.signal, async () => true)).toBeUndefined()
})
