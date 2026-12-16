import { afterEach, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId } from '../bootstrap/state.js'
import { TaskUpdateTool } from '../tools/TaskUpdateTool/TaskUpdateTool.js'
import { createAttachmentMessage, getTaskReminderAttachments } from './attachments.js'
import { createAssistantMessage, createUserMessage, normalizeAttachmentForAPI } from './messages.js'
import { maskRewoundTasks } from './taskRewind.js'
import { createTask, updateTask } from './tasks.js'
import { queryModelWithoutStreaming } from '../services/api/claude.js'
import { asSystemPrompt } from './systemPromptType.js'
import { getEmptyToolPermissionContext } from '../Tool.js'
import { enableConfigs } from './config.js'

const previous = { ...process.env }
let dir = ''
afterEach(async () => {
  for (const key of ['NODE_ENV', 'USER_TYPE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ENABLE_TASKS', 'CLAUDE_CODE_TASK_LIST_ID', 'CLAUDE_CODE_TEAM_NAME', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  if (dir) await rm(dir, { recursive: true, force: true })
})

it('reminds about a uniquely created task continued in progress, not a lone completion', async () => {
  dir = await mkdtemp(join(tmpdir(), 'task-reminder-continuation-'))
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.CLAUDE_CODE_ENABLE_TASKS = '1'
  process.env.USER_TYPE = 'external'
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TEAM_NAME
  const list = getSessionId()
  const id = await createTask(list, { subject: 'CONTINUED_MARKER', description: '', blocks: [], blockedBy: [], status: 'pending' }, 'old-create')
  await updateTask(list, id, { status: 'in_progress' })
  const old = [
    { type: 'user', message: { content: 'old request' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'old-create', name: 'TaskCreate' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'old-create', content: `Task #${id} created successfully: CONTINUED_MARKER` }] } },
    { type: 'user', message: { content: 'continue work' } },
  ]
  const context = { options: { tools: [TaskUpdateTool] } } as never
  const tail = Array.from({ length: 10 }, () => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }))
  const update = (status: string) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'current-update', name: 'TaskUpdate', input: { taskId: id, status } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'current-update', content: `Updated task #${id} status` }] } },
  ]
  const active = await getTaskReminderAttachments([...old, ...update('in_progress'), ...tail] as never, context)
  expect(JSON.stringify(active)).toContain('CONTINUED_MARKER')
  expect(await getTaskReminderAttachments([...old, ...update('completed'), ...tail] as never, context)).toEqual([])
})

it('keeps shared-list reminders available without claiming them for a private session', async () => {
  dir = await mkdtemp(join(tmpdir(), 'shared-task-reminder-'))
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.CLAUDE_CODE_ENABLE_TASKS = '1'
  process.env.CLAUDE_CODE_TASK_LIST_ID = 'shared-list'
  process.env.USER_TYPE = 'external'
  delete process.env.CLAUDE_CODE_TEAM_NAME
  await createTask('shared-list', { subject: 'SHARED_MARKER', description: '', blocks: [], blockedBy: [], status: 'pending' }, 'shared-create')
  const turns = Array.from({ length: 10 }, () => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }))
  const reminder = await getTaskReminderAttachments(turns as never, { options: { tools: [TaskUpdateTool] } } as never)
  expect(JSON.stringify(reminder)).toContain('SHARED_MARKER')
})

it('builds a reminder from visible unfinished tasks and excludes discarded and internal markers', async () => {
  dir = await mkdtemp(join(tmpdir(), 'task-reminder-'))
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.USER_TYPE = 'external'
  process.env.CLAUDE_CODE_ENABLE_TASKS = '1'
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TEAM_NAME
  const list = getSessionId()
  const base = { description: '', blocks: [], blockedBy: [], status: 'pending' as const }
  await createTask(list, { ...base, subject: 'VALID_MARKER' }, 'valid')
  await createTask(list, { ...base, subject: 'REWOUND_MARKER' }, 'removed')
  await createTask(list, { ...base, subject: 'INTERNAL_MARKER', metadata: { _internal: true } }, 'internal')
  await createTask(list, { ...base, subject: 'DONE_MARKER', status: 'completed' }, 'done')
  await createTask(list, { ...base, subject: 'UNKNOWN_MARKER' })
  await createTask(list, { ...base, subject: 'OLD_MARKER' }, 'old-tool')
  await maskRewoundTasks(dir, list, ['removed'])
  const context = { options: { tools: [TaskUpdateTool] } } as never
  const prefix = [
    { type: 'user', message: { content: 'current request' } },
    { type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'TaskCreate', id: 'valid' },
      { type: 'tool_use', name: 'TaskCreate', id: 'removed' },
      { type: 'tool_use', name: 'TaskCreate', id: 'internal' },
      { type: 'tool_use', name: 'TaskCreate', id: 'done' },
    ] } },
  ]
  const turns = [...prefix, ...Array.from({ length: 10 }, () => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }))]
  const reminders = await getTaskReminderAttachments(turns as never, context)
  expect(reminders).toHaveLength(1)
  const messages = normalizeAttachmentForAPI(reminders[0]!, 'en')
  const requestContent = JSON.stringify(messages)
  expect(requestContent).toContain('VALID_MARKER')
  expect(requestContent).not.toContain('REWOUND_MARKER')
  expect(requestContent).not.toContain('INTERNAL_MARKER')
  expect(requestContent).not.toContain('DONE_MARKER')
  expect(requestContent).not.toContain('UNKNOWN_MARKER')
  expect(requestContent).not.toContain('OLD_MARKER')
  expect(await getTaskReminderAttachments(turns.slice(0, -1) as never, context)).toEqual([])
  expect(await getTaskReminderAttachments(turns as never, { options: { tools: [] } } as never)).toEqual([])
  const recentReminder = [...turns, { type: 'attachment', attachment: { type: 'task_reminder' } }, ...turns.slice(-9)]
  expect(await getTaskReminderAttachments(recentReminder as never, context)).toEqual([])
  const recentWrite = [...turns, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TaskUpdate' }] } }, ...turns.slice(-9)]
  expect(await getTaskReminderAttachments(recentWrite as never, context)).toEqual([])
  const nextTurn = [...turns, { type: 'user', message: { content: 'unrelated next request' } }, ...turns.slice(-10)]
  expect(await getTaskReminderAttachments(nextTurn as never, context)).toEqual([])
  const reusedToolId = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TaskCreate', id: 'valid' }] } },
    ...turns,
  ]
  expect(await getTaskReminderAttachments(reusedToolId as never, context)).toEqual([])

  let received = ''
  const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    received = await request.text()
    return new Response([
      event('message_start', { type: 'message_start', message: { id: 'test', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
      event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
      event('content_block_stop', { type: 'content_block_stop', index: 0 }),
      event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
      event('message_stop', { type: 'message_stop' }),
    ].join(''), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const globalState = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globalState.MACRO
  try {
    const delayedId = await createTask(list, { ...base, subject: 'DELAYED_MARKER' }, 'delayed')
    const currentMessages = [
      createUserMessage({ content: 'current request' }),
      createAssistantMessage({ content: [
        { type: 'tool_use', id: 'valid', name: 'TaskCreate', input: {} },
        { type: 'tool_use', id: 'delayed', name: 'TaskCreate', input: {} },
      ] as never }),
      createUserMessage({ content: [
        { type: 'tool_result', tool_use_id: 'valid', content: 'created' },
        { type: 'tool_result', tool_use_id: 'delayed', content: `Task #${delayedId} created successfully` },
      ] }),
      ...Array.from({ length: 10 }, () => createAssistantMessage({ content: 'ok' })),
    ]
    const delayedReminder = await getTaskReminderAttachments(currentMessages, context)
    expect(JSON.stringify(delayedReminder)).toContain('DELAYED_MARKER')
    await maskRewoundTasks(dir, list, ['delayed'])
    globalState.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`
    process.env.ANTHROPIC_API_KEY = 'loopback-test-key'
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.CLAUDE_CODE_USE_BEDROCK
    delete process.env.CLAUDE_CODE_USE_VERTEX
    delete process.env.CLAUDE_CODE_USE_FOUNDRY
    process.env.ANTHROPIC_MODEL = 'test'
    enableConfigs()
    const response = await queryModelWithoutStreaming({ messages: [...currentMessages, createAttachmentMessage(delayedReminder[0]!)], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [TaskUpdateTool], signal: new AbortController().signal,
      options: { model: 'test', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], enablePromptCaching: false, getToolPermissionContext: async () => getEmptyToolPermissionContext() } })
    expect({ received: Boolean(received), response: response.message.content }).toMatchObject({ received: true })
    expect(received).toContain('VALID_MARKER')
    expect(received).not.toContain('REWOUND_MARKER')
    expect(received).not.toContain('INTERNAL_MARKER')
    expect(received).not.toContain('UNKNOWN_MARKER')
    expect(received).not.toContain('OLD_MARKER')
    expect(received).not.toContain('DELAYED_MARKER')
  } finally {
    if (oldMacro === undefined) delete globalState.MACRO
    else globalState.MACRO = oldMacro
    server.stop(true)
  }
})
