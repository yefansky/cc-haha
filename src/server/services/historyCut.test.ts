import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RewindProcessGuard, descendants, snapshotProcesses } from './rewindProcesses.js'
import { SessionContextReadModel } from './sessionContextReadModel.js'
import { ConversationService } from './conversationService.js'
import { HistoryCutPublishedError, runHistoryCut, readHistoryRevision } from './historyCut.js'

let root = ''
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})
test('a retry never cuts a newer turn; conflicting revisions fail before stopping', async () => {
  root = await mkdtemp(join(tmpdir(), 'cut-test-'))
  const path = join(root, 'a.jsonl')
  await writeFile(path, 'original')
  let calls = 0
  const cut = async () => {
    calls++
    await writeFile(path, 'trimmed')
    return { mode: 'edit' as const, conversation: { removedMessageIds: ['a'], messagesRemoved: 1 } }
  }
  const request = { operationId: 'first', replacementMessageUuid: 'replacement-1', targetUserMessageId: 'a', expectedRevision: 0 }
  expect(await readHistoryRevision(path)).toBe(0)
  const result = await runHistoryCut(path, request, cut)
  expect(result.revision).toBe(1)
  expect(await readHistoryRevision(path)).toBe(1)
  await writeFile(path, 'new turn')
  await expect(runHistoryCut(path, request, cut)).rejects.toThrow()
  await expect(runHistoryCut(path, { ...request, operationId: 'second' }, cut)).rejects.toThrow()
  await expect(runHistoryCut(path, { ...request, targetUserMessageId: 'b' }, cut)).rejects.toThrow()
  await expect(runHistoryCut(path, { ...request, operationId: 'another', expectedRevision: 1 }, cut)).rejects.toThrow()
  await expect(runHistoryCut(path, { operationId: 'stale', expectedRevision: 0 }, cut)).rejects.toThrow()
  expect(calls).toBe(1)
})
test('failed stop leaves revision and history unchanged', async () => {
  root = await mkdtemp(join(tmpdir(), 'cut-test-'))
  const path = join(root, 'b.jsonl')
  await writeFile(path, 'original')
  await expect(runHistoryCut(path, {}, async () => { throw new Error('busy') })).rejects.toThrow('busy')
  expect(await readHistoryRevision(path)).toBe(0)
})
test('a published cut with failed finalization keeps the revision fenced', async () => {
  root = await mkdtemp(join(tmpdir(), 'cut-test-'))
  const path = join(root, 'published.jsonl')
  await writeFile(path, 'original')
  await expect(runHistoryCut(path, {}, async () => {
    await writeFile(path, 'trimmed')
    throw new HistoryCutPublishedError('recovery required')
  })).rejects.toThrow('recovery required')
  expect(await readHistoryRevision(path)).toBe(1)
  await expect(runHistoryCut(path, { expectedRevision: 1 }, async () => ({}))).rejects.toThrow('requires recovery')
})
test('invalidation discards cached live estimates for the same runtime', async () => {
  const cache = new SessionContextReadModel()
  const read = (n: number) => cache.read({ sessionId: 's', identity: 's', readLive: async () => n, readTranscript: async () => null })
  expect((await read(22222)).context).toBe(22222)
  cache.invalidate('s')
  expect((await read(12200)).context).toBe(12200)
})
test('a timed out process or drain blocks a destructive cut', async () => {
  const svc = new ConversationService()
  svc.stopSessionForReplacementAndConfirm = async () => 'unconfirmed'
  await expect(svc.stopSessionAndWait('s', 1)).rejects.toThrow()
})

test('only descendants with matching birth time block a cut, including grandchildren', async () => {
  let rows = [
    { pid: 9, parent: 2, birth: 31 },
    { pid: 2, parent: 1, birth: 30 },
    { pid: 1, parent: 0, birth: 25 },
    { pid: 4, parent: 1, birth: 24 },
    { pid: 5, parent: 3, birth: 50 },
  ]
  expect(descendants(1, rows).map(row => row.pid)).toEqual([2, 9])
  const guard = new RewindProcessGuard(async () => rows)
  await guard.capture('s', 1)
  rows = rows.filter(r => r.pid !== 1 && r.pid !== 2)
  await expect(guard.confirm('s')).rejects.toThrow()
  rows[0] = { ...rows[0]!, birth: 32 }
  await guard.confirm('s')
})
test('real process observation waits for the test child, never touches a sibling', async () => {
  const parent = Bun.spawn([process.execPath, '-e',
    "const c=Bun.spawn([process.execPath,'-e','setInterval(()=>{},1000)']);console.log(c.pid);await Bun.stdin.text();c.kill();await c.exited"],
    { stdin: 'pipe', stdout: 'pipe' })
  const sibling = Bun.spawn([process.execPath, '-e', 'setInterval(()=>{},1000)'])
  try {
    const first = await parent.stdout.getReader().read()
    const child = Number(new TextDecoder().decode(first.value).trim())
    const tree = descendants(parent.pid, await snapshotProcesses())
    expect(tree.map(r => r.pid)).toContain(child)
    expect(tree.map(r => r.pid)).not.toContain(sibling.pid)
    const guard = new RewindProcessGuard()
    await guard.capture('s', parent.pid)
    await expect(guard.confirm('s')).rejects.toThrow()
    parent.stdin.end()
    await parent.exited
    await guard.confirm('s')
    expect(sibling.exitCode).toBeNull()
  } finally {
    parent.stdin.end()
    sibling.kill()
    await Promise.all([sibling.exited, parent.exited])
  }
}, 30000)
