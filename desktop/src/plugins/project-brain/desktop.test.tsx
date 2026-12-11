import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { projectBrainPlugin } from './desktop'

const mocks = vi.hoisted(() => ({ post: vi.fn(), getMessages: vi.fn(), getTurnCheckpoints: vi.fn() }))
vi.mock('@/api/client', () => ({ api: { post: mocks.post } }))
vi.mock('@/api/sessions', () => ({ sessionsApi: { getMessages: mocks.getMessages, getTurnCheckpoints: mocks.getTurnCheckpoints } }))
vi.mock('@/stores/chatStore', () => ({ useChatStore: (select: (state: unknown) => unknown) => select({ sessions: { s1: { messages: [{ type: 'user_text', content: '任务路径 A' }] } } }) }))
vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))

beforeEach(() => { mocks.post.mockReset(); mocks.getMessages.mockReset(); mocks.getTurnCheckpoints.mockReset() })
afterEach(() => cleanup())

describe('project brain navigation', () => {
  it('uses current session messages and changed files, then reveals the result', async () => {
    mocks.getMessages.mockResolvedValue({ messages: [{ type: 'user', content: 'first message' }] })
    mocks.getTurnCheckpoints.mockResolvedValue({ checkpoints: [{ target: { targetUserMessageId: 'm', userMessageIndex: 0 }, code: { available: true, filesChanged: ['work/file'] }, reportedFiles: [] }] })
    mocks.post.mockResolvedValue({ target_path: 'work/task' })
    const revealPath = vi.fn().mockResolvedValue(undefined)
    const Toolbar = projectBrainPlugin.contributions.find((item) => item.slot === 'navigator.toolbar')!.component
    render(<Toolbar sessionId="s1" projectPath="work" revealPath={revealPath} />)
    fireEvent.click(screen.getByRole('button', { name: 'uiPlugin.brain.currentTask' }))
    await waitFor(() => expect(revealPath).toHaveBeenCalledWith('work/task'))
    expect(mocks.post).toHaveBeenCalledWith('/api/sessions/s1/ui-project-brain', expect.objectContaining({ kind: 'current_task', messages: ['first message', '任务路径 A'], changedPaths: ['work/file'] }))
  })
  it('shows a failure when no task can be located', async () => {
    mocks.post.mockResolvedValue({ target_path: null, message: 'not found' })
    const Toolbar = projectBrainPlugin.contributions[0]!.component
    render(<Toolbar sessionId="s1" projectPath="work" revealPath={async () => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'uiPlugin.brain.personal' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('not found'))
  })
  it('uses only the latest navigation response', async () => {
    let resolveOld!: (value: unknown) => void
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve })).mockResolvedValueOnce({ target_path: 'new' })
    const revealPath = vi.fn().mockResolvedValue(undefined)
    const Toolbar = projectBrainPlugin.contributions[0]!.component
    render(<Toolbar sessionId="s1" projectPath="work" revealPath={revealPath} />)
    fireEvent.click(screen.getByRole('button', { name: 'uiPlugin.brain.personal' }))
    fireEvent.click(screen.getByRole('button', { name: 'uiPlugin.brain.tasks' }))
    await waitFor(() => expect(revealPath).toHaveBeenCalledWith('new'))
    await act(async () => resolveOld({ target_path: 'old' }))
    expect(revealPath).toHaveBeenCalledTimes(1)
  })
})


describe('project brain shared search', () => {
  it('uses the host query without a second search input and navigates only on request', async () => {
    mocks.post.mockResolvedValue({ hit_list: [{ target_path: 'work/task' }] })
    const revealPath = vi.fn().mockResolvedValue(undefined)
    const Search = projectBrainPlugin.contributions.find((item) => item.slot === 'navigator.panel')!.component
    const view = render(<Search sessionId="s1" projectPath="work" searchQuery="needle" revealPath={revealPath} />)
    expect(screen.queryByRole('textbox', { name: 'uiPlugin.brain.search' })).toBeNull()
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sessions/s1/ui-project-brain', expect.objectContaining({ action: 'search', query: 'needle' })))
    expect(revealPath).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'uiPlugin.brain.next' }))
    await waitFor(() => expect(revealPath).toHaveBeenCalledWith('work/task', expect.anything()))
    view.rerender(<Search sessionId="s1" projectPath="work" searchQuery="" revealPath={revealPath} />)
    expect(screen.queryByText('1/1')).toBeNull()
  })
  it('ignores a response from a previous session', async () => {
    let resolveOld!: (value: unknown) => void
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve })).mockResolvedValue({ hit_list: [] })
    const revealPath = vi.fn().mockResolvedValue(undefined)
    const Search = projectBrainPlugin.contributions.find((item) => item.slot === 'navigator.panel')!.component
    const view = render(<Search sessionId="s1" projectPath="work" searchQuery="needle" revealPath={revealPath} />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))
    view.rerender(<Search sessionId="s2" projectPath="work" searchQuery="needle" revealPath={revealPath} />)
    await act(async () => resolveOld({ hit_list: [{ target_path: 'old' }] }))
    fireEvent.click(screen.getByRole('button', { name: 'uiPlugin.brain.next' }))
    expect(revealPath).not.toHaveBeenCalled()
  })
})
