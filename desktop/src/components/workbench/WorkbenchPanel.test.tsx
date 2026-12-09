// @vitest-environment jsdom

import '@testing-library/jest-dom'
import legacyBackHelper from '../../../../mobile-app/app/src/main/assets/back-helper.js?raw'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../workspace/WorkspacePanel', () => ({
  WorkspacePanel: ({ sessionId, embedded, forceVisible, layout }: { sessionId: string; embedded?: boolean; forceVisible?: boolean; layout?: string }) => (
    <div
      data-testid="workspace-panel"
      data-embedded={embedded ? 'true' : 'false'}
      data-force-visible={forceVisible ? 'true' : 'false'}
      data-layout={layout}
    >
      workspace:{sessionId}
    </div>
  ),
}))

vi.mock('../browser/BrowserSurface', () => ({
  BrowserSurface: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="browser-surface">browser:{sessionId}</div>
  ),
}))

vi.mock('../browser/WebBrowserSurface', () => ({
  WebBrowserSurface: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="browser-surface">browser:{sessionId}</div>
  ),
}))

vi.mock('../change-review/ChangeReviewPanel', () => ({
  ChangeReviewPanel: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="change-review-panel">review:{sessionId}</div>
  ),
}))

import { WorkbenchPanel } from './WorkbenchPanel'
import { Modal } from '../ui/Modal'
import { handleMobileBack } from '../../hooks/useMobileBack'
import { useWorkspacePanelStore } from '../../stores/workspacePanelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useBrowserPanelStore } from '../../stores/browserPanelStore'
import { useTabStore } from '../../stores/tabStore'

const SESSION_ID = 'workbench-session'

beforeEach(() => {
  useWorkspacePanelStore.setState(useWorkspacePanelStore.getInitialState(), true)
  useBrowserPanelStore.setState(useBrowserPanelStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useSettingsStore.setState({ locale: 'en' })
  useWorkspacePanelStore.getState().openPanel(SESSION_ID)
})

afterEach(() => {
  cleanup()
  useWorkspacePanelStore.setState(useWorkspacePanelStore.getInitialState(), true)
  useBrowserPanelStore.setState(useBrowserPanelStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
})

describe('WorkbenchPanel', () => {
  it('lets the Android compatibility helper activate the real old workbench back button', () => {
    const previousHandler = window.ccHahaHandleBack
    const previousPath = window.location.pathname
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 200, height: 60 } as DOMRect)
    window.history.pushState({}, '', '/device/legacy-test/')
    delete window.ccHahaHandleBack
    try {
      render(<Modal open onClose={() => useWorkspacePanelStore.getState().closePanel(SESSION_ID)} variant="fullscreen"><WorkbenchPanel sessionId={SESSION_ID} mobile /></Modal>)
      act(() => { expect(window.eval(legacyBackHelper)).toBe('handled') })
      expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(false)
    } finally {
      rect.mockRestore()
      window.history.pushState({}, '', previousPath)
      window.ccHahaHandleBack = previousHandler
    }
  })

  it('uses the same close action for Android back while preserving the session', () => {
    useTabStore.getState().openTab(SESSION_ID, 'Chat', 'session')
    render(<Modal open onClose={() => useWorkspacePanelStore.getState().closePanel(SESSION_ID)} variant="fullscreen"><WorkbenchPanel sessionId={SESSION_ID} mobile /></Modal>)
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(false)
    expect(useTabStore.getState().activeTabId).toBe(SESSION_ID)
  })

  it('returns from the mobile reader without navigating away from the session', () => {
    render(<WorkbenchPanel sessionId={SESSION_ID} mobile />)
    expect(screen.getByTestId('workspace-panel')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand panel' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Browser' }))
    expect(screen.getByTestId('browser-surface')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }))
    expect(screen.getByTestId('workspace-panel')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to conversation' }))
    expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(false)
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it('renders the file workspace (embedded) in the default workspace mode', () => {
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    const workspace = screen.getByTestId('workspace-panel')
    expect(workspace).toHaveTextContent(`workspace:${SESSION_ID}`)
    expect(workspace).toHaveAttribute('data-embedded', 'true')
    expect(screen.queryByTestId('browser-surface')).not.toBeInTheDocument()
  })

  it('enters the workspace and removes ineffective panel actions in VS Code layout', () => {
    useWorkspacePanelStore.getState().setMode(SESSION_ID, 'browser')

    render(<WorkbenchPanel sessionId={SESSION_ID} layout="vscode" />)

    expect(useWorkspacePanelStore.getState().getMode(SESSION_ID)).toBe('workspace')
    expect(screen.getByTestId('workspace-panel')).toHaveAttribute('data-layout', 'vscode')
    expect(screen.getByTestId('workspace-panel')).toHaveAttribute('data-force-visible', 'true')
    expect(screen.queryByRole('button', { name: 'Expand panel' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
  })

  it('renders the native BrowserSurface in browser mode', () => {
    useWorkspacePanelStore.getState().setMode(SESSION_ID, 'browser')
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    expect(screen.getByTestId('browser-surface')).toHaveTextContent(`browser:${SESSION_ID}`)
    expect(screen.queryByTestId('workspace-panel')).not.toBeInTheDocument()
  })

  it('renders the dedicated review surface in review mode', () => {
    useWorkspacePanelStore.getState().setMode(SESSION_ID, 'review')
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    expect(screen.getByTestId('change-review-panel')).toHaveTextContent(`review:${SESSION_ID}`)
    expect(screen.queryByTestId('workspace-panel')).not.toBeInTheDocument()
  })

  it('reflects the active mode on the segmented control tabs', () => {
    useWorkspacePanelStore.getState().setMode(SESSION_ID, 'browser')
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    expect(screen.getByRole('tab', { name: 'Browser' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'false')
  })

  it('exposes a single compact workbench navigation landmark', () => {
    render(<WorkbenchPanel sessionId={SESSION_ID} variant="tab" />)

    const navigation = screen.getByTestId('workbench-navigation')
    expect(navigation).toHaveAttribute('aria-label', 'Workbench navigation')
    expect(navigation).toContainElement(screen.getByRole('button', { name: 'Back to conversation' }))
    expect(navigation).toContainElement(screen.getByRole('tablist', { name: 'Workbench mode' }))
    expect(navigation).toContainElement(screen.getByRole('button', { name: 'Close' }))
    expect(navigation.className).toContain('h-12')
    expect(screen.getByRole('tablist', { name: 'Workbench mode' }).className).not.toContain('border')
  })

  it('switching to the browser tab calls setMode("browser")', () => {
    render(<WorkbenchPanel sessionId={SESSION_ID} />)
    expect(useWorkspacePanelStore.getState().getMode(SESSION_ID)).toBe('workspace')

    fireEvent.click(screen.getByRole('tab', { name: 'Browser' }))

    expect(useWorkspacePanelStore.getState().getMode(SESSION_ID)).toBe('browser')
    expect(useBrowserPanelStore.getState().bySession[SESSION_ID]).toMatchObject({
      isOpen: true,
      url: '',
      history: [],
      historyIndex: -1,
      loading: false,
    })
  })

  it('switching to the files tab calls setMode("workspace")', () => {
    useWorkspacePanelStore.getState().setMode(SESSION_ID, 'browser')
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    fireEvent.click(screen.getByRole('tab', { name: 'Files' }))

    expect(useWorkspacePanelStore.getState().getMode(SESSION_ID)).toBe('workspace')
  })

  it('the close button closes the unified panel', () => {
    render(<WorkbenchPanel sessionId={SESSION_ID} />)
    expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(false)
  })

  it('the expand button promotes the current workbench into a main content tab', () => {
    useWorkspacePanelStore.getState().setMode(SESSION_ID, 'browser')
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    fireEvent.click(screen.getByRole('button', { name: 'Expand panel' }))

    expect(useTabStore.getState().activeTabId).toBe(`__workbench__${SESSION_ID}`)
    expect(useTabStore.getState().tabs).toEqual([
      {
        sessionId: `__workbench__${SESSION_ID}`,
        title: 'Workbench',
        type: 'workbench',
        status: 'idle',
        workbenchSessionId: SESSION_ID,
        sourceSessionId: SESSION_ID,
      },
    ])
  })

  it('carries the conversation opener origin into the expanded workbench tab', () => {
    useWorkspacePanelStore.setState({
      originBySession: {
        [SESSION_ID]: {
          sourceTurnKey: 'assistant-turn-3',
          sourceElementId: 'turn-change-opener-3',
        },
      },
    })
    render(<WorkbenchPanel sessionId={SESSION_ID} />)

    fireEvent.click(screen.getByRole('button', { name: 'Expand panel' }))

    expect(useTabStore.getState().tabs[0]).toMatchObject({
      sourceSessionId: SESSION_ID,
      sourceTurnKey: 'assistant-turn-3',
      sourceElementId: 'turn-change-opener-3',
    })
    expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(false)
    expect(useWorkspacePanelStore.getState().getOrigin(SESSION_ID)).toEqual({
      sourceTurnKey: 'assistant-turn-3',
      sourceElementId: 'turn-change-opener-3',
    })
  })

  it('renders the tab variant without a nested expand action', () => {
    const handleClose = vi.fn()
    render(<WorkbenchPanel sessionId={SESSION_ID} variant="tab" onClose={handleClose} />)

    expect(screen.queryByRole('button', { name: 'Expand panel' })).not.toBeInTheDocument()
    expect(screen.getByTestId('workspace-panel')).toHaveAttribute('data-force-visible', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    expect(handleClose).toHaveBeenCalledTimes(1)
    expect(useWorkspacePanelStore.getState().isPanelOpen(SESSION_ID)).toBe(true)
  })

  it('returns the tab variant to its source conversation', () => {
    useTabStore.getState().openTab(SESSION_ID, 'Conversation')
    const workbenchTabId = useTabStore.getState().openWorkbenchTab(SESSION_ID, 'Workbench')
    render(<WorkbenchPanel sessionId={SESSION_ID} variant="tab" />)

    fireEvent.click(screen.getByRole('button', { name: 'Back to conversation' }))

    expect(useTabStore.getState().activeTabId).toBe(SESSION_ID)
    expect(useTabStore.getState().tabs.some((tab) => tab.sessionId === workbenchTabId)).toBe(false)
  })
})
