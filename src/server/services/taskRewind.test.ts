import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId } from '../../bootstrap/state.js'
import { createTask, getTask, getTaskPath, listTasks, updateTask } from '../../utils/tasks.js'
import { maskRewoundTasks } from '../../utils/taskRewind.js'
import { taskService } from './taskService.js'
import { SessionService } from './sessionService.js'

const saved = { ...process.env }
let config = ''
const list = getSessionId()
const task = { subject: 'draft', description: 'summary', blocks: [], blockedBy: [], status: 'pending' as const }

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
})
