import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentRunResponse } from '../api/subagents'
import { useSettingsStore } from '../stores/settingsStore'

vi.mock('../api/subagents', () => ({
  subagentsApi: {
    getRunByTool: vi.fn(),
  },
}))

import { subagentsApi } from '../api/subagents'
import { useChatStore, type PerSessionState } from '../stores/chatStore'
import { useTabStore } from '../stores/tabStore'
import { SubagentRunPage } from './SubagentRunPage'

const TRANSCRIPT_TIMESTAMP = '2026-07-03T10:20:11.000Z'

function subagentRun(overrides: Partial<SubagentRunResponse> = {}): SubagentRunResponse {
  return {
    sessionId: 'session-1',
    toolUseId: 'tool-1',
    agentId: 'abc123',
    status: 'completed',
    description: 'Explore repo',
    prompt: 'Read files',
    summary: 'Found layout seam',
    messages: [
      {
        id: 'msg-user',
        type: 'user',
        content: 'Read files',
        timestamp: TRANSCRIPT_TIMESTAMP,
      },
      {
        id: 'msg-assistant',
        type: 'assistant',
        content: [{ type: 'text', text: 'Finding' }],
        timestamp: TRANSCRIPT_TIMESTAMP,
      },
    ],
    truncated: false,
    source: 'subagent-jsonl',
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve
    reject = promiseReject
  })
  return { promise, reject, resolve }
}

function toolTranscript(count: number): SubagentRunResponse['messages'] {
  return Array.from({ length: count }, (_, index) => [
    {
      id: `thinking-${index}`, type: 'assistant', timestamp: TRANSCRIPT_TIMESTAMP,
      content: [{ type: 'thinking', thinking: `Inspect step ${index}` }],
    },
    {
      id: `call-${index}`, type: 'tool_use', timestamp: TRANSCRIPT_TIMESTAMP,
      content: [{ type: 'tool_use', id: `bash-${index}`, name: 'Bash', input: { command: `echo step-${index}` } }],
    },
    {
      id: `result-${index}`, type: 'tool_result', timestamp: TRANSCRIPT_TIMESTAMP,
      content: [{ type: 'tool_result', tool_use_id: `bash-${index}`, content: `output-${index}`, is_error: index === 0 }],
    },
  ]).flat() as SubagentRunResponse['messages']
}

describe('SubagentRunPage', () => {
  it('folds earlier completed tools like the parent page and preserves expansion as refreshed calls arrive', async () => {
    vi.mocked(subagentsApi.getRunByTool)
      .mockResolvedValueOnce(subagentRun({ status: 'running', messages: toolTranscript(5) }))
      .mockResolvedValueOnce(subagentRun({ status: 'completed', messages: toolTranscript(6) }))
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    const toggle = await screen.findByRole('button', { name: 'Expand 2 earlier tool calls' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('1 failed')).toBeInTheDocument()
    expect(screen.queryByText('echo step-0')).not.toBeInTheDocument()
    for (const index of [2, 3, 4]) expect(screen.getByText(`echo step-${index}`)).toBeInTheDocument()

    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: /Bash.*echo step-0/i }))
    expect(document.querySelector('[data-shell-output]')).toHaveTextContent('output-0')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh SubAgent run' }))
    expect(await screen.findByRole('button', { name: 'Collapse 3 earlier tool calls' })).toHaveAttribute('aria-expanded', 'true')
    for (let index = 0; index < 6; index += 1) {
      expect(screen.getAllByRole('button', { name: new RegExp(`Bash.*echo step-${index}`) })).toHaveLength(1)
    }
    expect(document.querySelector('[data-shell-output]')).toHaveTextContent('output-0')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse 3 earlier tool calls' }))
    expect(screen.queryByText('echo step-0')).not.toBeInTheDocument()
    expect(screen.getByText('echo step-5')).toBeInTheDocument()
  })

  it('keeps prose and unfinished calls outside earlier activity folds', async () => {
    const messages = toolTranscript(6)
    messages.splice(9, 0, {
      id: 'progress', type: 'assistant', timestamp: TRANSCRIPT_TIMESTAMP,
      content: [{ type: 'text', text: 'Now check the second area.' }],
    })
    messages.pop()
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({ status: 'running', messages }))
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)
    const conversation = await screen.findByTestId('subagent-conversation')
    expect(screen.queryByTestId('earlier-tool-activity')).not.toBeInTheDocument()
    expect(conversation.textContent).toMatch(/echo step-2[\s\S]*Now check the second area\.[\s\S]*echo step-3/)
    expect(screen.getByText('echo step-5')).toBeInTheDocument()
  })

  it('shows live output above a collapsed transcript and updates without a transcript refresh', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({ status: 'running' }))
    const store = useChatStore.getState()
    useChatStore.setState({ sessions: { 'session-1': {
      messages: [], chatState: 'tool_executing', connectionState: 'connected',
      streamingResponseChars: 0, backgroundAgentTasks: {}, agentTaskNotifications: {},
      streamingText: '', streamingToolInput: '', activeToolUseId: null, activeToolName: null,
      activeThinkingId: null, pendingPermission: null, pendingComputerUsePermission: null,
      tokenUsage: { input_tokens: 0, output_tokens: 0 }, elapsedSeconds: 0,
      statusVerb: '', slashCommands: [], elapsedTimer: null,
    } satisfies PerSessionState } })
    const progress = { toolUseId: 'tool-1', agentId: 'abc123', description: 'Review', startedAt: 1, updatedAt: 2, phase: 'thinking', outputTokensEstimate: 40, compacting: true, compactCount: 2 }
    store.handleServerMessage('session-1', { type: 'system_notification', subtype: 'agent_stream_progress', data: progress })
    const view = render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Review" />)
    expect(await screen.findByText('≈ 40 output tokens')).toBeInTheDocument()
    expect(screen.getByText('Compacting context')).toBeInTheDocument()
    expect(screen.getByText('Context compacted × 2')).toBeInTheDocument()
    expect(useChatStore.getState().sessions['session-1']?.compactCount).toBeUndefined()
    expect(useChatStore.getState().sessions['session-1']?.chatState).toBe('tool_executing')
    act(() => useChatStore.getState().handleServerMessage('session-1', { type: 'system_notification', subtype: 'agent_stream_progress', data: { ...progress, updatedAt: 3, phase: 'responding', preview: 'Partial draft', outputTokensEstimate: 90 } }))
    expect(screen.getByText('Partial draft')).toBeInTheDocument()
    const long = 'Opening' + '文'.repeat(12000)
    const send = (offset: number, text: string, updatedAt: number) => act(() =>
      useChatStore.getState().handleServerMessage('session-1', {
        type: 'system_notification', subtype: 'agent_stream_progress',
        data: { ...progress, updatedAt, outputTokensEstimate: 90, outputPatch: { offset, text } },
      }))
    send(0, long, 4)
    send(long.length, 'Closing', 5)
    expect(screen.getByTestId('subagent-live-output').textContent).toBe(long + 'Closing')
    expect(screen.getByText('≈ 90 output tokens')).toBeInTheDocument()
    expect(subagentsApi.getRunByTool).toHaveBeenCalledTimes(1)
    view.unmount()
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Review" />)
    expect(screen.getByTestId('subagent-live-output').textContent).toBe(long + 'Closing')
    await screen.findByText('Running')
  })
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useChatStore.setState({ sessions: {} })
    useTabStore.setState({ tabs: [], activeTabId: null })
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.mocked(subagentsApi.getRunByTool).mockReset()
  })

  it('returns to the parent session and closes its own tab via the back button', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun())
    useTabStore.getState().openTab('session-1', 'Parent session')
    useTabStore.getState().openSubagentTab('session-1', 'tool-1', 'Kuhn')

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" taskId="agent-1" title="Kuhn" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Back to parent session' }))

    expect(useTabStore.getState().activeTabId).toBe('session-1')
    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['session-1'])
  })

  it('keeps an open withdrawn run as a notice and discards a late response', async () => {
    const pending = deferred<SubagentRunResponse>()
    vi.mocked(subagentsApi.getRunByTool).mockReturnValue(pending.promise)
    useTabStore.getState().openTab('session-1', 'Parent')
    const tabId = useTabStore.getState().openSubagentTab('session-1', 'tool-1', 'Review')
    useChatStore.setState({ sessions: { 'session-1': {
      messages: [{ id: 'u', type: 'user_text', content: 'old', timestamp: 1 }], chatState: 'idle', connectionState: 'connected',
      streamingResponseChars: 0, backgroundAgentTasks: {}, agentTaskNotifications: {},
      streamingText: '', streamingToolInput: '', activeToolUseId: null, activeToolName: null,
      activeThinkingId: null, pendingPermission: null, pendingComputerUsePermission: null,
      tokenUsage: { input_tokens: 0, output_tokens: 0 }, elapsedSeconds: 0,
      statusVerb: '', slashCommands: [], elapsedTimer: null,
    } satisfies PerSessionState } })
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Review" />)
    await waitFor(() => expect(subagentsApi.getRunByTool).toHaveBeenCalledTimes(1))
    act(() => { useChatStore.getState().applyHistoryCut('session-1', { revision: 1, removedMessageIds: ['u'], removedToolUseIds: ['tool-1'] }) })
    expect(useTabStore.getState().activeTabId).toBe(tabId)
    expect(screen.getByRole('status')).toHaveTextContent('Withdrawn')
    await act(async () => { pending.resolve(subagentRun({ status: 'running' })); await pending.promise })
    expect(screen.queryByText('Finding')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Refresh SubAgent run' })).not.toBeInTheDocument()
    expect(subagentsApi.getRunByTool).toHaveBeenCalledTimes(1)
  })

  it('shows the full final result even when a partial transcript exists', async () => {
    const result = 'Opening' + '文'.repeat(12000) + 'Closing'
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({ result }))
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Review" />)
    expect(await screen.findByTestId('subagent-conversation')).toHaveTextContent(result)
  })

  it.each([
    ['interrupted', 'interrupted by a rewind'],
    ['output-only', 'Only output was saved'],
  ] as const)('explains %s history without offering a continuation', async (historyMode, label) => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({ historyMode }))
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Review" />)
    expect(await screen.findByRole('note')).toHaveTextContent(label)
  })

  it('restores child compaction counts without displaying the output-only warning', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({ historyMode: 'structured', compactCount: 3 }))
    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Review" />)
    expect(await screen.findByText('Context compacted × 3')).toBeInTheDocument()
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('renders SubAgent run details', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({
      outputFile: '/tmp/result.md',
    }))

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" taskId="agent-1" title="Kuhn" />)

    expect(await screen.findByText('Kuhn')).toBeInTheDocument()
    expect(subagentsApi.getRunByTool).toHaveBeenCalledWith('session-1', 'tool-1', 'agent-1')
    expect(screen.getByText('Agent: abc123')).toBeInTheDocument()
    expect(screen.getAllByText('Explore repo').length).toBeGreaterThan(0)
    expect(screen.getByText('Output: /tmp/result.md')).toBeInTheDocument()
    expect(screen.queryByText('Parent Agent Tool Call')).not.toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('"prompt": "Read files"')
    expect(screen.queryByText(/Dispatched an agent|派遣了一个代理/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Open run/ })).not.toBeInTheDocument()

    const transcript = screen.getByTestId('subagent-conversation')
    expect(transcript).toHaveTextContent('Read files')
    expect(transcript).toHaveTextContent('Finding')
    expect(transcript).not.toHaveTextContent('assistant_text')
  })

  it('renders a loading state while the run is loading', () => {
    vi.mocked(subagentsApi.getRunByTool).mockReturnValue(deferred<SubagentRunResponse>().promise)

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="Kuhn" />)

    expect(screen.getByRole('status')).toHaveTextContent('Loading SubAgent run...')
    expect(screen.getByRole('button', { name: 'Refresh SubAgent run' })).toBeDisabled()
  })

  it('renders a missing transcript fallback', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({
      agentId: null,
      status: 'unknown',
      summary: 'Only summary available',
      messages: [],
      source: 'none',
    }))

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    const conversation = await screen.findByTestId('subagent-conversation')
    expect(conversation).toHaveTextContent('Only summary available')
    expect(screen.queryByText('No local transcript messages captured for this SubAgent.')).not.toBeInTheDocument()
  })

  it('refreshes running SubAgent runs while the detail tab is open', async () => {
    vi.mocked(subagentsApi.getRunByTool)
      .mockResolvedValueOnce(subagentRun({
        status: 'running',
        messages: [],
        prompt: 'Review streaming changes',
      }))
      .mockResolvedValueOnce(subagentRun({
        status: 'completed',
        messages: [],
        prompt: 'Review streaming changes',
        result: 'Streaming review complete',
      }))

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-conversation')).toHaveTextContent('Review streaming changes')

    await waitFor(() => expect(subagentsApi.getRunByTool).toHaveBeenCalledTimes(2), { timeout: 2500 })
    expect(await screen.findByText('Completed')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-conversation')).toHaveTextContent('Streaming review complete')
  })

  it('shows newly persisted tool activity before a running SubAgent completes', async () => {
    vi.mocked(subagentsApi.getRunByTool)
      .mockResolvedValueOnce(subagentRun({
        status: 'running',
        messages: [],
        prompt: 'Inspect live tools',
      }))
      .mockResolvedValueOnce(subagentRun({
        status: 'running',
        prompt: 'Inspect live tools',
        messages: [
          {
            id: 'child-tool-use',
            type: 'tool_use',
            content: [{
              type: 'tool_use',
              id: 'child-read-1',
              name: 'Read',
              input: { file_path: '/tmp/example.ts' },
            }],
            timestamp: TRANSCRIPT_TIMESTAMP,
          },
          {
            id: 'child-tool-result',
            type: 'tool_result',
            content: [{
              type: 'tool_result',
              tool_use_id: 'child-read-1',
              content: 'export const ready = true',
            }],
            timestamp: TRANSCRIPT_TIMESTAMP,
          },
        ],
      }))

    render(
      <SubagentRunPage
        sourceSessionId="session-1"
        toolUseId="tool-1"
        taskId="agent-1"
        title="SubAgent"
      />,
    )

    expect(await screen.findByText('Running')).toBeInTheDocument()
    await waitFor(() => expect(subagentsApi.getRunByTool).toHaveBeenCalledTimes(2), { timeout: 2500 })

    expect(screen.getByText('Running')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-conversation')).toHaveTextContent('Read')
    expect(screen.getByTestId('subagent-conversation')).toHaveTextContent('example.ts')
    expect(screen.getByTestId('subagent-conversation')).toHaveTextContent('export const ready = true')
  })

  it('keeps an expanded tool call open after a live run refresh', async () => {
    const firstRefresh = deferred<SubagentRunResponse>()
    const liveRun = (updatedAt: string) => subagentRun({
      status: 'running',
      prompt: 'Inspect live tools',
      updatedAt,
      messages: [
        {
          id: 'child-tool-use',
          type: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'child-bash-1',
              name: 'Bash',
              input: { command: 'pwd' },
            },
            {
              type: 'tool_use',
              id: 'child-glob-1',
              name: 'Glob',
              input: { pattern: '*' },
            },
          ],
          timestamp: TRANSCRIPT_TIMESTAMP,
        },
        {
          id: 'child-tool-results',
          type: 'tool_result',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'child-bash-1',
              content: '/workspace',
            },
            {
              type: 'tool_result',
              tool_use_id: 'child-glob-1',
              content: 'src',
            },
          ],
          timestamp: TRANSCRIPT_TIMESTAMP,
        },
      ],
    })

    vi.mocked(subagentsApi.getRunByTool)
      .mockResolvedValueOnce(liveRun(TRANSCRIPT_TIMESTAMP))
      .mockReturnValueOnce(firstRefresh.promise)

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    fireEvent.click(await screen.findByRole('button', { name: /ran a command, found files/i }))
    fireEvent.click(screen.getByRole('button', { name: /Bash.*pwd/i }))
    expect(document.querySelector('[data-shell-output]')).toHaveTextContent('/workspace')

    await waitFor(() => expect(subagentsApi.getRunByTool).toHaveBeenCalledTimes(2), { timeout: 2500 })
    await act(async () => {
      firstRefresh.resolve(liveRun('2026-07-03T10:20:13.000Z'))
      await firstRefresh.promise
    })

    expect(document.querySelector('[data-shell-output]')).toHaveTextContent('/workspace')
  })

  it('discovers a live task id that arrives after the detail tab opens', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockResolvedValue(subagentRun({
      status: 'running',
      messages: [],
      prompt: 'Wait for task metadata',
    }))

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(subagentsApi.getRunByTool).toHaveBeenCalledWith('session-1', 'tool-1', undefined)

    act(() => {
      useChatStore.setState({
        sessions: {
          'session-1': {
            backgroundAgentTasks: {
              'agent-1': {
                taskId: 'agent-1',
                toolUseId: 'tool-1',
                status: 'running',
                startedAt: 1,
                updatedAt: 1,
              },
            },
          } as never,
        },
      })
    })

    await waitFor(() => {
      expect(subagentsApi.getRunByTool).toHaveBeenCalledWith('session-1', 'tool-1', 'agent-1')
    })
  })

  it('keeps the tab open on API errors', async () => {
    vi.mocked(subagentsApi.getRunByTool).mockRejectedValue(new Error('boom'))

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'))
    expect(screen.getByRole('button', { name: 'Refresh SubAgent run' })).toBeInTheDocument()
  })

  it('ignores stale responses when the selected SubAgent changes before the first request resolves', async () => {
    const first = deferred<SubagentRunResponse>()
    const second = deferred<SubagentRunResponse>()
    vi.mocked(subagentsApi.getRunByTool).mockImplementation((sessionId) =>
      sessionId === 'session-a' ? first.promise : second.promise
    )

    const { rerender } = render(<SubagentRunPage sourceSessionId="session-a" toolUseId="tool-a" title="First Agent" />)
    rerender(<SubagentRunPage sourceSessionId="session-b" toolUseId="tool-b" title="Second Agent" />)

    await act(async () => {
      second.resolve(subagentRun({
        sessionId: 'session-b',
        toolUseId: 'tool-b',
        summary: 'Second result',
        messages: [{
          id: 'second-finding',
          type: 'assistant',
          content: [{ type: 'text', text: 'Second finding' }],
          timestamp: TRANSCRIPT_TIMESTAMP,
        }],
      }))
      await second.promise
    })

    expect(screen.getByText(/Second finding/)).toBeInTheDocument()

    await act(async () => {
      first.resolve(subagentRun({
        sessionId: 'session-a',
        toolUseId: 'tool-a',
        summary: 'Stale first result',
        messages: [{
          id: 'stale-finding',
          type: 'assistant',
          content: [{ type: 'text', text: 'Stale finding' }],
          timestamp: TRANSCRIPT_TIMESTAMP,
        }],
      }))
      await first.promise
    })

    expect(screen.getByText(/Second finding/)).toBeInTheDocument()
    expect(screen.queryByText('Stale first result')).not.toBeInTheDocument()
    expect(screen.queryByText(/Stale finding/)).not.toBeInTheDocument()
  })

  it('keeps existing details visible when refresh fails', async () => {
    vi.mocked(subagentsApi.getRunByTool)
      .mockResolvedValueOnce(subagentRun({ messages: [], summary: 'Initial result' }))
      .mockRejectedValueOnce(new Error('refresh failed'))

    render(<SubagentRunPage sourceSessionId="session-1" toolUseId="tool-1" title="SubAgent" />)

    expect((await screen.findAllByText('Initial result')).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh SubAgent run' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('refresh failed'))
    expect(screen.getAllByText('Initial result').length).toBeGreaterThan(0)
  })
})
