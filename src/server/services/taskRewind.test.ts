import { afterEach, beforeEach, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId, switchSession } from '../../bootstrap/state.js'
import { TaskGetTool } from '../../tools/TaskGetTool/TaskGetTool.js'
import { TaskListTool } from '../../tools/TaskListTool/TaskListTool.js'
import { TaskUpdateTool } from '../../tools/TaskUpdateTool/TaskUpdateTool.js'
import { blockTask, createTask, deleteTask, getTask, getTaskPath, getTasksDir, listTasks, updateTask, withRecordedTaskMutation, withTaskListMutation } from '../../utils/tasks.js'
import { maskRewoundTasks, ownedTaskFile, planTaskLedgerRewind, prepareLegacyTaskIsolation, taskVersionHidden } from '../../utils/taskRewind.js'
import { prepareTaskLedgerRewind, recordTaskMutation, recoverTaskLedgerRewind } from '../../utils/taskLedger.js'
import { taskService } from './taskService.js'
import { SessionService } from './sessionService.js'

const saved = { ...process.env }
let config = ''
const list = getSessionId()
const task = { subject: 'draft', description: 'summary', blocks: [], blockedBy: [], status: 'pending' as const }

it('plans the inverse of updates, deletion, creation and both dependency endpoints', () => {
  const entries = [
    { toolUseId: 'update', changes: [{ id: '1', before: 'A pending', after: 'A done' }] },
    { toolUseId: 'delete', changes: [{ id: '2', before: 'B done', after: null }] },
    { toolUseId: 'create', changes: [{ id: '3', before: null, after: 'C pending' }] },
    { toolUseId: 'dependency', changes: [
      { id: '1', before: 'A done', after: 'A blocked by C' },
      { id: '3', before: 'C pending', after: 'C blocks A' },
    ] },
  ]
  const current = new Map([['1', 'A blocked by C'], ['3', 'C blocks A']])
  expect(planTaskLedgerRewind(current, entries, new Set(entries.map(entry => entry.toolUseId))))
    .toEqual(new Map([['1', 'A pending'], ['3', null], ['2', 'B done']]))
  expect(() => planTaskLedgerRewind(new Map([['1', 'external change'], ['3', 'C blocks A']]), entries, new Set(['dependency'])))
    .toThrow('Task list changed')
  expect(() => planTaskLedgerRewind(new Map([['1', 'v2']]), [
    { toolUseId: 'same', changes: [{ id: '1', before: 'v0', after: 'v1' }] },
    { toolUseId: 'same', changes: [{ id: '1', before: 'v1', after: 'v2' }] },
  ], new Set(['same']))).toThrow('Ambiguous task operation identity')
})

it('serializes task creation with a multi-file mutation on an independent list', async () => {
  let releaseGate!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const ready = new Promise<void>(resolve => { entered = resolve })
  const events: string[] = []
  const operation = withTaskListMutation(list, async () => {
    events.push('mutation-start')
    entered()
    await gate
    events.push('mutation-end')
  })
  await ready
  const create = createTask(list, task, 'concurrent').then(() => { events.push('created') })
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(events).toEqual(['mutation-start'])
  releaseGate()
  await Promise.all([operation, create])
  expect(events).toEqual(['mutation-start', 'mutation-end', 'created'])
})

it('waits for a list mutation before runtime and server readers observe tasks', async () => {
  const id = await createTask(list, task, 'create-call')
  let releaseGate!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const ready = new Promise<void>(resolve => { entered = resolve })
  const operation = withTaskListMutation(list, async () => {
    entered()
    await gate
    await updateTask(list, id, { status: 'completed' })
  })
  await ready
  let readsFinished = 0
  const runtimeRead = getTask(list, id).then(value => { readsFinished++; return value })
  const serverRead = taskService.getTask(list, id).then(value => { readsFinished++; return value })
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(readsFinished).toBe(0)
  releaseGate()
  await operation
  expect((await runtimeRead)?.status).toBe('completed')
  expect((await serverRead)?.status).toBe('completed')
})

it('records the before and after versions for a multi-file task operation', async () => {
  const dir = join(config, 'ledger-test')
  await mkdir(dir)
  await writeFile(join(dir, '1.json'), 'before')
  await recordTaskMutation(dir, 'update-tool', async () => {
    await writeFile(join(dir, '1.json'), 'after')
    await writeFile(join(dir, '2.json'), 'new')
  })
  const ledger = JSON.parse(await readFile(join(dir, '.rewind-ledger'), 'utf8'))
  expect(ledger.pending).toBeUndefined()
  expect(ledger.entries).toEqual([{ toolUseId: 'update-tool', changes: [
    { id: '1', before: 'before', after: 'after' },
    { id: '2', before: null, after: 'new' },
  ] }])
})

it('records a real task update under its tool identity', async () => {
  const id = await createTask(list, task, 'create-call')
  await withRecordedTaskMutation(list, 'Agent:0/abc123/Read:0', () => updateTask(list, id, { status: 'completed' }))
  const ledger = JSON.parse(await readFile(join(getTasksDir(list), '.rewind-ledger'), 'utf8'))
  expect(ledger.entries).toHaveLength(2)
  expect(ledger.entries[1].toolUseId).toBe('Agent:0/abc123/Read:0')
  expect(JSON.parse(ledger.entries[1].changes[0].before).status).toBe('pending')
  expect(JSON.parse(ledger.entries[1].changes[0].after).status).toBe('completed')
  await expect(prepareTaskLedgerRewind(getTasksDir(list), new Set(), new Set(['Agent:0/abc123/Read:0'])))
    .rejects.toThrow('Ambiguous task operation identity')
})

it('does not leave a creation event when a creation hook blocks and deletes its task', async () => {
  await expect(withRecordedTaskMutation(list, 'blocked-create', async () => {
    const id = await createTask(list, task, 'blocked-create')
    await deleteTask(list, id)
    throw new Error('hook blocked')
  })).rejects.toThrow('hook blocked')
  const ledger = JSON.parse(await readFile(join(getTasksDir(list), '.rewind-ledger'), 'utf8'))
  expect(ledger.pending).toBeUndefined()
  expect(ledger.entries).toEqual([])
  expect(await listTasks(list)).toEqual([])
})

it('does not follow a linked high water mark during creation', async () => {
  const dir = getTasksDir(list)
  await mkdir(dir, { recursive: true })
  const outside = join(config, 'outside-highwater')
  await writeFile(outside, '3')
  await link(outside, join(dir, '.highwatermark'))
  await expect(createTask(list, task, 'create-call')).rejects.toThrow('Unsafe task high water mark')
  expect(await readFile(outside, 'utf8')).toBe('3')
})

it('does not expose the intermediate ledger while a rewind is pending', async () => {
  const id = await createTask(list, task, 'create-call')
  await withRecordedTaskMutation(list, 'update-call', () => updateTask(list, id, { status: 'completed' }))
  const rewind = await prepareTaskLedgerRewind(getTasksDir(list), new Set(['update-call']))
  await rewind.apply()
  expect(await getTask(list, id)).toBeNull()
  expect(await taskService.getTask(list, id)).toBeNull()
  await rewind.rollback()
  expect((await getTask(list, id))?.status).toBe('completed')
})

it('clears an unchanged failed operation and preserves a partially changed one for recovery', async () => {
  const dir = join(config, 'ledger-failure')
  await mkdir(dir)
  await expect(recordTaskMutation(dir, 'failed', async () => { throw new Error('injected') })).rejects.toThrow('injected')
  await recordTaskMutation(dir, 'retry', async () => {})
  await expect(recordTaskMutation(dir, 'partial', async () => {
    await writeFile(join(dir, '1.json'), 'changed')
    throw new Error('injected partial failure')
  })).rejects.toThrow('injected partial failure')
  await expect(recordTaskMutation(dir, 'next', async () => {})).rejects.toThrow('recovery is required')
})

it('rejects hard-linked task files rather than copying their contents to the ledger', async () => {
  const dir = join(config, 'ledger-links')
  await mkdir(dir)
  const outside = join(config, 'outside')
  await writeFile(outside, 'private outside data')
  await link(outside, join(dir, '1.json'))
  await expect(recordTaskMutation(dir, 'update', async () => {})).rejects.toThrow('Unsafe task file')
})

it('keeps conversation readable while a failed task mutation remains isolated', async () => {
  const sessionId = crypto.randomUUID()
  const dir = join(config, 'tasks', sessionId)
  const project = join(config, 'projects', 'pending-mutation')
  await mkdir(dir, { recursive: true })
  await mkdir(project, { recursive: true })
  await expect(recordTaskMutation(dir, 'partial', async () => {
    await writeFile(join(dir, '1.json'), 'partial')
    throw new Error('interrupted')
  })).rejects.toThrow('interrupted')
  await writeFile(join(project, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'still visible' } }) + '\n')
  expect(await new SessionService().getSessionMessages(sessionId)).toHaveLength(1)
  expect(await taskService.getTasksForList(sessionId)).toEqual([])
})

it('does not create a lock outside the task root for a traversal list id', async () => {
  expect(await taskService.getTasksForList('../outside')).toEqual([])
})

beforeEach(async () => {
  config = await mkdtemp(join(tmpdir(), 'task-rewind-'))
  process.env.CLAUDE_CONFIG_DIR = config
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TEAM_NAME
})

afterEach(async () => {
  for (const key of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_TASK_LIST_ID', 'CLAUDE_CODE_TEAM_NAME']) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  await rm(config, { recursive: true, force: true })
})

it('isolates only owned discarded tasks in GET and runtime reads, without deleting or recycling IDs', async () => {
  const early = await createTask(list, task, 'earlier')
  const late = await createTask(list, task, 'later')
  await updateTask(list, late, { status: 'completed' })
  const file = getTaskPath(list, late)
  const savedFile = await readFile(file, 'utf8')
  const undo = await maskRewoundTasks(config, list, ['later'])
  expect((await listTasks(list)).map(t => t.id)).toEqual([early])
  expect(await getTask(list, late)).toBeNull()
  expect(await updateTask(list, late, { status: 'pending' })).toBeNull()
  expect(await deleteTask(list, late)).toBe(false)
  expect(await taskService.getTask(list, late)).toBeNull()
  expect((await taskService.listTasks()).map(t => t.id)).toEqual([early])
  expect(await readFile(file, 'utf8')).toBe(savedFile)
  expect(Number(await createTask(list, task, 'new'))).toBeGreaterThan(Number(late))
  await undo()
  expect((await getTask(list, late))?.status).toBe('completed')
  expect((await taskService.getTask(list, late))?.status).toBe('completed')
})

it('never masks external edits, team ownership, shared lists or unstamped tasks', async () => {
  const external = await createTask(list, task, 'later')
  const owned = await createTask(list, { ...task, owner: 'elsewhere' }, 'later')
  const legacy = await createTask(list, task)
  process.env.CLAUDE_CODE_TASK_LIST_ID = list
  const shared = await createTask(list, task, 'later')
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  const file = getTaskPath(list, external)
  const original = await readFile(file, 'utf8')
  await maskRewoundTasks(config, list, ['later'])
  expect(await getTask(list, external)).toBeNull()
  await writeFile(file, original.replace('draft', 'changed externally'))
  for (const id of [external, owned, legacy, shared]) {
    expect(await taskService.getTask(list, id)).not.toBeNull()
    expect(await getTask(list, id)).not.toBeNull()
  }
})

it('refuses legacy masking when surviving dependency edges have not been restored', async () => {
  const first = await createTask(list, task, 'removed-create')
  const second = await createTask(list, task, 'kept-create')
  await blockTask(list, first, second)
  await expect(maskRewoundTasks(config, list, ['removed-create'])).rejects.toThrow('dependencies are not restored')
  expect((await getTask(list, first))?.blocks).toEqual([second])
  expect((await getTask(list, second))?.blockedBy).toEqual([first])
})

it('cuts the owned task through the real transcript mutation', async () => {
  const taskId = await createTask(list, task, 'task-tool')
  const dir = join(config, 'projects', 'isolated')
  await mkdir(dir, { recursive: true })
  const userId = crypto.randomUUID()
  const entries = [
    { type: 'user', uuid: userId, message: { role: 'user', content: 'new task' } },
    { type: 'assistant', uuid: crypto.randomUUID(), parentUuid: userId, message: {
      role: 'assistant', content: [{ type: 'tool_use', name: 'TaskCreate', id: 'task-tool', input: task }],
    } },
  ]
  await writeFile(join(dir, list + '.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n')
  const removed = await new SessionService().trimSessionMessagesFrom(list, userId)
  expect(removed.removedToolUseIds).toEqual(['task-tool'])
  expect(await taskService.getTask(list, taskId)).toBeNull()
  expect(await listTasks(list)).toEqual([])
  expect(Number(await createTask(list, task, 'after-cut'))).toBeGreaterThan(Number(taskId))
})

it('isolates a legacy update and newly created tasks without changing their original files', async () => {
  const sessionId = crypto.randomUUID()
  const dir = join(config, 'tasks', sessionId)
  const project = join(config, 'projects', 'legacy-update')
  await mkdir(dir, { recursive: true })
  await mkdir(project, { recursive: true })
  const userId = crypto.randomUUID()
  const transcript = join(project, `${sessionId}.jsonl`)
  const original = [
    { type: 'user', uuid: userId, message: { role: 'user', content: 'change old task' } },
    { type: 'assistant', uuid: crypto.randomUUID(), parentUuid: userId, message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'legacy-update', name: 'TaskUpdate', input: { taskId: '19', status: 'completed' } },
      { type: 'tool_use', id: 'create-20', name: 'TaskCreate', input: { subject: 'new 20' } },
      { type: 'tool_use', id: 'update-20', name: 'TaskUpdate', input: { taskId: '20', status: 'in_progress' } },
      { type: 'tool_use', id: 'create-21', name: 'TaskCreate', input: { subject: 'new 21' } },
      { type: 'tool_use', id: 'update-21', name: 'TaskUpdate', input: { taskId: '21', status: 'in_progress' } },
      { type: 'tool_use', id: 'create-22', name: 'TaskCreate', input: { subject: 'legacy created only' } },
    ] } },
    { type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'create-22', content: 'Task #22 created successfully: legacy created only' },
    ] } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n'
  await writeFile(transcript, original)
  const file = join(dir, '19.json')
  const future = JSON.stringify({ id: '19', ...task, status: 'completed' })
  await writeFile(file, future)
  for (const id of ['20', '21']) await writeFile(join(dir, `${id}.json`), JSON.stringify(ownedTaskFile({ id, ...task }, sessionId, `create-${id}`)))
  const legacyCreated = JSON.stringify({ id: '22', ...task })
  await writeFile(join(dir, '22.json'), legacyCreated)
  await new SessionService().trimSessionMessagesFrom(sessionId, userId)
  expect(await readFile(transcript, 'utf8')).not.toBe(original)
  expect(await readFile(file, 'utf8')).toBe(future)
  expect(await taskVersionHidden(dir, sessionId, JSON.parse(future), { raw: future, sessionOwned: true })).toBe(true)
  expect(await taskVersionHidden(dir, sessionId, JSON.parse(future), { raw: future, sessionOwned: false })).toBe(false)
  expect(await taskVersionHidden(dir, sessionId, JSON.parse(legacyCreated), { raw: legacyCreated, sessionOwned: true })).toBe(true)
  expect(await taskService.getTask(sessionId, '19', sessionId)).toBeNull()
  expect(await taskService.getTask(sessionId, '19')).not.toBeNull()
  expect(await taskService.getTask(sessionId, '20')).toBeNull()
  expect(await taskService.getTask(sessionId, '21')).toBeNull()
  const originalSession = getSessionId()
  switchSession(sessionId as never)
  try {
    expect((await TaskListTool.call()).data.tasks.map(task => task.id)).not.toContain('19')
    expect((await TaskGetTool.call({ taskId: '19' })).data.task).toBeNull()
    const context = { toolUseId: 'post-cut-write', setAppState: () => {} } as never
    expect((await TaskUpdateTool.call({ taskId: '19', status: 'pending' }, context)).data.success).toBe(false)
    expect(await deleteTask(sessionId, '19')).toBe(false)
    expect(await readFile(file, 'utf8')).toBe(future)
    process.env.CLAUDE_CODE_TASK_LIST_ID = sessionId
    expect((await TaskGetTool.call({ taskId: '19' })).data.task?.id).toBe('19')
    delete process.env.CLAUDE_CODE_TASK_LIST_ID
  } finally { switchSession(originalSession) }
})

it('does not alter a separate shared list when no session-owned task directory exists', async () => {
  const sessionId = crypto.randomUUID()
  const shared = join(config, 'tasks', 'shared-list')
  const project = join(config, 'projects', 'shared-cut')
  await mkdir(shared, { recursive: true })
  await mkdir(project, { recursive: true })
  const file = join(shared, '19.json')
  const content = JSON.stringify({ id: '19', ...task, status: 'completed' })
  await writeFile(file, content)
  const userId = crypto.randomUUID()
  const entries = [
    { type: 'user', uuid: userId, message: { role: 'user', content: 'shared work' } },
    { type: 'assistant', uuid: crypto.randomUUID(), parentUuid: userId, message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'shared-update', name: 'TaskUpdate', input: { taskId: '19', status: 'completed' } },
    ] } },
  ]
  await writeFile(join(project, `${sessionId}.jsonl`), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  await new SessionService().trimSessionMessagesFrom(sessionId, userId)
  expect(await readFile(file, 'utf8')).toBe(content)
})

it('restores recorded task versions through a server cut for another session ID', async () => {
  const sessionId = crypto.randomUUID()
  const taskDir = join(config, 'tasks', sessionId)
  await mkdir(taskDir, { recursive: true })
  await writeFile(join(taskDir, '.lock'), '')
  const initial = JSON.stringify({ id: '1', ...task })
  const initialB = JSON.stringify({ id: '2', ...task, status: 'completed' })
  await writeFile(join(taskDir, '1.json'), initial)
  await writeFile(join(taskDir, '2.json'), initialB)
  await recordTaskMutation(taskDir, 'update-call', async () => {
    await writeFile(join(taskDir, '1.json'), JSON.stringify({ id: '1', ...task, status: 'completed' }))
  })
  await recordTaskMutation(taskDir, 'delete-call', async () => { await rm(join(taskDir, '2.json')) })
  await recordTaskMutation(taskDir, 'create-call', async () => {
    await writeFile(join(taskDir, '3.json'), JSON.stringify({ id: '3', ...task }))
  })
  await recordTaskMutation(taskDir, 'dependency-call', async () => {
    await writeFile(join(taskDir, '1.json'), JSON.stringify({ id: '1', ...task, status: 'completed', blockedBy: ['3'] }))
    await writeFile(join(taskDir, '3.json'), JSON.stringify({ id: '3', ...task, blocks: ['1'] }))
  })
  const project = join(config, 'projects', 'server-other-session')
  await mkdir(project, { recursive: true })
  const userId = crypto.randomUUID()
  const entries = [
    { type: 'user', uuid: userId, message: { role: 'user', content: 'change task' } },
    { type: 'assistant', uuid: crypto.randomUUID(), parentUuid: userId, message: {
      role: 'assistant', content: [
        { type: 'tool_use', name: 'TaskUpdate', id: 'update-call', input: { taskId: '1', status: 'completed' } },
        { type: 'tool_use', name: 'TaskUpdate', id: 'delete-call', input: { taskId: '2', status: 'deleted' } },
        { type: 'tool_use', name: 'TaskCreate', id: 'create-call', input: task },
        { type: 'tool_use', name: 'TaskUpdate', id: 'dependency-call', input: { taskId: '1', addBlockedBy: ['3'] } },
      ],
    } },
  ]
  await writeFile(join(project, `${sessionId}.jsonl`), entries.map(e => JSON.stringify(e)).join('\n') + '\n')
  await new SessionService().trimSessionMessagesFrom(sessionId, userId)
  expect(await readFile(join(taskDir, '1.json'), 'utf8')).toBe(initial)
  expect(await readFile(join(taskDir, '2.json'), 'utf8')).toBe(initialB)
  await expect(readFile(join(taskDir, '3.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each([false, true])('recovers an interrupted cut according to the transcript on disk (published=%s)', async published => {
  const sessionId = crypto.randomUUID()
  const dir = join(config, 'tasks', sessionId)
  const project = join(config, 'projects', 'recovery')
  await mkdir(dir, { recursive: true })
  await mkdir(project, { recursive: true })
  await writeFile(join(dir, '.lock'), '')
  await writeFile(join(dir, '1.json'), 'before')
  await recordTaskMutation(dir, 'update', () => writeFile(join(dir, '1.json'), 'after'))
  const user = JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'old' } }) + '\n'
  const cut = JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'new' } }) + '\n'
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const transcript = join(project, `${sessionId}.jsonl`)
  await writeFile(transcript, published ? cut : user)
  const operation = await prepareTaskLedgerRewind(dir, new Set(['update']), new Set(), { before: digest(user), after: digest(cut) })
  await operation.apply()
  await new SessionService().getSessionMessages(sessionId)
  expect(await readFile(join(dir, '1.json'), 'utf8')).toBe(published ? 'before' : 'after')
  const ledger = JSON.parse(await readFile(join(dir, '.rewind-ledger'), 'utf8'))
  expect(ledger.pending).toBeUndefined()
  expect(ledger.entries).toHaveLength(published ? 0 : 1)
})

it.each([false, true])('recovers only this cut’s legacy marker after interruption (published=%s)', async published => {
  const sessionId = crypto.randomUUID()
  const dir = join(config, 'tasks', sessionId)
  const project = join(config, 'projects', 'legacy-marker-recovery')
  await mkdir(dir, { recursive: true })
  await mkdir(project, { recursive: true })
  await writeFile(join(dir, '.lock'), '')
  const oldRaw = JSON.stringify({ id: '18', ...task })
  const targetRaw = JSON.stringify({ id: '19', ...task, status: 'completed' })
  await writeFile(join(dir, '18.json'), oldRaw)
  await writeFile(join(dir, '19.json'), targetRaw)
  const oldMarker = await prepareLegacyTaskIsolation(config, sessionId, [{ toolUseId: 'older', taskId: '18' }], new Set(), new Set())
  await oldMarker.apply()
  const user = JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'before' } }) + '\n'
  const cut = JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: 'after' } }) + '\n'
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  await writeFile(join(project, `${sessionId}.jsonl`), published ? cut : user)
  const ledger = await prepareTaskLedgerRewind(dir, new Set(['update']), new Set(), { before: digest(user), after: digest(cut) })
  await ledger.apply()
  const current = await prepareLegacyTaskIsolation(config, sessionId, [{ toolUseId: 'update', taskId: '19' }], ledger.recordedToolIds, new Set(['update']))
  await ledger.prepareLegacyMarkers(current.markers)
  await current.apply()
  await new SessionService().getSessionMessages(sessionId)
  expect(await taskVersionHidden(dir, sessionId, JSON.parse(targetRaw), { raw: targetRaw, sessionOwned: true })).toBe(published)
  expect(await taskVersionHidden(dir, sessionId, JSON.parse(oldRaw), { raw: oldRaw, sessionOwned: true })).toBe(true)
  expect(await readFile(join(dir, '19.json'), 'utf8')).toBe(targetRaw)
})

it('never deletes a legacy marker whose ownership token changed during recovery', async () => {
  const sessionId = crypto.randomUUID()
  const dir = join(config, 'tasks', sessionId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '19.json'), JSON.stringify({ id: '19', ...task }))
  const ledger = await prepareTaskLedgerRewind(dir, new Set(['update']), new Set(), { before: 'before-hash', after: 'after-hash' })
  const marker = await prepareLegacyTaskIsolation(config, sessionId, [{ toolUseId: 'update', taskId: '19' }], ledger.recordedToolIds, new Set(['update']))
  await ledger.prepareLegacyMarkers(marker.markers)
  await marker.apply()
  const markerPath = join(dir, marker.markers[0]!.name)
  await writeFile(markerPath, 'another-owner')
  await expect(recoverTaskLedgerRewind(dir, 'before-hash')).rejects.toThrow('marker changed')
  expect(await readFile(markerPath, 'utf8')).toBe('another-owner')
})
