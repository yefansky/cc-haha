import { afterEach, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId } from '../bootstrap/state.js'
import { blockTask, createTask, getTasksDir, listTasksForReminder, updateTask, withRecordedTaskMutation } from './tasks.js'
import { TaskCreateTool } from '../tools/TaskCreateTool/TaskCreateTool.js'
import { TaskUpdateTool } from '../tools/TaskUpdateTool/TaskUpdateTool.js'
import type { ToolUseContext } from '../Tool.js'

const savedConfig = process.env.CLAUDE_CONFIG_DIR
const savedList = process.env.CLAUDE_CODE_TASK_LIST_ID
const savedTeam = process.env.CLAUDE_CODE_TEAM_NAME
let config = ''
afterEach(async () => {
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedConfig
  if (savedList === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
  else process.env.CLAUDE_CODE_TASK_LIST_ID = savedList
  if (savedTeam === undefined) delete process.env.CLAUDE_CODE_TEAM_NAME
  else process.env.CLAUDE_CODE_TEAM_NAME = savedTeam
  if (config) await rm(config, { recursive: true, force: true })
})

it('records the actual task file before and after a runtime update', async () => {
  config = await mkdtemp(join(tmpdir(), 'runtime-task-ledger-'))
  process.env.CLAUDE_CONFIG_DIR = config
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TEAM_NAME
  const list = getSessionId()
  const id = await createTask(list, { subject: 'test', description: '', status: 'pending', blocks: [], blockedBy: [] }, 'create:0')
  await withRecordedTaskMutation(list, 'Agent:0/abc/TaskUpdate:0', () => updateTask(list, id, { status: 'completed' }))
  const ledger = JSON.parse(await readFile(join(getTasksDir(list), '.rewind-ledger'), 'utf8'))
  const entry = ledger.entries.find((item: { toolUseId: string }) => item.toolUseId === 'Agent:0/abc/TaskUpdate:0')
  const change = entry.changes[0]
  expect(entry.toolUseId).toBe('Agent:0/abc/TaskUpdate:0')
  expect(JSON.parse(change.before).status).toBe('pending')
  expect(JSON.parse(change.after).status).toBe('completed')
})

it('records real TaskCreate and TaskUpdate tool calls using their invocation IDs', async () => {
  config = await mkdtemp(join(tmpdir(), 'runtime-task-tools-'))
  process.env.CLAUDE_CONFIG_DIR = config
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TEAM_NAME
  const context = {
    toolUseId: 'create:1',
    setAppState: () => {},
    getAppState: () => ({ toolPermissionContext: { mode: 'default' } }),
    abortController: new AbortController(),
    options: { tools: [], commands: [], agentDefinitions: { activeAgents: [] } },
  } as unknown as ToolUseContext
  const created = await TaskCreateTool.call({ subject: 'task', description: 'body' }, context)
  const id = created.data.task.id
  await TaskUpdateTool.call({ taskId: id, status: 'completed' }, { ...context, toolUseId: 'update:1' })
  const ledger = JSON.parse(await readFile(join(getTasksDir(getSessionId()), '.rewind-ledger'), 'utf8'))
  expect(ledger.entries.map((entry: { toolUseId: string }) => entry.toolUseId)).toEqual(['create:1', 'update:1'])
  expect(JSON.parse(ledger.entries[1].changes[0].after).status).toBe('completed')
})

it('keeps task creation identity when independent tasks gain dependencies', async () => {
  config = await mkdtemp(join(tmpdir(), 'runtime-task-dependencies-'))
  process.env.CLAUDE_CONFIG_DIR = config
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TEAM_NAME
  const list = getSessionId()
  const base = { description: '', status: 'pending' as const, blocks: [], blockedBy: [] }
  const first = await createTask(list, { ...base, subject: 'first' }, 'first-create')
  const second = await createTask(list, { ...base, subject: 'second' }, 'second-create')
  await withRecordedTaskMutation(list, 'dependency-update', () => blockTask(list, first, second))
  expect((await listTasksForReminder(list, new Set(['first-create', 'second-create']))).map(item => item.id)).toEqual([first, second])
})
