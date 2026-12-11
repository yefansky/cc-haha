import { expect, test } from 'bun:test'
import { ComputerUseTurnQueue } from './turnQueue.js'

test('unrelated ordinary turn exits while CU is pending; owner cleanup waits for exit', async () => {
  const queue = new ComputerUseTurnQueue()
  const a = new AbortController(), b = new AbortController(), c = new AbortController()
  let exit!: () => void
  const pending = new Promise<void>(resolve => { exit = resolve })
  const events: string[] = []
  const action = queue.run(a.signal, async () => { events.push('A started'); await pending; events.push('A exited') })
  await Promise.resolve()
  expect(await queue.settle(b.signal, async () => { throw new Error('B must not clean A') })).toBeUndefined()
  expect(events).toEqual(['A started'])
  a.abort()
  const cleanup = queue.settle(a.signal, async () => { events.push('A cleanup'); return 'owner A' })
  const next = queue.run(c.signal, async () => { events.push('C started') })
  await expect(queue.run(a.signal, async () => {})).rejects.toThrow('already cleaning')
  expect(events).toEqual(['A started'])
  exit()
  await action
  expect(await cleanup).toBe('owner A')
  await next
  expect(events).toEqual(['A started', 'A exited', 'A cleanup', 'C started'])
  expect(await queue.settle<string>(a.signal, async () => { throw new Error('duplicate') })).toBe('owner A')
})

test('failed action still cleans once; unconfirmed cleanup remains a failure', async () => {
  const queue = new ComputerUseTurnQueue(), a = new AbortController()
  await expect(queue.run(a.signal, async () => { throw new Error('action') })).rejects.toThrow('action')
  let calls = 0
  const cleanup = () => { calls++; return Promise.reject(new Error('unconfirmed exit')) }
  await expect(queue.settle(a.signal, cleanup)).rejects.toThrow('unconfirmed exit')
  await expect(queue.settle(a.signal, cleanup)).rejects.toThrow('unconfirmed exit')
  expect(calls).toBe(1)
})
