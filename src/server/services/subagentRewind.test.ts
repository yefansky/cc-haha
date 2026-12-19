import { expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareSubagentRewind } from './subagentRewind.js'

let root: string, file: string, dir: string
const line = (row: object) => JSON.stringify(row) + '\n'
const call = (id: string) => ({ type: 'tool_use', name: 'Agent', id })
const earlier = [
  { type: 'user', uuid: 'before', message: { role: 'user', content: 'first' } },
  { type: 'assistant', uuid: 'a', message: { role: 'assistant', content: [call('one')] } },
]
const row = (turn: string, uuid: string) => ({ type: 'assistant', ccHahaRootTurn: turn,
  uuid, timestamp: '2026-12-15T00:00:00Z', message: { role: 'assistant', content: uuid } })
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'child-cut-'))
  file = join(root, 'parent.jsonl')
  dir = join(root, 'parent', 'subagents')
  await mkdir(dir, { recursive: true })
  await writeFile(file, [...earlier, { type: 'user', uuid: 'target', timestamp: '2026-12-15T01:00:00Z' },
    { type: 'assistant', uuid: 'b', message: { role: 'assistant', content: [call('two')] } }].map(line).join(''))
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

test('cuts child and nested histories by parent input, not inherited timestamps; restores bytes on rollback', async () => {
  const a = join(dir, 'agent-a.jsonl'), b = join(dir, 'agent-b.jsonl')
  const first = line(row('before', 'kept'))
  const full = first + line(row('target', 'future'))
  await writeFile(a, full)
  await writeFile(b, line(row('target', 'old-fork-prompt')))
  await writeFile(join(dir, 'agent-b.meta.json'), JSON.stringify({ toolUseId: 'two', agentType: 'general' }))
  const plan = await prepareSubagentRewind(file, 'target', earlier)
  expect(await readFile(a, 'utf8')).toBe(full)
  await plan.apply()
  expect(await readFile(a, 'utf8')).toBe(first)
  expect(await Bun.file(b).exists()).toBe(false)
  expect(await Bun.file(join(dir, 'agent-b.meta.json')).exists()).toBe(false)
  await plan.rollback()
  await plan.rollback()
  expect(await readFile(a, 'utf8')).toBe(full)
  expect(await Bun.file(b).exists()).toBe(true)
  expect(await Bun.file(join(dir, 'agent-b.meta.json')).exists()).toBe(true)
})

test('retains completed legacy calls and unrelated workflow directories, blocks stale writer changes', async () => {
  const a = join(dir, 'agent-a.jsonl')
  const legacy = line({ type: 'user', timestamp: '2026-12-15T00:00:00Z', uuid: 'old' })
  await writeFile(a, legacy)
  await writeFile(join(dir, 'agent-a.meta.json'), JSON.stringify({ toolUseId: 'one', agentType: 'general' }))
  await mkdir(join(dir, 'workflow'))
  await writeFile(join(dir, 'workflow', 'agent-ignored.jsonl'), 'not an agent')
  const b = join(dir, 'agent-b.jsonl')
  await writeFile(b, line(row('target', 'future')))
  const plan = await prepareSubagentRewind(file, 'target', [...earlier, {
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'one', content: 'done' }] },
  }])
  await writeFile(b, 'newer')
  await expect(plan.apply()).rejects.toThrow()
  await plan.rollback()
  expect(await readFile(b, 'utf8')).toBe('newer')
  expect(await readFile(a, 'utf8')).toBe(legacy)
  expect(await readdir(join(dir, 'workflow'))).toEqual(['agent-ignored.jsonl'])
})

test('commit keeps only the active prefix and marks interrupted agents read-only', async () => {
  const path = join(dir, 'agent-cross.jsonl')
  await writeFile(path, line(row('before', 'keep')) + line(row('target', 'remove')))
  const plan = await prepareSubagentRewind(file, 'target', earlier)
  await plan.apply(); await plan.commit()
  expect(await readFile(path, 'utf8')).toBe(line(row('before', 'keep')))
  expect(JSON.parse(await readFile(join(dir, 'agent-cross.meta.json'), 'utf8')).historyMode).toBe('interrupted')
})

test('quarantines unverified legacy history and does not revive a waiting child with no new output', async () => {
  const old = join(dir, 'agent-unlinked.jsonl')
  await writeFile(old, line({ type: 'assistant', timestamp: '2026-12-15T00:00:00Z', uuid: 'orphan' }))
  const meta = join(dir, 'agent-running.meta.json')
  await writeFile(meta, JSON.stringify({ agentType: 'general', toolUseId: 'one', extension: 42 }))
  const plan = await prepareSubagentRewind(file, 'target', earlier)
  await plan.apply(); await plan.commit()
  expect(JSON.parse(await readFile(meta, 'utf8'))).toMatchObject({ historyMode: 'interrupted', extension: 42 })
  expect(await Bun.file(old).exists()).toBe(false)
  const backup = (await readdir(dir)).find(name => name.endsWith('-agent-unlinked.jsonl.bak'))
  expect(await readFile(join(dir, backup!), 'utf8')).toContain('orphan')
})

test('rewind recounts only surviving child compression boundaries and removes future summaries', async () => {
  const history = join(dir, 'agent-compact.jsonl')
  const metadata = join(dir, 'agent-compact.meta.json')
  const boundary = (turn: string) => line({
    type: 'system', subtype: 'compact_boundary', uuid: turn + '-boundary', ccHahaRootTurn: turn,
  })
  const summary = (turn: string) => line({
    type: 'user', isCompactSummary: true, uuid: turn + '-summary', ccHahaRootTurn: turn,
    message: { role: 'user', content: turn + '-summary' },
  })
  const prefix = boundary('before') + summary('before') + line(row('before', 'kept'))
  await writeFile(history, prefix + boundary('target') + summary('target'))
  await writeFile(metadata, JSON.stringify({
    toolUseId: 'one', historyMode: 'structured', compactCount: 2, provider: 'fake',
  }))
  const plan = await prepareSubagentRewind(file, 'target', earlier)
  await plan.apply()
  await plan.commit()
  expect(await readFile(history, 'utf8')).toBe(prefix)
  expect(JSON.parse(await readFile(metadata, 'utf8'))).toMatchObject({
    toolUseId: 'one', historyMode: 'interrupted', compactCount: 1, provider: 'fake',
  })
})
