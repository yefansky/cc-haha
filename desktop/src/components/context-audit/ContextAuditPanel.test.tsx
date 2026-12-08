import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildMessageSizeVisuals, buildMessageTimingVisuals, buildRelativeMetricVisuals, ContextAuditPanel } from './ContextAuditPanel'
import { useSettingsStore } from '../../stores/settingsStore'
import { useWorkspacePanelStore } from '../../stores/workspacePanelStore'

const auditApiMock = vi.hoisted(() => ({
  getTrace: vi.fn(),
  getTraceCall: vi.fn(),
  getTraceRawBody: vi.fn(),
  createTraceDiagnosticBundle: vi.fn(),
  rename: vi.fn(),
}))

const traceApiMock = vi.hoisted(() => ({
  exportSession: vi.fn(),
  getSettings: vi.fn(),
}))

const desktopHostMock = vi.hoisted(() => ({
  capabilities: { shell: true },
  shell: {
    open: vi.fn(),
    openPath: vi.fn(),
  },
}))

const testRequest = JSON.stringify({
  model: 'audit-test',
  system: 'system instructions',
  messages: [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu-glob', name: 'Glob', input: { pattern: '**/*.md', path: 'docs' } },
        { type: 'tool_use', id: 'toolu-read', name: 'Read', input: { file_path: 'docs/process.md' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu-glob', content: 'docs/process.md' },
        { type: 'tool_result', tool_use_id: 'toolu-read', content: '1 # Process' },
      ],
    },
  ],
})

const testCall = {
  id: 'call-1',
  sessionId: 'session-1',
  source: 'anthropic' as const,
  model: 'audit-test',
  status: 'ok' as const,
  startedAt: '2026-07-26T10:00:00.000Z',
  durationMs: 1250,
  request: {
    method: 'POST',
    url: 'https://example.test/v1/messages',
    headers: {},
    body: { contentType: 'json' as const, bytes: testRequest.length, sha256: 'test', preview: testRequest, truncated: false },
  },
}

vi.mock('../../api/sessions', () => ({
  sessionsApi: {
    ...auditApiMock,
  },
}))

vi.mock('../../api/traces', () => ({
  tracesApi: traceApiMock,
}))

vi.mock('../../lib/desktopHost', () => ({
  getDesktopHost: () => desktopHostMock,
}))

describe('ContextAuditPanel tool result correlation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({ locale: 'zh' })
  })

  it('shows each matching tool call and its parameters beside a multi-tool result message', async () => {
    auditApiMock.getTrace.mockResolvedValue({
      sessionId: 'session-1',
      summary: { apiCalls: 1, failedCalls: 0, totalDurationMs: 1, totalInputTokens: 0, totalOutputTokens: 0, models: [], updatedAt: null },
      calls: [testCall],
    })
    auditApiMock.getTraceCall.mockResolvedValue({ call: testCall })
    render(<ContextAuditPanel sessionId="session-1" />)

    await waitFor(() => expect(auditApiMock.getTrace).toHaveBeenCalledWith('session-1'))
    fireEvent.click(await screen.findByText(/请求快照与原始证据/))
    const callSummary = (await screen.findByText('第 1 条上行')).closest('summary')
    expect(callSummary).not.toBeNull()
    fireEvent.click(callSummary!)

    expect((await screen.findAllByLabelText(/占消息链/)).length).toBeGreaterThanOrEqual(2)
    const systemPromptSummary = (await screen.findAllByText('系统提示'))
      .find((element) => element.tagName === 'SUMMARY')
    expect(systemPromptSummary?.closest('details')).not.toHaveAttribute('open')
    const resultSummary = (await screen.findAllByText(/工具执行回包.*Glob.*Read/))
      .map((element) => element.closest('summary'))
      .find((element): element is HTMLElement => element !== null)
    expect(resultSummary).toBeDefined()
    expect(screen.getAllByText('**/*.md').length).toBeGreaterThan(0)
    expect(screen.getAllByText('docs/process.md').length).toBeGreaterThan(0)
    fireEvent.click(resultSummary!)

    expect((await screen.findAllByText(/关联的工具调用.*Glob/)).length).toBeGreaterThan(0)
    expect((await screen.findAllByText(/关联的工具调用.*Read/)).length).toBeGreaterThan(0)
    expect(screen.getAllByText('**/*.md').length).toBeGreaterThan(0)
    expect(screen.getAllByText('docs/process.md').length).toBeGreaterThan(0)
  })

  it('shows separate tool blocks in order and opens a Read result with the owning session', async () => {
    auditApiMock.getTrace.mockResolvedValue({ sessionId: 'session-1', summary: {}, calls: [testCall] })
    auditApiMock.getTraceCall.mockResolvedValue({ call: testCall })
    const openPreview = vi.fn().mockResolvedValue(undefined)
    useWorkspacePanelStore.setState({ openPreview })
    const { container } = render(<ContextAuditPanel sessionId="session-1" />)
    const timeline = await screen.findByRole('region', { name: '上下文轨迹' })
    await waitFor(() => expect(timeline.querySelectorAll('details > summary')).toHaveLength(4))
    const summaries = Array.from(timeline.querySelectorAll('details > summary'))
    expect(summaries.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Glob'), expect.stringContaining('Read'),
      expect.stringContaining('Glob'), expect.stringContaining('Read'),
    ])
    fireEvent.click(summaries[3]!)
    fireEvent.click(await within(summaries[3]!.closest('details')!).findByRole('button', { name: '打开文件：docs/process.md' }))
    expect(openPreview).toHaveBeenCalledWith('session-1', 'docs/process.md', 'file')
    expect(container.textContent).toContain('Process')
  })

  it('retains an unparseable request with its identity and a direct path to its evidence', async () => {
    const broken = { ...testCall, request: { ...testCall.request, body: { ...testCall.request.body, preview: '{', truncated: true } } }
    auditApiMock.getTrace.mockResolvedValue({ sessionId: 'session-1', summary: {}, calls: [broken] })
    auditApiMock.getTraceCall.mockResolvedValue({ call: broken })
    const scroll = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    render(<ContextAuditPanel sessionId="session-1" />)
    const timeline = await screen.findByRole('region', { name: '上下文轨迹' })
    const button = await within(timeline).findByRole('button', { name: '查看请求快照' })
    expect(button.parentElement).toHaveTextContent('请求 1')
    expect(button.parentElement).toHaveTextContent('无法解析')
    fireEvent.click(button)
    expect(document.getElementById('audit-snapshot-call-1')).toHaveAttribute('open')
    expect(scroll).toHaveBeenCalled()
  })

  it('groups consecutive requests that only repeat earlier messages and keeps their snapshot evidence reachable', async () => {
    const calls = [1, 2, 3].map((second) => ({
      ...testCall,
      id: `call-${second}`,
      startedAt: `2026-07-26T10:00:0${second}.000Z`,
      completedAt: `2026-07-26T10:00:0${second}.500Z`,
      request: { ...testCall.request, body: { ...testCall.request.body, sha256: `body-${second}` } },
    }))
    auditApiMock.getTrace.mockResolvedValue({ sessionId: 'session-1', summary: {}, calls })
    auditApiMock.getTraceCall.mockImplementation(async (_sessionId: string, callId: string) => ({
      call: calls.find((call) => call.id === callId)!,
    }))

    render(<ContextAuditPanel sessionId="session-1" />)

    const grouped = await screen.findByText(/2 个连续请求未观察到新增消息/)
    expect(grouped.parentElement).toHaveTextContent('请求 2–3')
    fireEvent.click(within(grouped.parentElement!).getByRole('button', { name: '查看请求快照' }))
    expect(document.getElementById('audit-snapshot-call-3')).toHaveAttribute('open')

    fireEvent.click(screen.getByText(/请求快照与原始证据（3）/))
    expect(document.querySelector('#audit-snapshot-call-2')).not.toBeNull()
    expect(document.querySelector('#audit-snapshot-call-3')).not.toBeNull()
  })

  it('starts a new empty-request summary after a request introduces new messages', async () => {
    const withNewMessage = JSON.stringify({
      model: 'audit-test',
      system: 'system instructions',
      messages: [
        ...JSON.parse(testRequest).messages,
        { role: 'assistant', content: 'new response' },
      ],
    })
    const calls = [1, 2, 3, 4].map((second) => ({
      ...testCall,
      id: `call-${second}`,
      startedAt: `2026-07-26T10:00:0${second}.000Z`,
      completedAt: `2026-07-26T10:00:0${second}.500Z`,
      request: { ...testCall.request, body: { ...testCall.request.body, sha256: `body-${second}`, preview: second >= 3 ? withNewMessage : testRequest } },
    }))
    auditApiMock.getTrace.mockResolvedValue({ sessionId: 'session-1', summary: {}, calls })
    auditApiMock.getTraceCall.mockImplementation(async (_sessionId: string, callId: string) => ({
      call: calls.find((call) => call.id === callId)!,
    }))
    render(<ContextAuditPanel sessionId="session-1" />)

    fireEvent.click(screen.getByRole('button', { name: '工具' }))
    await waitFor(() => expect(screen.getAllByText(/本请求未观察到新增消息/)).toHaveLength(2))
    expect(screen.queryByText(/2 个连续请求未观察到新增消息/)).not.toBeInTheDocument()
  })

  it('exports the complete audit payload through a downloaded JSON blob', async () => {
    auditApiMock.getTrace.mockResolvedValue({
      sessionId: 'session-1',
      summary: { apiCalls: 1, failedCalls: 0, totalDurationMs: 1, totalInputTokens: 0, totalOutputTokens: 0, models: [], updatedAt: null },
      calls: [testCall],
    })
    traceApiMock.exportSession.mockResolvedValue({ sessionId: 'session-1', calls: [testCall] })
    const createObjectUrl = vi.fn(() => 'blob:context-audit')
    const revokeObjectUrl = vi.fn()
    Object.defineProperties(URL, {
      createObjectURL: { configurable: true, value: createObjectUrl },
      revokeObjectURL: { configurable: true, value: revokeObjectUrl },
    })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const { container } = render(<ContextAuditPanel sessionId="session-1" />)

    await waitFor(() => expect(auditApiMock.getTrace).toHaveBeenCalledWith('session-1'))
    const exportButton = container.querySelectorAll('header button')[1]
    expect(exportButton).toBeDefined()
    fireEvent.click(exportButton!)

    await waitFor(() => expect(traceApiMock.exportSession).toHaveBeenCalledWith('session-1'))
    expect(createObjectUrl).toHaveBeenCalledWith(expect.any(Blob))
    expect(click).toHaveBeenCalledOnce()
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:context-audit')
    click.mockRestore()
  })

  it('opens the configured trace directory through the desktop host', async () => {
    auditApiMock.getTrace.mockResolvedValue({
      sessionId: 'session-1',
      summary: { apiCalls: 1, failedCalls: 0, totalDurationMs: 1, totalInputTokens: 0, totalOutputTokens: 0, models: [], updatedAt: null },
      calls: [testCall],
    })
    traceApiMock.getSettings.mockResolvedValue({ storageDir: 'C:\\traces' })
    const { container } = render(<ContextAuditPanel sessionId="session-1" />)

    await waitFor(() => expect(auditApiMock.getTrace).toHaveBeenCalledWith('session-1'))
    const openFolderButton = container.querySelectorAll('header button')[2]
    expect(openFolderButton).toBeDefined()
    fireEvent.click(openFolderButton!)

    await waitFor(() => expect(desktopHostMock.shell.openPath).toHaveBeenCalledWith('C:\\traces'))
  })
})

describe('buildMessageTimingVisuals', () => {
  it('associates assistant messages with the prior response and user/tool messages with their following request', () => {
    const user = { role: 'user' as const, content: [{ type: 'text' as const, text: 'start' }] }
    const assistant = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'tool call' }] }
    const toolResult = { role: 'user' as const, content: [{ type: 'tool_result' as const, toolUseId: 'tool-1', content: 'done' }] }
    const assistantDone = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'final' }] }
    const call = (id: string, durationMs: number, startedAt: string) => ({ ...testCall, id, durationMs, startedAt })
    const visuals = buildMessageTimingVisuals(
      [user, assistant, toolResult, assistantDone],
      [
        { call: call('call-1', 100, '2026-07-26T10:00:00.000Z'), messages: [user] },
        { call: call('call-2', 200, '2026-07-26T10:00:01.000Z'), messages: [user, assistant] },
        { call: call('call-3', 300, '2026-07-26T10:00:02.000Z'), messages: [user, assistant, toolResult, assistantDone] },
      ],
    )

    expect(visuals.map((visual) => visual.durationMs)).toEqual([100, 100, 300, 200])
    expect(visuals.map((visual) => visual.visual?.rank)).toEqual([3, 4, 1, 2])
    expect(visuals.map((visual) => visual.attribution)).toEqual([
      'following-request',
      'previous-response',
      'following-request',
      'previous-response',
    ])
  })
})

describe('buildMessageSizeVisuals', () => {
  it('ranks the seven largest messages and scales every bar against the largest one', () => {
    const visuals = buildMessageSizeVisuals([100, 80, 60, 50, 40, 30, 20, 10])

    expect(visuals[0]).toMatchObject({ share: expect.closeTo(100 / 390), relativeWidth: 1, rank: 1 })
    expect(visuals[6]).toMatchObject({ relativeWidth: 0.2, rank: 7 })
    expect(visuals[7]).toMatchObject({ relativeWidth: 0.1, rank: 8 })
  })

  it('keeps empty message lists and equal-size messages deterministic', () => {
    expect(buildMessageSizeVisuals([])).toEqual([])
    expect(buildMessageSizeVisuals([0, 0])).toEqual([
      { bytes: 0, share: 0, relativeWidth: 0, rank: 1 },
      { bytes: 0, share: 0, relativeWidth: 0, rank: 2 },
    ])
  })
})

describe('buildRelativeMetricVisuals', () => {
  it('gives the longest operation a full-width duration bar and a stable rank', () => {
    expect(buildRelativeMetricVisuals([500, 2_000, 1_000])).toEqual([
      { share: 1 / 7, relativeWidth: 0.25, rank: 3 },
      { share: 4 / 7, relativeWidth: 1, rank: 1 },
      { share: 2 / 7, relativeWidth: 0.5, rank: 2 },
    ])
  })
})
