import { describe, expect, it } from 'vitest'
import {
  buildSessionActivityModel,
  getVisibleActivitySections,
  hasVisibleSessionActivity,
} from './sessionActivityModel'
import { createBackgroundTaskDismissKey } from '../../lib/backgroundTasks'
import type { BackgroundAgentTask, AgentTaskNotification, UIMessage } from '../../types/chat'
import type { CLITask } from '../../types/cliTask'

const task = (overrides: Partial<CLITask>): CLITask => ({
  id: 'task-1',
  subject: 'Write tests',
  description: '',
  status: 'pending',
  blocks: [],
  blockedBy: [],
  taskListId: 'session-1',
  ...overrides,
})

const background = (overrides: Partial<BackgroundAgentTask>): BackgroundAgentTask => ({
  taskId: 'bg-1',
  toolUseId: 'tool-1',
  status: 'running',
  description: 'Explore code',
  taskType: 'local_agent',
  startedAt: 1000,
  updatedAt: 2000,
  ...overrides,
})

const notification = (overrides: Partial<AgentTaskNotification>): AgentTaskNotification => ({
  taskId: 'agent-task-1',
  toolUseId: 'tool-1',
  status: 'completed',
  summary: 'Done',
  timestamp: '2026-07-03T00:00:00.000Z',
  ...overrides,
})

const successfulTaskUpdateResult = (
  toolUseId: string,
  taskId: string,
  timestamp: number,
  updatedFields = 'status',
): Extract<UIMessage, { type: 'tool_result' }> => ({
  id: `${toolUseId}-result`,
  type: 'tool_result',
  toolUseId,
  content: `Updated task #${taskId} ${updatedFields}`,
  isError: false,
  timestamp,
})

const agentMessages: UIMessage[] = [
  {
    id: 'agent-tool-1',
    type: 'tool_use',
    toolName: 'Agent',
    toolUseId: 'agent-tool-1',
    input: { description: '审查代码结构' },
    timestamp: 1000,
  },
  {
    id: 'agent-result-1',
    type: 'tool_result',
    toolUseId: 'agent-tool-1',
    content: {
      status: 'completed',
      content: [
        { type: 'text', text: '# 审查报告\n\n没有阻塞问题。' },
        { type: 'text', text: 'agentId: child-1\n<usage>total_tokens: 42</usage>' },
      ],
    },
    isError: false,
    timestamp: 2000,
  },
  {
    id: 'agent-tool-2',
    type: 'tool_use',
    toolName: 'Agent',
    toolUseId: 'agent-tool-2',
    input: { description: '运行边界条件方案' },
    timestamp: 3000,
  },
  {
    id: 'agent-result-2',
    type: 'tool_result',
    toolUseId: 'agent-tool-2',
    content: "Agent type 'general' not found",
    isError: true,
    timestamp: 4000,
  },
]

describe('buildSessionActivityModel', () => {
  it('reports no visible activity for an empty model', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(hasVisibleSessionActivity(model)).toBe(false)
    expect(getVisibleActivitySections(model)).toEqual([])
    expect(model.badgeCount).toBe(0)
  })

  it('keeps completed TodoWrite historical tasks visible without badge attention', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [{
        id: 'todo-1',
        type: 'tool_use',
        toolName: 'TodoWrite',
        toolUseId: 'todo-1',
        input: {
          todos: [
            { content: '审查现有实现', status: 'completed' },
          ],
        },
        timestamp: 1000,
      }],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(hasVisibleSessionActivity(model)).toBe(true)
    expect(getVisibleActivitySections(model).map((section) => section.id)).toEqual(['tasks'])
    expect(model.badgeCount).toBe(0)
  })

  it('keeps completed Agent tool_use/tool_result rows visible without badge attention', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [agentMessages[0]!, agentMessages[1]!],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(hasVisibleSessionActivity(model)).toBe(true)
    expect(getVisibleActivitySections(model).map((section) => section.id)).toEqual(['subagents'])
    expect(model.badgeCount).toBe(0)
  })

  it('counts running and failed rows as visible while preserving badge attention semantics', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [
        task({ id: '1', subject: 'Implement', status: 'in_progress' }),
      ],
      completedAndDismissed: false,
      backgroundTasks: [
        background({ taskId: 'agent-1', toolUseId: 'tool-1', status: 'failed', taskType: 'local_agent' }),
        background({ taskId: 'bg-2', toolUseId: 'tool-2', status: 'running', taskType: 'local_bash' }),
      ],
      agentNotifications: [],
    })

    expect(hasVisibleSessionActivity(model)).toBe(true)
    expect(getVisibleActivitySections(model).map((section) => section.id)).toEqual([
      'tasks',
      'backgroundTasks',
      'subagents',
    ])
    expect(model.badgeCount).toBe(3)
  })

  it('counts running team members as badge attention', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
      teamMembers: [
        { agentId: 'security', role: 'Security reviewer', status: 'running' },
        { agentId: 'performance', role: 'Performance reviewer', status: 'completed' },
      ],
    })

    expect(hasVisibleSessionActivity(model)).toBe(true)
    expect(getVisibleActivitySections(model).map((section) => section.id)).toEqual(['team'])
    expect(model.badgeCount).toBe(1)
  })

  it('counts error team members as badge attention', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
      teamMembers: [
        { agentId: 'security', role: 'Security reviewer', status: 'error' },
      ],
    })

    expect(hasVisibleSessionActivity(model)).toBe(true)
    expect(getVisibleActivitySections(model).map((section) => section.id)).toEqual(['team'])
    expect(model.badgeCount).toBe(1)
  })

  it('does not count output-only rows as visible activity', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [
        notification({
          taskId: 'bg-bash-1',
          toolUseId: 'bash-tool-1',
          status: 'completed',
          summary: 'Task completed',
          outputFile: '/tmp/bg-test.log',
        }),
      ],
    })

    expect(model.sections.output.rows).toHaveLength(1)
    expect(hasVisibleSessionActivity(model)).toBe(false)
    expect(getVisibleActivitySections(model)).toEqual([])
    expect(model.badgeCount).toBe(0)
  })

  it('does not keep Activity visible for dismissed finished background tasks', () => {
    const dismissedTask = background({
      taskId: 'bg-1',
      toolUseId: 'tool-1',
      status: 'completed',
      taskType: 'local_bash',
      startedAt: 1000,
      description: 'Dismissed run',
    })

    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [dismissedTask],
      dismissedBackgroundTaskKeys: new Set([createBackgroundTaskDismissKey(dismissedTask)]),
      agentNotifications: [],
    })

    expect(model.sections.backgroundTasks.rows).toHaveLength(0)
    expect(hasVisibleSessionActivity(model)).toBe(false)
    expect(getVisibleActivitySections(model)).toEqual([])
    expect(model.badgeCount).toBe(0)
  })

  it('counts incomplete tasks and running agent rows for the badge', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [
        task({ id: '1', subject: 'Plan', status: 'completed' }),
        task({ id: '2', subject: 'Implement', status: 'in_progress' }),
      ],
      completedAndDismissed: false,
      backgroundTasks: [
        background({ taskId: 'agent-1', toolUseId: 'tool-1', status: 'running', taskType: 'local_agent' }),
        background({ taskId: 'bg-2', toolUseId: 'tool-2', status: 'completed', taskType: 'local_bash' }),
      ],
      agentNotifications: [],
    })

    expect(model.badgeCount).toBe(2)
    expect(model.sections.tasks.rows).toHaveLength(2)
    expect(model.sections.subagents.rows).toHaveLength(1)
    expect(model.sections.backgroundTasks.rows).toHaveLength(1)
  })

  it('deduplicates SubAgent rows by toolUseId and keeps notification metadata', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [
        background({ taskId: 'agent-1', toolUseId: 'tool-1', status: 'running', summary: 'Still working' }),
      ],
      agentNotifications: [
        notification({ taskId: 'agent-1', toolUseId: 'tool-1', status: 'completed', outputFile: '/tmp/out.md' }),
      ],
    })

    expect(model.sections.subagents.rows).toEqual([
      expect.objectContaining({
        id: 'tool-1',
        toolUseId: 'tool-1',
        status: 'completed',
        summary: 'Done',
        outputFile: '/tmp/out.md',
        openable: true,
      }),
    ])
    expect(model.sections.output.rows).toEqual([
      expect.objectContaining({ id: 'output-tool-1', label: '/tmp/out.md' }),
    ])
  })

  it('keeps rows without toolUseId readable but not openable', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [
        background({ taskId: 'agent-no-tool', toolUseId: undefined, status: 'failed', taskType: 'local_agent' }),
      ],
      agentNotifications: [],
    })

    expect(model.sections.subagents.rows).toEqual([
      expect.objectContaining({
        id: 'agent-no-tool',
        toolUseId: undefined,
        openable: false,
        status: 'failed',
      }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('upgrades a taskId-keyed SubAgent row when a notification provides toolUseId', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [
        background({
          taskId: 'agent-1',
          toolUseId: undefined,
          status: 'running',
          summary: 'Exploring',
          outputFile: '/tmp/background.md',
          usage: { totalTokens: 12 },
        }),
      ],
      agentNotifications: [
        notification({ taskId: 'agent-1', toolUseId: 'tool-1', status: 'completed', result: 'Finished' }),
      ],
    })

    expect(model.sections.subagents.rows).toEqual([
      expect.objectContaining({
        id: 'tool-1',
        toolUseId: 'tool-1',
        taskId: 'agent-1',
        status: 'completed',
        summary: 'Done',
        outputFile: '/tmp/background.md',
        usage: { totalTokens: 12 },
        openable: true,
      }),
    ])
  })

  it('adds Agent tool calls from session messages to the SubAgents section', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: agentMessages,
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.subagents.rows).toEqual([
      expect.objectContaining({
        id: 'agent-tool-1',
        label: '审查代码结构',
        status: 'completed',
        summary: '# 审查报告 没有阻塞问题。',
        openable: true,
      }),
      expect.objectContaining({
        id: 'agent-tool-2',
        label: '运行边界条件方案',
        status: 'failed',
        summary: "Agent type 'general' not found",
        openable: true,
      }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('restores task rows from the latest TodoWrite message', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [{
        id: 'todo-1',
        type: 'tool_use',
        toolName: 'TodoWrite',
        toolUseId: 'todo-1',
        input: {
          todos: [
            { content: '审查现有实现', status: 'completed' },
            { content: '补充边界测试', activeForm: '正在补充边界测试', status: 'in_progress' },
          ],
        },
        timestamp: 1000,
      }],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ label: '审查现有实现', status: 'completed' }),
      expect.objectContaining({ label: '补充边界测试', description: '正在补充边界测试', status: 'in_progress' }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('deduplicates repeated TodoWrite task rows from noisy session history', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [{
        id: 'todo-1',
        type: 'tool_use',
        toolName: 'TodoWrite',
        toolUseId: 'todo-1',
        input: {
          todos: [
            { content: 'Security review', status: 'pending' },
            { content: 'Security review', activeForm: 'Security teammate', status: 'pending' },
            { content: 'Security review', activeForm: 'Security teammate', status: 'pending' },
            { content: 'Performance review', activeForm: 'Performance teammate', status: 'in_progress' },
            { content: 'Performance review', activeForm: 'Performance teammate', status: 'completed' },
          ],
        },
        timestamp: 1000,
      }],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ label: 'Security review', description: 'Security teammate', status: 'pending' }),
      expect.objectContaining({ label: 'Performance review', description: 'Performance teammate', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('deduplicates repeated live task rows by title for compact activity display', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [
        task({ id: 'security-1', subject: 'Security review', description: 'Short', status: 'pending' }),
        task({ id: 'security-2', subject: 'Security review', description: 'Longer security review details', status: 'in_progress' }),
        task({ id: 'performance-1', subject: 'Performance review', status: 'completed' }),
      ],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({
        id: 'security-1',
        label: 'Security review',
        description: 'Longer security review details',
        status: 'in_progress',
      }),
      expect.objectContaining({ id: 'performance-1', label: 'Performance review', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('does not add task rows for cancelled and blocked creates', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        ...['first', 'cancelled', 'blocked'].map((subject, index) => ({ id: `call-${index}`, type: 'tool_use' as const, toolName: 'TaskCreate', toolUseId: `id-${index}`, input: { subject }, timestamp: 1000 + index })),
        { id: 'result-0', type: 'tool_result', toolUseId: 'id-0', content: 'Task #1 created successfully: first', isError: false, timestamp: 1010 },
        { id: 'result-1', type: 'tool_result', toolUseId: 'id-1', content: 'cancelled', isError: true, timestamp: 1011 },
        { id: 'result-2', type: 'tool_result', toolUseId: 'id-2', content: 'blocked', isError: true, timestamp: 1012 },
      ],
      tasks: [], completedAndDismissed: false, backgroundTasks: [], agentNotifications: [],
    })
    expect(model.sections.tasks.rows).toEqual([expect.objectContaining({ id: '1', label: 'first', status: 'pending' })])
  })

  it('keeps TodoWrite visible when a later TaskCreate failed', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        { id: 'todo', type: 'tool_use', toolName: 'TodoWrite', toolUseId: 'todo-call', input: { todos: [{ content: 'existing', status: 'pending', activeForm: 'existing' }] }, timestamp: 1 },
        { id: 'create', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'create-call', input: { subject: 'failed' }, timestamp: 2 },
        { id: 'result', type: 'tool_result', toolUseId: 'create-call', content: 'blocked', isError: true, timestamp: 3 },
      ],
      tasks: [], completedAndDismissed: false, backgroundTasks: [], agentNotifications: [],
    })
    expect(model.sections.tasks.rows).toEqual([expect.objectContaining({ label: 'existing', status: 'pending' })])
  })

  it('retains a pending create and uses the real id of a later successful create', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        { id: 'fail', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'fail-call', input: { subject: 'failed' }, timestamp: 1 },
        { id: 'fail-result', type: 'tool_result', toolUseId: 'fail-call', content: 'blocked', isError: true, timestamp: 2 },
        { id: 'success', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'success-call', input: { subject: 'actual' }, timestamp: 3 },
        { id: 'success-result', type: 'tool_result', toolUseId: 'success-call', content: 'Task #1 created successfully: actual', isError: false, timestamp: 4 },
        { id: 'pending', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'pending-call', input: { subject: 'pending' }, timestamp: 5 },
      ],
      tasks: [], completedAndDismissed: false, backgroundTasks: [], agentNotifications: [],
    })
    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', label: 'actual' }),
      expect.objectContaining({ id: '2', label: 'pending' }),
    ])
  })

  it('restores task rows from TaskCreate results and TaskUpdate messages', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: {
            subject: '审查现有订单汇总代码与测试',
            description: '审查 src/orders.mjs 和 tests/check.mjs',
          },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 审查现有订单汇总代码与测试',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-create-2',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-2',
          input: { subject: '补充边界测试' },
          timestamp: 1002,
        },
        {
          id: 'task-create-result-2',
          type: 'tool_result',
          toolUseId: 'task-create-call-2',
          content: 'Task #2 created successfully: 补充边界测试',
          isError: false,
          timestamp: 1003,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1004,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1005),
        {
          id: 'task-update-2',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-2',
          input: { taskId: '2', status: 'in_progress', activeForm: '正在补充边界测试' },
          timestamp: 1006,
        },
        successfulTaskUpdateResult('task-update-call-2', '2', 1007),
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({
        id: '1',
        label: '审查现有订单汇总代码与测试',
        description: '审查 src/orders.mjs 和 tests/check.mjs',
        status: 'completed',
      }),
      expect.objectContaining({
        id: '2',
        label: '补充边界测试',
        description: '正在补充边界测试',
        status: 'in_progress',
      }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('does not let a stale live task list regress a successful TaskUpdate', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '完成当前任务' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 完成当前任务',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1002,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1003),
      ],
      tasks: [task({ id: '1', subject: '完成当前任务', status: 'in_progress' })],
      completedAndDismissed: false,
      isForegroundTurnActive: true,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('lets confirmed updates reopen tasks while live state advances untouched tasks', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '重新执行验收' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 重新执行验收',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-create-2',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-2',
          input: { subject: '等待后台完成' },
          timestamp: 1002,
        },
        {
          id: 'task-create-result-2',
          type: 'tool_result',
          toolUseId: 'task-create-call-2',
          content: 'Task #2 created successfully: 等待后台完成',
          isError: false,
          timestamp: 1003,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'in_progress' },
          timestamp: 1004,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1005),
      ],
      tasks: [
        task({ id: '1', subject: '重新执行验收', status: 'completed' }),
        task({ id: '2', subject: '等待后台完成', status: 'completed' }),
      ],
      completedAndDismissed: false,
      isForegroundTurnActive: true,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', status: 'in_progress' }),
      expect.objectContaining({ id: '2', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('keeps parent-linked SubAgent tasks out of the session task section', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'root-task-create',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'root-task-create-call',
          input: { subject: '审查最近七天全部 Git 提交' },
          timestamp: 1000,
        },
        {
          id: 'root-task-create-result',
          type: 'tool_result',
          toolUseId: 'root-task-create-call',
          content: 'Task #1 created successfully: 审查最近七天全部 Git 提交',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'agent-tool',
          type: 'tool_use',
          toolName: 'Agent',
          toolUseId: 'agent-tool-call',
          input: { description: '审查提交潜在回归' },
          timestamp: 1002,
        },
        {
          id: 'child-task-create',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'agent-tool-call/child-task-create-call',
          originalToolUseId: 'child-task-create-call',
          input: { subject: '审查最近七天全部提交' },
          parentToolUseId: 'agent-tool-call',
          timestamp: 1003,
        },
        {
          id: 'child-task-create-result',
          type: 'tool_result',
          toolUseId: 'agent-tool-call/child-task-create-call',
          originalToolUseId: 'child-task-create-call',
          content: 'Task #2 created successfully: 审查最近七天全部提交',
          isError: false,
          parentToolUseId: 'agent-tool-call',
          timestamp: 1004,
        },
      ],
      tasks: [
        task({ id: '1', subject: '审查最近七天全部 Git 提交' }),
        task({ id: '2', subject: '审查最近七天全部提交' }),
      ],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({
        id: '1',
        label: '审查最近七天全部 Git 提交',
      }),
    ])
    expect(model.badgeCount).toBe(2)
  })

  it('does not restore parent-linked SubAgent TodoWrite rows as session tasks', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [{
        id: 'child-todo',
        type: 'tool_use',
        toolName: 'TodoWrite',
        toolUseId: 'agent-tool-call/child-todo-call',
        originalToolUseId: 'child-todo-call',
        input: {
          todos: [{ content: '子代理内部检查项', status: 'in_progress' }],
        },
        parentToolUseId: 'agent-tool-call',
        timestamp: 1000,
      }],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([])
    expect(model.badgeCount).toBe(0)
  })

  it('keeps the last successful status when a later TaskUpdate fails', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '补充活动面板回归测试' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #2 created successfully: 补充活动面板回归测试',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-update-completed',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-completed-call',
          input: { taskId: '2', status: 'completed' },
          timestamp: 1002,
        },
        {
          id: 'task-update-completed-result',
          type: 'tool_result',
          toolUseId: 'task-update-completed-call',
          content: 'Updated task #2 status\n\nTask completed. Call TaskList now to find your next available task.',
          isError: false,
          timestamp: 1003,
        },
        {
          id: 'task-update-reopen',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-reopen-call',
          input: { taskId: '2', status: 'in_progress', activeForm: '正在重新检查活动面板' },
          timestamp: 1004,
        },
        {
          id: 'task-update-reopen-result',
          type: 'tool_result',
          toolUseId: 'task-update-reopen-call',
          content: 'Task not found',
          // TaskUpdate deliberately reports this as a non-error so sibling
          // tool calls are not cancelled.
          isError: false,
          timestamp: 1005,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({
        id: '2',
        label: '补充活动面板回归测试',
        status: 'completed',
      }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('does not apply a stopped, unconfirmed TaskUpdate optimistically', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '核对最终状态' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 核对最终状态',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-update-completed',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-completed-call',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1002,
        },
        successfulTaskUpdateResult('task-update-completed-call', '1', 1003),
        {
          id: 'task-update-reopen',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-reopen-call',
          input: { taskId: '1', status: 'in_progress' },
          timestamp: 1004,
          status: 'stopped',
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('matches a TaskUpdate result that arrives after an optimistic queued message', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '完成当前任务' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 完成当前任务',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-update-completed',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-completed-call',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1002,
        },
        {
          id: 'queued-user-message',
          type: 'user_text',
          content: '完成后继续检查下一项',
          timestamp: 1003,
          optimisticQueued: true,
        },
        successfulTaskUpdateResult('task-update-completed-call', '1', 1004),
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', label: '完成当前任务', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('preserves status when a successful TaskUpdate changes another field', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '保留完成状态' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 保留完成状态',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-update-completed',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-completed-call',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1002,
        },
        successfulTaskUpdateResult('task-update-completed-call', '1', 1003),
        {
          id: 'task-update-owner',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-owner-call',
          input: { taskId: '1', owner: 'reviewer' },
          timestamp: 1004,
        },
        successfulTaskUpdateResult('task-update-owner-call', '1', 1005, 'owner'),
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('drops tasks deleted by TaskUpdate instead of showing them as pending', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '写 README' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 写 README',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-create-2',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-2',
          input: { subject: '给 summarize 加空数组保护' },
          timestamp: 1002,
        },
        {
          id: 'task-create-result-2',
          type: 'tool_result',
          toolUseId: 'task-create-call-2',
          content: 'Task #2 created successfully: 给 summarize 加空数组保护',
          isError: false,
          timestamp: 1003,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '2', status: 'completed' },
          timestamp: 1004,
        },
        successfulTaskUpdateResult('task-update-call-1', '2', 1005),
        {
          id: 'task-update-2',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-2',
          input: { taskId: '1', status: 'deleted' },
          timestamp: 1006,
        },
        successfulTaskUpdateResult('task-update-call-2', '1', 1007, 'deleted'),
      ],
      tasks: [task({ id: '2', subject: '给 summarize 加空数组保护', status: 'completed' })],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '2', label: '给 summarize 加空数组保护', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('keeps a task when its TaskUpdate deletion fails', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '保留仍然存在的任务' },
          timestamp: 1000,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 保留仍然存在的任务',
          isError: false,
          timestamp: 1001,
        },
        {
          id: 'task-update-delete',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-delete-call',
          input: { taskId: '1', status: 'deleted' },
          timestamp: 1002,
        },
        {
          id: 'task-update-delete-result',
          type: 'tool_result',
          toolUseId: 'task-update-delete-call',
          content: 'Failed to delete task',
          isError: false,
          timestamp: 1003,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', label: '保留仍然存在的任务', status: 'pending' }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('does not invent a row for a TaskUpdate deletion without a matching TaskCreate', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'user-1',
          type: 'user_text',
          content: '那条任务不用做了，删掉吧',
          timestamp: 1000,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '7', status: 'deleted' },
          timestamp: 1001,
        },
        successfulTaskUpdateResult('task-update-call-1', '7', 1002, 'deleted'),
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([])
    expect(model.badgeCount).toBe(0)
  })

  it('removes tasks deleted in a later turn from earlier task history', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', type: 'user_text', content: '先做订单功能', timestamp: 1000 },
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '实现订单汇总' },
          timestamp: 1001,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 实现订单汇总',
          isError: false,
          timestamp: 1002,
        },
        {
          id: 'task-create-2',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-2',
          input: { subject: '写 README' },
          timestamp: 1003,
        },
        {
          id: 'task-create-result-2',
          type: 'tool_result',
          toolUseId: 'task-create-call-2',
          content: 'Task #2 created successfully: 写 README',
          isError: false,
          timestamp: 1004,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1005,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1006),
        { id: 'user-2', type: 'user_text', content: 'README 不写了，继续做活动面板', timestamp: 2000 },
        {
          id: 'task-update-2',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-2',
          input: { taskId: '2', status: 'deleted' },
          timestamp: 2001,
        },
        successfulTaskUpdateResult('task-update-call-2', '2', 2002, 'deleted'),
        {
          id: 'task-create-3',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-3',
          input: { subject: '实现活动面板' },
          timestamp: 2003,
        },
        {
          id: 'task-create-result-3',
          type: 'tool_result',
          toolUseId: 'task-create-call-3',
          content: 'Task #3 created successfully: 实现活动面板',
          isError: false,
          timestamp: 2004,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '3', label: '实现活动面板', status: 'pending' }),
      expect.objectContaining({
        label: 'Earlier tasks',
        status: 'completed',
        taskHistory: { completed: 1, total: 1, turnCount: 1 },
      }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('hides deleted tasks that a stale live task list still reports', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'deleted' },
          timestamp: 1000,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1001, 'deleted'),
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '补充边界测试' },
          timestamp: 1002,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #2 created successfully: 补充边界测试',
          isError: false,
          timestamp: 1003,
        },
      ],
      // tool_result 后才异步 refreshTasks，这一刻的列表还没剔掉已删任务
      tasks: [
        task({ id: '1', subject: '写 README', status: 'pending' }),
        task({ id: '2', subject: '补充边界测试', status: 'pending' }),
      ],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '2', label: '补充边界测试', status: 'pending' }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('keeps TodoWrite rows authoritative over a later failed TaskUpdate', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'todo-1',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-call-1',
          input: {
            todos: [{ content: '继续验证桌面活动面板', status: 'in_progress' }],
          },
          timestamp: 1000,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1001,
        },
        {
          id: 'task-update-result-1',
          type: 'tool_result',
          toolUseId: 'task-update-call-1',
          content: 'Task not found',
          isError: false,
          timestamp: 1002,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({
        label: '继续验证桌面活动面板',
        status: 'in_progress',
      }),
    ])
    expect(model.badgeCount).toBe(1)
  })

  it('uses message order when TodoWrite and a successful TaskUpdate share a timestamp', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'todo-1',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-call-1',
          input: {
            todos: [{ content: '完成历史兼容验证', status: 'in_progress' }],
          },
          timestamp: 1000,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', subject: '完成历史兼容验证', status: 'completed' },
          timestamp: 1000,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1000),
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', label: '完成历史兼容验证', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('prefers task summary rows over earlier TodoWrite rows', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'todo-1',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-1',
          input: { todos: [{ content: '旧任务', status: 'in_progress' }] },
          timestamp: 1000,
        },
        {
          id: 'summary-1',
          type: 'task_summary',
          tasks: [{ id: '1', subject: '最终验收', status: 'completed' }],
          timestamp: 2000,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ label: '最终验收', status: 'completed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('keeps current-turn checklist rows separate from earlier completed turns', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'user-1',
          type: 'user_text',
          content: '先做订单功能',
          timestamp: 1000,
        },
        {
          id: 'todo-1',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-1',
          input: {
            todos: [
              { content: '实现', status: 'completed' },
              { content: '验证', status: 'completed' },
            ],
          },
          timestamp: 1100,
        },
        {
          id: 'summary-1',
          type: 'task_summary',
          tasks: [
            { id: '1', subject: '实现', status: 'completed' },
            { id: '2', subject: '验证', status: 'completed' },
          ],
          timestamp: 1200,
        },
        {
          id: 'user-2',
          type: 'user_text',
          content: '继续做活动面板',
          timestamp: 2000,
        },
        {
          id: 'todo-2',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-2',
          input: {
            todos: [
              { content: '实现', activeForm: '实现活动面板', status: 'in_progress' },
              { content: '截图验证', status: 'pending' },
            ],
          },
          timestamp: 2100,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ label: '实现', description: '实现活动面板', status: 'in_progress' }),
      expect.objectContaining({ label: '截图验证', status: 'pending' }),
      expect.objectContaining({
        id: expect.stringContaining('task-history-'),
        label: 'Earlier tasks',
        status: 'completed',
        taskHistory: { completed: 2, total: 2, turnCount: 1 },
      }),
    ])
    expect(model.badgeCount).toBe(2)
  })

  it('seals interrupted earlier tasks without badge attention', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        {
          id: 'user-1',
          type: 'user_text',
          content: '执行第一轮任务',
          timestamp: 1000,
        },
        {
          id: 'todo-1',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-1',
          input: {
            todos: [
              { content: '已完成项', status: 'completed' },
              { content: '被中断项', status: 'in_progress' },
            ],
          },
          timestamp: 1100,
        },
        {
          id: 'user-2',
          type: 'user_text',
          content: '中断后继续新任务',
          timestamp: 2000,
        },
        {
          id: 'todo-2',
          type: 'tool_use',
          toolName: 'TodoWrite',
          toolUseId: 'todo-2',
          input: {
            todos: [{ content: '新轮次任务', status: 'completed' }],
          },
          timestamp: 2100,
        },
      ],
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ label: '新轮次任务', status: 'completed' }),
      expect.objectContaining({
        label: 'Earlier tasks',
        status: 'unconfirmed',
        taskHistory: { completed: 1, total: 2, turnCount: 1 },
      }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('seals unfinished current tasks when the foreground turn becomes idle', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', type: 'user_text', content: '执行任务后暂停', timestamp: 1000 },
        {
          id: 'task-create-1',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-1',
          input: { subject: '只读确认 README.md 存在' },
          timestamp: 1001,
        },
        {
          id: 'task-create-result-1',
          type: 'tool_result',
          toolUseId: 'task-create-call-1',
          content: 'Task #1 created successfully: 只读确认 README.md 存在',
          isError: false,
          timestamp: 1002,
        },
        {
          id: 'task-create-2',
          type: 'tool_use',
          toolName: 'TaskCreate',
          toolUseId: 'task-create-call-2',
          input: { subject: '等待后续指令' },
          timestamp: 1003,
        },
        {
          id: 'task-create-result-2',
          type: 'tool_result',
          toolUseId: 'task-create-call-2',
          content: 'Task #2 created successfully: 等待后续指令',
          isError: false,
          timestamp: 1004,
        },
        {
          id: 'task-update-1',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-1',
          input: { taskId: '1', status: 'completed' },
          timestamp: 1005,
        },
        successfulTaskUpdateResult('task-update-call-1', '1', 1006),
        {
          id: 'task-update-2',
          type: 'tool_use',
          toolName: 'TaskUpdate',
          toolUseId: 'task-update-call-2',
          input: { taskId: '2', status: 'in_progress' },
          timestamp: 1007,
        },
        successfulTaskUpdateResult('task-update-call-2', '2', 1008),
        { id: 'assistant-1', type: 'assistant_text', content: '已暂停，等待后续指令', timestamp: 1009 },
      ],
      tasks: [
        task({ id: '1', subject: '只读确认 README.md 存在', status: 'completed' }),
        task({ id: '2', subject: '等待后续指令', status: 'in_progress' }),
      ],
      completedAndDismissed: false,
      isForegroundTurnActive: false,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.sections.tasks.rows).toEqual([
      expect.objectContaining({ id: '1', status: 'completed' }),
      expect.objectContaining({ id: '2', status: 'unconfirmed' }),
    ])
    expect(model.badgeCount).toBe(0)
  })

  it('does not show orphan non-agent notifications in the SubAgents section', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [],
      agentNotifications: [
        notification({
          taskId: 'bg-bash-1',
          toolUseId: 'bash-tool-1',
          status: 'completed',
          summary: 'Task completed',
          outputFile: '/tmp/bg-test.log',
        }),
      ],
    })

    expect(model.sections.subagents.rows).toHaveLength(0)
    expect(model.sections.output.rows).toEqual([
      expect.objectContaining({ id: 'output-bash-tool-1', label: '/tmp/bg-test.log' }),
    ])
  })

  it('keeps untyped background command tasks out of the SubAgents section', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [
        background({
          taskId: 'bg-command-1',
          toolUseId: 'bg-command-tool-1',
          taskType: undefined,
          status: 'completed',
          description: 'Background command "npm test" completed',
          summary: 'Task completed',
          result: 'check passed',
          outputFile: '/tmp/bg-test.log',
        }),
      ],
      agentNotifications: [],
    })

    expect(model.sections.subagents.rows).toHaveLength(0)
    expect(model.sections.backgroundTasks.rows).toEqual([
      expect.objectContaining({
        id: 'bg-command-tool-1',
        label: 'Background command "npm test" completed',
      }),
    ])
  })

  it('does not erase background metadata when matching notification omits optional fields', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [
        background({
          taskId: 'agent-1',
          toolUseId: 'tool-1',
          status: 'running',
          summary: 'Still working',
          outputFile: '/tmp/background.md',
          usage: { totalTokens: 42, toolUses: 3 },
        }),
      ],
      agentNotifications: [
        {
          taskId: 'agent-1',
          toolUseId: 'tool-1',
          status: 'completed',
        },
      ],
    })

    expect(model.sections.subagents.rows).toEqual([
      expect.objectContaining({
        id: 'tool-1',
        status: 'completed',
        summary: 'Still working',
        outputFile: '/tmp/background.md',
        usage: { totalTokens: 42, toolUses: 3 },
      }),
    ])
    expect(model.sections.output.rows).toEqual([
      expect.objectContaining({ id: 'output-tool-1', label: '/tmp/background.md' }),
    ])
  })

  it('suppresses dismissed completed task rows from the badge', () => {
    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [task({ id: '1', status: 'completed' })],
      completedAndDismissed: true,
      backgroundTasks: [],
      agentNotifications: [],
    })

    expect(model.badgeCount).toBe(0)
    expect(model.sections.tasks.rows).toHaveLength(1)
  })

  it('filters dismissed finished background tasks but keeps later runs visible', () => {
    const dismissedTask = background({
      taskId: 'bg-1',
      toolUseId: 'tool-1',
      status: 'completed',
      taskType: 'local_bash',
      startedAt: 1000,
      description: 'Dismissed run',
    })
    const resumedTask = background({
      taskId: 'bg-1',
      toolUseId: 'tool-2',
      status: 'completed',
      taskType: 'local_bash',
      startedAt: 2000,
      description: 'Later run',
    })
    const runningTask = background({
      taskId: 'bg-2',
      toolUseId: 'tool-3',
      status: 'running',
      taskType: 'local_bash',
      startedAt: 1000,
      description: 'Still running',
    })

    const model = buildSessionActivityModel({
      sessionId: 'session-1',
      tasks: [],
      completedAndDismissed: false,
      backgroundTasks: [dismissedTask, resumedTask, runningTask],
      dismissedBackgroundTaskKeys: new Set([createBackgroundTaskDismissKey(dismissedTask)]),
      agentNotifications: [],
    })

    expect(model.sections.backgroundTasks.rows).toEqual([
      expect.objectContaining({ label: 'Later run', dismissKey: createBackgroundTaskDismissKey(resumedTask) }),
      expect.objectContaining({ label: 'Still running', dismissKey: createBackgroundTaskDismissKey(runningTask) }),
    ])
    expect(model.badgeCount).toBe(1)
  })
})


describe('activity identity and readable history', () => {
  it.each(['Agent', 'Task'])('merges untyped completion into the original %s row by tool identity', (toolName) => {
    const messages = agentMessages.map(message => message.type === 'tool_use' ? { ...message, toolName } : message)
    const model = buildSessionActivityModel({ sessionId: 'session-1', messages, tasks: [], completedAndDismissed: false,
      backgroundTasks: [background({taskId: 'child-1', toolUseId: 'agent-tool-1', taskType: undefined, description: undefined, summary: '核实入口', status: 'completed'})], agentNotifications: [] })
    expect(model.sections.backgroundTasks.rows).toEqual([])
    expect(model.sections.subagents.rows).toHaveLength(2)
    expect(model.sections.subagents.rows[0]).toMatchObject({ label: '审查代码结构', taskId: 'child-1', toolUseId: 'agent-tool-1', status: 'completed', openable: true })
  })
  it('uses recorded agentId without toolUseId, keeping same-named commands separate', () => {
    const model = buildSessionActivityModel({ sessionId: 'session-1', messages: agentMessages, tasks: [], completedAndDismissed: false,
      backgroundTasks: [background({taskId: 'child-1', toolUseId: undefined, taskType: undefined, description: undefined, summary: '完成摘要', status: 'completed'}),
        background({taskId: 'shell-1', toolUseId: 'shell-call', taskType: undefined, description: '审查代码结构'})], agentNotifications: [] })
    expect(model.sections.subagents.rows).toHaveLength(2)
    expect(model.sections.subagents.rows[0]).toMatchObject({ taskId: 'child-1', toolUseId: 'agent-tool-1', label: '审查代码结构' })
    expect(model.sections.backgroundTasks.rows).toHaveLength(1)
    expect(model.sections.backgroundTasks.rows[0]?.taskId).toBe('shell-1')
  })
  it('uses an available summary for a background title and keeps its technical identity', () => {
    const model = buildSessionActivityModel({ sessionId: 'session-1', tasks: [], completedAndDismissed: false,
      backgroundTasks: [background({taskId: 'a90f61205b4569406', taskType: undefined, description: undefined, summary: '核实攻略窗口NPC入口与GM指令'})], agentNotifications: [] })
    expect(model.sections.backgroundTasks.rows[0]).toMatchObject({label: '核实攻略窗口NPC入口与GM指令', taskId: 'a90f61205b4569406'})
  })
  it('never mutates recorded statuses when an idle conversation lacks completion marks', () => {
    const tasks = [task({id:'pending',status:'pending'}), task({id:'active',subject:'Continue',status:'in_progress'})]
    const input = {sessionId: 'session-1', tasks, completedAndDismissed:false, backgroundTasks:[],agentNotifications:[]}
    expect(buildSessionActivityModel({...input,isForegroundTurnActive:false}).sections.tasks.rows.map(row=>row.status)).toEqual(['unconfirmed','unconfirmed'])
    expect(tasks.map(row=>row.status)).toEqual(['pending','in_progress'])
    expect(buildSessionActivityModel({...input,isForegroundTurnActive:true}).sections.tasks.rows.map(row=>row.status)).toEqual(['pending','in_progress'])
  })
  it('keeps different agent calls with the same title separate', () => {
    const messages = agentMessages.map(message => message.type === 'tool_use' ? {...message, input:{description:'同一标题'}} : message)
    const model = buildSessionActivityModel({sessionId:'session-1',messages,tasks:[],completedAndDismissed:false,backgroundTasks:[],agentNotifications:[]})
    expect(model.sections.subagents.rows.map(row=>row.toolUseId)).toEqual(['agent-tool-1','agent-tool-2'])
  })
})


it('restores a notification summary when the known agent previously had only a technical id', () => {
  const model = buildSessionActivityModel({sessionId:'session-1',tasks:[],completedAndDismissed:false,
    backgroundTasks:[background({taskId:'technical-id',description:undefined,toolUseId:'tool-1'})],
    agentNotifications:[notification({taskId:'technical-id',summary:'核实攻略窗口入口'})]})
  expect(model.sections.subagents.rows[0]?.label).toBe('核实攻略窗口入口')
})
