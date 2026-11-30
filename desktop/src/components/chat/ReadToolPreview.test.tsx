import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { copyTextToClipboard } from '@/lib/clipboard'
vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: vi.fn(async () => true) }))
import { ToolCallGroup } from './ToolCallGroup'
import { ToolCallBlock } from './ToolCallBlock'
import { useSettingsStore } from '@/stores/settingsStore'
import { useWorkspacePanelStore } from '@/stores/workspacePanelStore'
import { useTabStore } from '@/stores/tabStore'

const { getWorkspaceFile } = vi.hoisted(() => ({ getWorkspaceFile: vi.fn() }))
vi.mock('@/api/sessions', () => ({ sessionsApi: { getWorkspaceFile } }))

beforeEach(() => {
  vi.clearAllMocks()
  useSettingsStore.setState({ locale: 'en' })
  useTabStore.setState({ activeTabId: 'another-session' })
  useWorkspacePanelStore.setState(useWorkspacePanelStore.getInitialState(), true)
  getWorkspaceFile.mockResolvedValue({ state: 'ok', path: '/repo/read.ts', content: 'current version', language: 'typescript', size: 15 })
})

it('opens the current file in the owning session while preserving the Read result snapshot', async () => {
  const { container } = render(<ToolCallGroup
    sessionId="read-owner"
    agentTaskNotifications={{}}
    toolCalls={[{ id: 'read', toolUseId: 'read', type: 'tool_use', toolName: 'Read', timestamp: 1, input: { file_path: '/repo/read.ts', offset: 20, limit: 2 } }]}
    resultMap={new Map([['read', { id: 'result', toolUseId: 'read', type: 'tool_result', timestamp: 2, content: [{ type: 'text', text: 'original snapshot' }], isError: false }]])}
    childToolCallsByParent={new Map()}
  />)
  expect(getWorkspaceFile).not.toHaveBeenCalled()
  expect(screen.queryByText('Tool Output')).toBeNull()
  const toggle = screen.getByRole('button', { name: /View read content/ })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(screen.getByRole('link', { name: '/repo/read.ts' }))
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('button', { name: 'Open current file' })).toBeNull()
  expect(screen.queryByText('Tool Output')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /View read content/ }))
  expect(container.textContent).toContain('original snapshot')
  await waitFor(() => {
    const tabs = useWorkspacePanelStore.getState().previewTabsBySession['read-owner']
    expect(tabs?.[0]?.content).toBe('current version')
    expect(tabs?.[0]?.reveal?.line).toBe(20)
  })
  expect(useWorkspacePanelStore.getState().previewTabsBySession['another-session']).toBeUndefined()
  expect(container.textContent).toContain('original snapshot')
  expect(container.textContent).not.toContain('current version')
})

it('keeps long Read results compact and allows viewing the remaining returned lines', () => {
  const text = Array.from({ length: 30 }, (_, index) => `read-line-${index + 1}`).join('\n')
  const { container } = render(<ToolCallBlock toolName="Read" input={{ file_path: '/repo/long.txt' }} result={{ content: text, isError: false }} />)
  fireEvent.click(screen.getByRole('button', { name: /View read content/ }))
  expect(container.textContent).not.toContain('read-line-30')
  fireEvent.click(screen.getByRole('button', { name: /Show.*12/i }))
  expect(container.textContent).toContain('read-line-30')
  expect(getWorkspaceFile).not.toHaveBeenCalled()
})


it.each([false, true])('removes large tool decoration and preserves Read actions (mobile activity details: %s)', async (mobileActivityDetails) => {
  const { container } = render(<ToolCallGroup
    sessionId="read-owner"
    agentTaskNotifications={{}}
    toolCalls={[{ id: 'read', toolUseId: 'read', type: 'tool_use', toolName: 'Read', timestamp: 1, input: { file_path: '/repo/read.ts' } }]}
    resultMap={new Map([['read', { id: 'result', toolUseId: 'read', type: 'tool_result', timestamp: 2, content: 'original snapshot', isError: false }]])}
    childToolCallsByParent={new Map()}
    mobileActivityDetails={mobileActivityDetails}
  />)
  expect(container.querySelector('.bg-\\[var\\(--color-btn-primary-bg\\)\\]')).toBeNull()
  expect(screen.getByText('Read')).toBeTruthy()
  if (mobileActivityDetails) {
    const plain = screen.getByTestId('mobile-plain-tool')
    expect(within(plain).queryByText('original snapshot')).toBeNull()
    fireEvent.click(within(plain).getByRole('button', { name: /Read/ }))
    expect(within(plain).getByText('original snapshot')).toBeTruthy()
    const copyButtons = within(plain).getAllByRole('button', { name: 'Copy' })
    fireEvent.click(copyButtons[1]!)
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith('original snapshot'))
  } else {
    fireEvent.click(screen.getByRole('button', { name: /View read content/ }))
    expect(container.textContent).toContain('original snapshot')
  }
  fireEvent.click(screen.getByRole('link', { name: '/repo/read.ts' }))
  await waitFor(() => expect(useWorkspacePanelStore.getState().previewTabsBySession['read-owner']?.[0]?.content).toBe('current version'))
})


it('mobile tool defaults collapsed and shows complete input and error output when expanded', () => {
  const longText = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n')
  const { container } = render(<ToolCallBlock toolName="Bash" input={{ command: 'echo test', timeout: 5000 }} result={{ content: longText, isError: true }} compact hideDecorativeIcon />)
  const plain = screen.getByTestId('mobile-plain-tool')
  expect(plain.textContent).not.toContain('line-49')
  fireEvent.click(within(plain).getByRole('button', { name: /Bash/ }))
  expect(plain.textContent).toContain('line-49')
  expect(plain.textContent).toContain('5000')
  expect(plain.textContent).toContain('Error Output')
  expect(container.querySelector('[data-shell-output]')).toBeNull()
  expect(within(plain).queryByRole('button', { name: 'Original tool view' })).toBeNull()
})

it('does not silently drop mixed structured output from mobile compact view', () => {
  render(<ToolCallBlock toolName="Read" input={{ file_path: '/repo/read.ts' }} result={{ content: [{ type: 'text', text: 'known text' }, { type: 'image', data: 'example' }], isError: false }} compact hideDecorativeIcon />)
  fireEvent.click(within(screen.getByTestId('mobile-plain-tool')).getByRole('button', { name: /Read/ }))
  expect(screen.getByText('Structured output is shown as complete raw data.')).toBeTruthy()
  expect(screen.getByTestId('mobile-plain-tool').textContent).toContain('known text')
  expect(screen.getByTestId('mobile-plain-tool').textContent).toContain('example')
})


it('mobile plain tool updates streaming input and complete output without changing the PC view', () => {
  const { rerender, container } = render(<ToolCallBlock toolName="Bash" input={{}} isPending partialInput="partial-live" compact hideDecorativeIcon />)
  fireEvent.click(within(screen.getByTestId('mobile-plain-tool')).getByRole('button', { name: /Bash/ }))
  expect(screen.getByTestId('mobile-plain-tool').textContent).toContain('partial-live')
  expect(screen.getByTestId('mobile-plain-tool').textContent).toContain('Running')
  rerender(<ToolCallBlock toolName="Bash" input={{ command: 'echo done' }} result={{ content: 'the complete output', isError: false }} compact hideDecorativeIcon />)
  expect(screen.getByTestId('mobile-plain-tool').textContent).toContain('the complete output')
  rerender(<ToolCallBlock toolName="Bash" input={{ command: 'echo done' }} result={{ content: 'the complete output', isError: false }} />)
  expect(container.querySelector('[data-testid="mobile-plain-tool"]')).toBeNull()
  const pcToggle = screen.getByRole('button', { name: /Bash/ })
  if (pcToggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(pcToggle)
  expect(container.querySelector('[data-shell-output]')?.textContent).toContain('the complete output')
})


it.each([false, true])('does not turn non-Read paths into file-preview links (mobile: %s)', (mobile) => {
  render(<ToolCallBlock sessionId="read-owner" toolName="Grep" input={{ file_path: '/repo' }} result={{ content: 'ok', isError: false }} compact hideDecorativeIcon={mobile} />)
  expect(screen.queryByRole('link', { name: '/repo' })).toBeNull()
  expect(getWorkspaceFile).not.toHaveBeenCalled()
})


it('PC Read output uses one header and one copy while retaining complete copy text', async () => {
  const text = Array.from({ length: 30 }, (_, i) => `line-${i}`).join('\n')
  render(<ToolCallBlock toolName="Read" input={{ file_path: '/repo/read.ts' }} result={{ content: text, isError: false }} />)
  fireEvent.click(screen.getByRole('button', { name: /View read content/ }))
  const outputHeader = screen.getByText('Tool Output').parentElement!.parentElement!
  expect(within(outputHeader).getAllByRole('button', { name: 'Copy' })).toHaveLength(1)
  expect(outputHeader.textContent).toContain('plaintext')
  fireEvent.click(within(outputHeader).getByRole('button', { name: 'Copy' }))
  await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(text))
  expect(screen.queryByText('line-29')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Show.*12/i }))
  expect(screen.getByText('line-29')).toBeTruthy()
})



it('mobile Read path opens owning workspace without toggling collapsed tool details', async () => {
  render(<ToolCallBlock sessionId="read-owner" toolName="Read" input={{ file_path: '/repo/read.ts' }} result={{ content: 'snapshot', isError: false }} compact hideDecorativeIcon />)
  const plain = screen.getByTestId('mobile-plain-tool')
  const toggle = within(plain).getByRole('button', { name: /Read/ })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(within(plain).getByRole('link', { name: '/repo/read.ts' }))
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await waitFor(() => expect(useWorkspacePanelStore.getState().previewTabsBySession['read-owner']?.[0]?.content).toBe('current version'))
})
