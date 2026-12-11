import { uiPluginRegistry } from '@/pluginHost/registry'
vi.mock('../../../../src/server/services/diagnosticsService', () => ({ diagnosticsService: {} }))
vi.mock('../../../../src/server/services/persistentStorageMigrations', () => ({ ensurePersistentStorageUpgraded: async () => {} }))
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { api } from '../../api/client'
// @ts-expect-error Test-only JavaScript bridge avoids typechecking the server in the desktop build.
import { DesktopUiPreferencesService } from '../../test/folderPreferenceTestService.js'
import { useProjectFoldersStore } from '../../stores/projectFoldersStore'
// @vitest-environment jsdom

// @ts-expect-error jsdom is installed in this workspace without local type declarations
import { JSDOM } from 'jsdom'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

if (typeof document === 'undefined') {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom

  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    MutationObserver: window.MutationObserver,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
}

type WorkspaceApiMocks = {
  getWorkspaceStatusMock: ReturnType<typeof vi.fn>
  getWorkspaceTreeMock: ReturnType<typeof vi.fn>
  searchWorkspaceMock: ReturnType<typeof vi.fn>
  getWorkspaceFileMock: ReturnType<typeof vi.fn>
  getWorkspaceDiffMock: ReturnType<typeof vi.fn>
  getTurnCheckpointDiffMock: ReturnType<typeof vi.fn>
  writeWorkspaceFileMock: ReturnType<typeof vi.fn>
  grantWorkspaceFileWriteAccessMock: ReturnType<typeof vi.fn>
  registerWorkspaceRootMock: ReturnType<typeof vi.fn>
}

var mocks: WorkspaceApiMocks | undefined
const workspacePreviewLineLimitForTests = vi.hoisted(() => 20)
const filesystemSearchMock = vi.hoisted(() => vi.fn())

vi.mock('../../api/filesystem', () => ({ filesystemApi: { search: filesystemSearchMock, browse: vi.fn() } }))

function getMocks() {
  if (!mocks) {
    throw new Error('Workspace API mocks were not initialized')
  }
  return mocks
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function setWorkspaceState(
  updater:
    | ReturnType<typeof useWorkspacePanelStore.getInitialState>
    | Parameters<typeof useWorkspacePanelStore.setState>[0],
) {
  await act(() => {
    useWorkspacePanelStore.setState(updater as Parameters<typeof useWorkspacePanelStore.setState>[0], true)
  })
}

async function setSettingsState(
  updater:
    | ReturnType<typeof useSettingsStore.getInitialState>
    | Parameters<typeof useSettingsStore.setState>[0],
) {
  await act(() => {
    useSettingsStore.setState(updater as Parameters<typeof useSettingsStore.setState>[0], true)
  })
}

async function flushReactWork() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function renderPanel(
  sessionId: string,
  props: { embedded?: boolean; forceVisible?: boolean; layout?: 'standard' | 'vscode' } = {},
) {
  let view!: ReturnType<typeof render>
  await act(async () => {
    view = render(<WorkspacePanel sessionId={sessionId} {...props} />)
    await Promise.resolve()
  })
  return view
}

async function clickElement(element: Element) {
  await act(async () => {
    fireEvent.click(element)
    await Promise.resolve()
  })
  await flushReactWork()
}

function findTextNodeContaining(container: Element, text: string) {
  const walker = document.createTreeWalker(container, 4)
  let current = walker.nextNode()
  while (current) {
    if (current.textContent?.includes(text)) return current
    current = walker.nextNode()
  }
  throw new Error(`Unable to find text node containing ${text}`)
}

async function selectWorkspaceCodeText(
  view: Awaited<ReturnType<typeof renderPanel>>,
  startLine: number,
  startText: string,
  endLine: number,
  endText: string,
) {
  const code = view.getByTestId('workspace-code')
  const startRow = code.querySelector(`[data-workspace-line-number="${startLine}"]`)
  const endRow = code.querySelector(`[data-workspace-line-number="${endLine}"]`)
  if (!startRow || !endRow) throw new Error('Selection rows were not rendered')

  Object.assign(code.parentElement?.parentElement ?? code, {
    getBoundingClientRect: () => ({
      left: 100,
      top: 24,
      right: 520,
      bottom: 420,
      width: 420,
      height: 396,
      x: 100,
      y: 24,
      toJSON: () => ({}),
    }),
  })

  const startNode = findTextNodeContaining(startRow, startText)
  const endNode = findTextNodeContaining(endRow, endText)
  const startOffset = startNode.textContent?.indexOf(startText) ?? -1
  const endOffset = (endNode.textContent?.indexOf(endText) ?? -1) + endText.length
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  Object.assign(range, {
    getBoundingClientRect: () => ({
      left: 120,
      top: 100,
      right: 240,
      bottom: 118,
      width: 120,
      height: 18,
      x: 120,
      y: 100,
      toJSON: () => ({}),
    }),
  })

  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)

  await act(async () => {
    fireEvent.mouseUp(code, { clientX: 180, clientY: 122 })
    await Promise.resolve()
  })
  await flushReactWork()
}

async function selectRenderedText(container: Element, text: string, target?: Element) {
  const textNode = findTextNodeContaining(container, text)
  const startOffset = textNode.textContent?.indexOf(text) ?? -1
  const range = document.createRange()
  range.setStart(textNode, startOffset)
  range.setEnd(textNode, startOffset + text.length)
  Object.assign(range, {
    getBoundingClientRect: () => ({
      left: 130,
      top: 60,
      right: 260,
      bottom: 78,
      width: 130,
      height: 18,
      x: 130,
      y: 60,
      toJSON: () => ({}),
    }),
  })
  Object.assign(target ?? container, {
    getBoundingClientRect: () => ({
      left: 100,
      top: 24,
      right: 520,
      bottom: 420,
      width: 420,
      height: 396,
      x: 100,
      y: 24,
      toJSON: () => ({}),
    }),
  })

  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)

  await act(async () => {
    fireEvent.mouseUp(target ?? container, { clientX: 190, clientY: 80 })
    await Promise.resolve()
  })
  await flushReactWork()
}

function classNameContains(element: Element | null, needle: string) {
  let current = element
  while (current) {
    if (typeof current.className === 'string' && current.className.includes(needle)) {
      return true
    }
    current = current.parentElement
  }
  return false
}

type SvgMeasurementPrototype = SVGElement & {
  getBBox?: () => { x: number; y: number; width: number; height: number }
  getComputedTextLength?: () => number
}

function ensureMermaidSvgMeasurementStubs() {
  const svgPrototype = SVGElement.prototype as SvgMeasurementPrototype

  if (!svgPrototype.getBBox) {
    Object.defineProperty(svgPrototype, 'getBBox', {
      configurable: true,
      value: () => ({
        x: 0,
        y: 0,
        width: 120,
        height: 24,
      }),
    })
  }

  if (!svgPrototype.getComputedTextLength) {
    Object.defineProperty(svgPrototype, 'getComputedTextLength', {
      configurable: true,
      value: () => 96,
    })
  }
}

vi.mock('../../api/sessions', () => ({
  sessionsApi: (() => {
    if (!mocks) {
      mocks = {
        getWorkspaceStatusMock: vi.fn(),
        getWorkspaceTreeMock: vi.fn(),
        searchWorkspaceMock: vi.fn(),
        getWorkspaceFileMock: vi.fn(),
        getWorkspaceDiffMock: vi.fn(),
        getTurnCheckpointDiffMock: vi.fn(),
        writeWorkspaceFileMock: vi.fn(),
        grantWorkspaceFileWriteAccessMock: vi.fn(),
        registerWorkspaceRootMock: vi.fn(),
      }
    }

    return {
      getWorkspaceStatus: mocks.getWorkspaceStatusMock,
      getWorkspaceTree: mocks.getWorkspaceTreeMock,
      searchWorkspace: mocks.searchWorkspaceMock,
      getWorkspaceFile: mocks.getWorkspaceFileMock,
      getWorkspaceDiff: mocks.getWorkspaceDiffMock,
      getTurnCheckpointDiff: mocks.getTurnCheckpointDiffMock,
      writeWorkspaceFile: mocks.writeWorkspaceFileMock,
      grantWorkspaceFileWriteAccess: mocks.grantWorkspaceFileWriteAccessMock,
      registerWorkspaceRoot: mocks.registerWorkspaceRootMock,
    }
  })(),
}))

vi.mock('../../api/openTargets', () => ({
  openTargetsApi: {
    list: vi.fn().mockResolvedValue({ platform: 'darwin', targets: [], primaryTargetId: null, cachedAt: 0, ttlMs: 60000 }),
    open: vi.fn().mockResolvedValue({ ok: true, targetId: '', path: '' }),
  },
}))

vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn().mockResolvedValue(undefined) }))

vi.mock('./WorkspaceCodeSurface', async (importOriginal) => ({
  ...await importOriginal<typeof import('./WorkspaceCodeSurface')>(),
  WORKSPACE_PREVIEW_LINE_LIMIT: workspacePreviewLineLimitForTests,
}))

import { useSettingsStore } from '../../stores/settingsStore'
import { useChatStore } from '../../stores/chatStore'
import { useWorkspaceChatContextStore } from '../../stores/workspaceChatContextStore'
import { useWorkspacePanelStore } from '../../stores/workspacePanelStore'
import type { WorkspaceComparison, WorkspaceComparisonSide, WorkspaceDiffResult } from '../../api/sessions'
import { useBrowserPanelStore } from '../../stores/browserPanelStore'
import { useUIStore } from '../../stores/uiStore'
import { getServerBaseUrl } from '../../lib/desktopRuntime'
import { WorkspacePanel } from './WorkspacePanel'
import {
  createWorkspaceComparisonSession,
  editWorkspaceComparisonSide,
} from './workspaceComparisonSession'

function editableComparisonSide(
  content: string,
  overrides: Partial<WorkspaceComparisonSide> = {},
): WorkspaceComparisonSide {
  return {
    source: { kind: 'working_tree', path: 'src/edit.ts', revision: `fp:${content}` },
    exists: true,
    state: 'ok',
    content,
    contentFingerprint: `fp:${content}`,
    requestedEncoding: 'auto',
    actualEncoding: 'utf8',
    bom: 'none',
    lineEnding: content.includes('\n') ? 'lf' : 'none',
    writable: true,
    ...overrides,
  }
}

function editableComparison(path = 'src/edit.ts'): WorkspaceComparison {
  return {
    schemaVersion: 1,
    left: editableComparisonSide('old\n', {
      source: { kind: 'git_head', path, revision: 'baseline' },
      writable: false,
      readOnlyReason: 'Git HEAD is read-only.',
    }),
    right: editableComparisonSide('new\n', {
      source: { kind: 'working_tree', path, revision: 'working' },
    }),
  }
}

function dirtyComparisonSession(path = 'src/edit.ts') {
  return editWorkspaceComparisonSide(createWorkspaceComparisonSession(editableComparison(path))!, 'right', 'edited\n')
}

describe('WorkspacePanel', () => {
  const workspaceInitialState = useWorkspacePanelStore.getInitialState()
  const workspaceChatInitialState = useWorkspaceChatContextStore.getInitialState()
  const browserInitialState = useBrowserPanelStore.getState()
  const settingsInitialState = useSettingsStore.getInitialState()
  const chatInitialState = useChatStore.getInitialState()

  let foldersConfigDir: string
  let folderWrites: Promise<unknown>[]
  let previousConfigDir: string | undefined
  beforeEach(async () => {
    previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    foldersConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-ui-test-'))
    process.env.CLAUDE_CONFIG_DIR = foldersConfigDir
    const service = new DesktopUiPreferencesService()
    folderWrites = []
    vi.spyOn(api, 'post').mockImplementation((_url, body) => {
      const write = service.updateProjectFolders(body as Record<string, unknown>).then((projectFolders: unknown) => ({ ok: true, projectFolders }))
      folderWrites.push(write)
      return write as never
    })
    vi.clearAllMocks()
    filesystemSearchMock.mockReset().mockResolvedValue({ currentPath: '', parentPath: '', entries: [] })
    useProjectFoldersStore.setState({ projects: {}, legacyClaimedBy: '/claimed' })
    ensureMermaidSvgMeasurementStubs()
    await setWorkspaceState(workspaceInitialState)
    useBrowserPanelStore.setState(browserInitialState, true)
    useChatStore.setState(chatInitialState, true)
    useWorkspaceChatContextStore.setState(workspaceChatInitialState, true)
    await setSettingsState({ ...settingsInitialState, locale: 'en' })

    getMocks().getWorkspaceStatusMock.mockImplementation(async (sessionId: string) =>
      useWorkspacePanelStore.getState().statusBySession[sessionId] ?? {
        state: 'ok',
        workDir: '/repo',
        repoName: 'repo',
        branch: 'main',
        isGitRepo: true,
        changedFiles: [],
      },
    )
    getMocks().getWorkspaceTreeMock.mockImplementation(async (sessionId: string, path = '') =>
      useWorkspacePanelStore.getState().treeBySessionPath[sessionId]?.[path] ?? {
        state: 'ok',
        path,
        entries: [],
      },
    )
    getMocks().registerWorkspaceRootMock.mockImplementation(async (_sessionId: string, path: string) => ({ path }))
    getMocks().grantWorkspaceFileWriteAccessMock.mockImplementation(async (_sessionId: string, path: string) => ({ path }))
  })

  afterEach(async () => {
    cleanup()
    await setWorkspaceState(workspaceInitialState)
    useBrowserPanelStore.setState(browserInitialState, true)
    useChatStore.setState(chatInitialState, true)
    useWorkspaceChatContextStore.setState(workspaceChatInitialState, true)
    await setSettingsState(settingsInitialState)
    await Promise.allSettled(folderWrites)
    vi.restoreAllMocks()
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    await fs.rm(foldersConfigDir, { recursive: true, force: true })
  })

  it('shares the file search with plugins and removes them from version management', async () => {
    const dispose = uiPluginRegistry.register({ id: 'test-search-context', name: 'Test', defaultEnabled: true, contributions: [{ id: 'search', slot: 'navigator.panel', fileTreeOnly: true, component: ({ searchQuery }) => <span>Plugin query: {searchQuery}</span> }] })
    try {
      await act(() => useWorkspacePanelStore.getState().openPanel('plugin-session'))
      const view = await renderPanel('plugin-session')
      fireEvent.change(view.getByPlaceholderText('Search all files...'), { target: { value: 'needle' } })
      expect(view.getByText('Plugin query: needle')).toBeTruthy()
      await clickElement(view.getByRole('tab', { name: 'Source control' }))
      expect(view.queryByText('Plugin query: needle')).toBeNull()
    } finally { cleanup(); dispose() }
  })

  it('lets a plugin reveal a nested folder using the real tree actions', async () => {
    const trees: Record<string, { name: string; path: string; isDirectory: boolean }[]> = {
      '': [{ name: 'src', path: 'src', isDirectory: true }],
      src: [{ name: 'nested', path: 'src/nested', isDirectory: true }],
    }
    getMocks().getWorkspaceTreeMock.mockImplementation(async (_sessionId: string, treePath = '') => ({ state: 'ok', path: treePath, entries: trees[treePath] ?? [] }))
    const dispose = uiPluginRegistry.register({ id: 'test-reveal', name: 'Test', defaultEnabled: true, contributions: [{ id: 'button', slot: 'navigator.toolbar', component: ({ revealPath }) => <button onClick={() => void revealPath('/repo/src/nested')}>Plugin reveal</button> }] })
    try {
      await act(() => useWorkspacePanelStore.getState().openPanel('plugin-session'))
      const view = await renderPanel('plugin-session')
      await clickElement(view.getByText('Plugin reveal'))
      await waitFor(() => expect(view.getByText('nested').closest('button')?.getAttribute('aria-current')).toBe('location'))
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('plugin-session', 'src')
    } finally { cleanup(); dispose() }
  })

  it('stays hidden when the panel is closed', async () => {
    const view = await renderPanel('session-hidden')

    expect(view.queryByTestId('workspace-panel')).toBeNull()
  })

  it('opens a readable file from changed files and switches to diff on demand', async () => {
    const statusRequest = deferred<{
      state: 'ok'
      workDir: string
      repoName: string
      branch: string
      isGitRepo: true
      changedFiles: Array<{
        path: string
        status: 'modified'
        additions: number
        deletions: number
      }>
    }>()
    const diffRequest = deferred<WorkspaceDiffResult & { state: 'ok'; diff: string }>()
    const fileRequest = deferred<{
      state: 'ok'
      path: string
      previewType: 'text'
      content: string
      language: string
      size: number
    }>()

    getMocks().getWorkspaceStatusMock.mockReturnValue(statusRequest.promise)
    getMocks().getWorkspaceDiffMock.mockReturnValue(diffRequest.promise)
    getMocks().getWorkspaceFileMock.mockReturnValue(fileRequest.promise)

    await act(() => {
      useWorkspacePanelStore.getState().openPanel('session-changed')
      useWorkspacePanelStore.getState().setActiveView('session-changed', 'changed')
    })

    const view = await renderPanel('session-changed')

    const compactPanel = view.getByTestId('workspace-panel')
    expect(compactPanel.style.width).toBe('520px')
    expect(compactPanel.style.maxWidth).toBe('36%')
    expect(compactPanel.style.minWidth).toBe('min(340px, 40%)')

    await waitFor(() => {
      expect(getMocks().getWorkspaceStatusMock).toHaveBeenCalledWith('session-changed')
    })

    await act(async () => {
      statusRequest.resolve({
        state: 'ok',
        workDir: '/repo',
        repoName: 'repo',
        branch: 'main',
        isGitRepo: true,
        changedFiles: [
          {
            path: 'src/app.ts',
            status: 'modified',
            additions: 4,
            deletions: 1,
          },
        ],
      })
      await statusRequest.promise
    })

    expect(view.getByPlaceholderText('Filter changed files...')).toBeTruthy()
    await clickElement(view.getByRole('button', { name: 'Expand all' }))

    await waitFor(() => {
      expect(view.container.querySelector('[data-workspace-file-path="src/app.ts"]')).toBeTruthy()
    })
    await clickElement(view.container.querySelector('[data-workspace-file-path="src/app.ts"]')!)

    await waitFor(() => {
      expect(getMocks().getWorkspaceFileMock).toHaveBeenCalledWith('session-changed', 'src/app.ts')
    })

    await act(async () => {
      fileRequest.resolve({
        state: 'ok',
        path: 'src/app.ts',
        previewType: 'text',
        content: 'console.log("new")',
        language: 'typescript',
        size: 18,
      })
      await fileRequest.promise
    })

    expect(view.getByTestId('workspace-code').textContent).toContain('console.log("new")')
    await clickElement(view.getByRole('button', { name: 'View diff' }))

    await waitFor(() => {
      expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledWith('session-changed', 'src/app.ts')
    })

    await act(async () => {
      const comparison: WorkspaceComparison = {
        schemaVersion: 1,
        left: {
          source: { kind: 'git_head', path: 'src/app.ts', revision: 'sha256:left' },
          exists: true,
          state: 'ok',
          content: 'console.log("old")\n',
          contentFingerprint: 'sha256:left',
          size: 19,
          requestedEncoding: 'auto',
          actualEncoding: 'utf8',
          bom: 'none',
          lineEnding: 'lf',
          writable: false,
          readOnlyReason: 'Git HEAD baselines are read-only.',
        },
        right: {
          source: { kind: 'working_tree', path: 'src/app.ts', revision: 'sha256:right' },
          exists: true,
          state: 'ok',
          content: 'console.log("new")\n',
          contentFingerprint: 'sha256:right',
          size: 19,
          requestedEncoding: 'auto',
          actualEncoding: 'utf8',
          bom: 'none',
          lineEnding: 'lf',
          writable: true,
        },
      }
      diffRequest.resolve({
        state: 'ok',
        path: 'src/app.ts',
        diff: '@@ -1 +1 @@\n-console.log("old")\n+console.log("new")',
        comparison,
      })
      await diffRequest.promise
    })

    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('console.log("new")')
    })
    expect(view.getByTestId('workspace-side-by-side-diff-scroll')).toBeTruthy()
    const replacementRow = view.getAllByText('console.log("new")')
      .map((node) => node.closest('[data-side-by-side-row]'))
      .find(Boolean)
    expect(replacementRow?.querySelector('[data-diff-cell][data-side="old"]')?.textContent).toContain('console.log("old")')
    expect(replacementRow?.querySelector('[data-diff-cell][data-side="new"]')?.textContent).toContain('console.log("new")')
    expect(useWorkspacePanelStore.getState().previewTabsBySession['session-changed']?.find((tab) => (
      tab.id === 'diff:src/app.ts'
    ))?.comparison?.right.content).toBe('console.log("new")\n')
    expect(view.getByRole('tablist', { name: 'Preview tabs' })).toBeTruthy()
    const previewHeader = view.getByTestId('workspace-preview-header')
    expect(previewHeader.textContent).toContain('src/app.ts')
    expect(previewHeader.textContent).toContain('+4')
    expect(previewHeader.textContent).toContain('-1')
    expect(view.queryByTestId('workspace-review-toolbar')).toBeNull()
    expect(view.getByTestId('workspace-review-layout').className).toContain('flex-col')
    expect(view.getByTestId('workspace-review-layout').className).toContain('overflow-hidden')
    expect(view.getByTestId('workspace-preview-column').className).toContain('min-h-0')
    expect(view.getByTestId('workspace-preview-column').className).toContain('overflow-hidden')
    expect(previewHeader.textContent).not.toContain('DIFF')
    expect(view.getByRole('tab', { name: 'File tree' }).getAttribute('aria-selected')).toBe('false')
    expect(view.getByRole('tab', { name: /View files/ }).getAttribute('aria-selected')).toBe('false')
    expect(view.getByRole('tab', { name: 'Side-by-side comparison' }).getAttribute('aria-selected')).toBe('true')
    expect(view.getByTestId('workspace-file-navigator').className).toContain('hidden')
    expect(view.getByTestId('workspace-file-navigator-header')).toBeTruthy()
    expect(view.queryByText('1 file')).toBeNull()
    const expandedPanel = view.getByTestId('workspace-panel')
    expect(expandedPanel.style.width).toBe('860px')
    expect(expandedPanel.style.maxWidth).toBe('min(62%, calc(100% - 328px))')
    expect(expandedPanel.style.minWidth).toBe('min(420px, 54%)')
  })

  it('opens workspace comparison as its own view without treating a turn checkpoint as editable workspace state', async () => {
    const sessionId = 'session-workspace-comparison-view'
    const path = 'src/app.ts'
    const checkpointPath = 'docs/turn-note.md'
    const comparison = editableComparison(path)
    getMocks().getTurnCheckpointDiffMock.mockResolvedValue({
      state: 'ok',
      path: checkpointPath,
      diff: '@@ -1 +1 @@\n-before\n+after',
    })
    getMocks().getWorkspaceDiffMock.mockResolvedValue({
      state: 'ok',
      path,
      diff: '@@ -1 +1 @@\n-old\n+new',
      comparison,
    })
    await setWorkspaceState((state) => ({
      ...state,
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [{ path, status: 'modified', additions: 1, deletions: 1 }],
        },
      },
    }))
    await act(async () => {
      await useWorkspacePanelStore.getState().openPreview(
        sessionId,
        checkpointPath,
        'diff',
        undefined,
        undefined,
        { kind: 'turn', targetUserMessageId: 'message-1', userMessageIndex: 2 },
      )
    })

    const view = await renderPanel(sessionId)

    await waitFor(() => {
      expect(view.getByRole('tab', { name: /View files/ }).getAttribute('aria-selected')).toBe('true')
    })
    expect(view.getByRole('tab', { name: 'Side-by-side comparison' }).getAttribute('aria-selected')).toBe('false')
    expect(getMocks().getTurnCheckpointDiffMock).toHaveBeenCalledWith(sessionId, 'message-1', checkpointPath, 2)
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
    expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession[sessionId])
      .toBe(`diff:${checkpointPath}:turn:message-1`)
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId])
      .not.toContainEqual(expect.objectContaining({ id: `diff:${path}` }))

    await clickElement(view.getByRole('tab', { name: 'Side-by-side comparison' }))

    await waitFor(() => {
      expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledWith(sessionId, path)
    })
    expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledTimes(1)
    expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession[sessionId]).toBe(`diff:${path}`)
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.find((tab) => tab.id === `diff:${path}`)).toMatchObject({
      kind: 'diff',
      diffSource: { kind: 'workspace' },
      comparison: {
        left: { writable: false },
        right: { writable: true },
      },
    })
    expect(view.getByRole('tab', { name: 'Side-by-side comparison' }).getAttribute('aria-selected')).toBe('true')
    expect(view.getByRole('tab', { name: /View files/ }).getAttribute('aria-selected')).toBe('false')
  })

  it('silently preloads only the active changed file and reuses it on the first comparison click', async () => {
    const sessionId = 'session-workspace-comparison-preload'
    const path = 'src/app.ts'
    const comparison = editableComparison(path)
    getMocks().getWorkspaceFileMock.mockResolvedValue({
      state: 'ok',
      path,
      content: 'new\n',
      language: 'typescript',
      size: 4,
    })
    getMocks().getWorkspaceDiffMock.mockResolvedValue({
      state: 'ok',
      path,
      diff: '@@ -1 +1 @@\n-old\n+new',
      comparison,
    })
    await setWorkspaceState((state) => ({
      ...state,
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [
            { path: '_local/generated.tmp', status: 'untracked', additions: 1, deletions: 0 },
            { path, status: 'modified', additions: 1, deletions: 1 },
          ],
        },
      },
    }))
    await act(async () => {
      await useWorkspacePanelStore.getState().openPreview(sessionId, path, 'file')
    })

    const view = await renderPanel(sessionId)

    await waitFor(() => {
      expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledWith(sessionId, path)
    })
    expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledTimes(1)
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalledWith(sessionId, '_local/generated.tmp')
    expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession[sessionId]).toBe(`file:${path}`)
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId])
      .not.toContainEqual(expect.objectContaining({ id: `diff:${path}` }))

    await clickElement(view.getByRole('tab', { name: 'Side-by-side comparison' }))

    await waitFor(() => {
      expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession[sessionId]).toBe(`diff:${path}`)
    })
    expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledTimes(1)
  })

  it('disables workspace comparison when no changed file can be compared', async () => {
    const sessionId = 'session-workspace-comparison-empty'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
    }))

    const view = await renderPanel(sessionId)

    expect((view.getByRole('tab', { name: 'Side-by-side comparison' }) as HTMLButtonElement).disabled).toBe(true)
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
  })

  it('restores and renders an extra mounted folder alongside the current workspace tree', async () => {
    const sessionId = 'session-mounted-root'
    const root = 'G:/project-brain'
    await useProjectFoldersStore.getState().addMountedRoot('/repo', root)
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true },
      },
      treeBySessionPath: {
        [sessionId]: {
          '': { state: 'ok', path: '', entries: [{ name: 'src', path: 'src', isDirectory: true }] },
          [root]: { state: 'ok', path: root, entries: [{ name: 'index.md', path: `${root}\\index.md`, isDirectory: false }] },
        },
      },
    }))

    const view = await renderPanel(sessionId)
    expect(await view.findByText('project-brain')).not.toBeNull()
    expect(await view.findByText('index.md')).not.toBeNull()
    await waitFor(() => expect(getMocks().registerWorkspaceRootMock).toHaveBeenCalledWith(sessionId, root))
  })

  it.each(['G:/fixtures/attached', '//fixture-server/share/attached'])('pins an attached subdirectory under %s and opens its file through the shortcut', async (root) => {
    const sessionId = `attached-pin-${root}`
    const directory = `${root}/docs`
    const file = `${directory}/guide.md`
    await useProjectFoldersStore.getState().addMountedRoot('/repo', root)
    getMocks().getWorkspaceFileMock.mockResolvedValue({ state: 'ok', path: file, content: '# Attached guide', language: 'markdown', size: 16 })
    await setWorkspaceState((state) => ({ ...state,
      panelBySession: { [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true } },
      treeBySessionPath: { [sessionId]: {
        '': { state: 'ok', path: '', entries: [{ name: 'local.txt', path: 'local.txt', isDirectory: false }] },
        [root]: { state: 'ok', path: root, entries: [{ name: 'docs', path: directory, isDirectory: true }] },
        [directory]: { state: 'ok', path: directory, entries: [{ name: 'guide.md', path: file, isDirectory: false }] },
      } },
    }))
    const view = await renderPanel(sessionId)
    fireEvent.contextMenu((await view.findByText('docs')).closest('button')!)
    fireEvent.click(view.getByRole('menuitem', { name: 'Pin to top' }))
    const favorites = await view.findByRole('region', { name: 'Pinned folders' })
    expect(useProjectFoldersStore.getState().projects['/repo']?.pinnedFolders).toEqual([{ path: directory, label: 'docs' }])
    expect(favorites.compareDocumentPosition(view.getByText('local.txt')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await clickElement(within(favorites).getByText('docs').closest('button')!)
    await clickElement((await within(favorites).findByText('guide.md')).closest('button')!)
    await waitFor(() => expect(getMocks().getWorkspaceFileMock.mock.calls.some((call) => call[0] === sessionId && call[1] === file)).toBe(true))
    expect(getMocks().registerWorkspaceRootMock).toHaveBeenCalledWith(sessionId, root)
    expect((await view.findByTestId('workspace-preview-header')).textContent).toContain(file)
  })

  it('shows a failed attached root registration without loading its tree', async () => {
    const sessionId = 'attached-registration-error'
    const root = '/fixtures/unavailable'
    await useProjectFoldersStore.getState().addMountedRoot('/repo', root)
    getMocks().registerWorkspaceRootMock.mockRejectedValueOnce(new Error('Fixture folder unavailable'))
    await setWorkspaceState((state) => ({ ...state, panelBySession: { [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true } } }))
    const view = await renderPanel(sessionId)
    expect(await view.findByText('Fixture folder unavailable')).toBeTruthy()
    expect(getMocks().getWorkspaceTreeMock).not.toHaveBeenCalledWith(sessionId, root)
  })

  it('reports no matching files when all search matches are hidden and updates the count when shown', async () => {
    const sessionId = 'hidden-only-search'
    getMocks().searchWorkspaceMock.mockResolvedValue({ state: 'ok', query: 'guide', truncated: false, entries: [
      { name: 'guide.md', path: '.cache/guide.md', isDirectory: false },
      { name: 'guide.txt', path: '_local/guide.txt', isDirectory: false },
    ] })
    await setWorkspaceState((state) => ({ ...state, panelBySession: { [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true } } }))
    const view = await renderPanel(sessionId)
    fireEvent.change(view.getByPlaceholderText('Search all files...'), { target: { value: 'guide' } })
    expect(await view.findByText('No matching files')).toBeTruthy()
    expect(view.queryByText('guide.md')).toBeNull()
    expect(view.queryByText('2 search results')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Show hidden folders' }))
    expect(await view.findByText('2 search results')).toBeTruthy()
    expect(view.getByText('guide.md')).toBeTruthy()
    expect(view.getByText('guide.txt')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Hide special folders' }))
    expect(await view.findByText('No matching files')).toBeTruthy()
  })

  it('searches attached roots through the filesystem API and merges their matches with workspace results', async () => {
    const sessionId = 'attached-global-search'
    const root = '/fixtures/attached-search'
    await useProjectFoldersStore.getState().addMountedRoot('/repo', root)
    getMocks().searchWorkspaceMock.mockResolvedValue({ state: 'ok', query: 'guide', truncated: false, entries: [
      { name: 'guide-local.md', path: 'guide-local.md', isDirectory: false },
    ] })
    filesystemSearchMock.mockResolvedValue({ currentPath: root, parentPath: '/fixtures', entries: [
      { name: 'guide-external.md', path: `${root}/docs/guide-external.md`, relativePath: 'docs/guide-external.md', isDirectory: false },
      { name: 'guide-folder', path: `${root}/guide-folder`, isDirectory: true },
    ] })
    await setWorkspaceState((state) => ({ ...state, panelBySession: { [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true } } }))
    const view = await renderPanel(sessionId)
    fireEvent.change(view.getByPlaceholderText('Search all files...'), { target: { value: 'guide' } })
    expect(await view.findByText('2 search results')).toBeTruthy()
    expect(view.getByText('guide-external.md')).toBeTruthy()
    expect(view.getByText('guide-local.md')).toBeTruthy()
    expect(view.queryByText('guide-folder')).toBeNull()
    expect(filesystemSearchMock).toHaveBeenCalledWith('guide', root)
    expect(getMocks().searchWorkspaceMock).toHaveBeenCalledWith(sessionId, 'guide')
    expect(getMocks().registerWorkspaceRootMock).toHaveBeenCalledWith(sessionId, root)
  })

  it('reports a rejected folder pin instead of silently closing the menu', async () => {
    const sessionId = 'rejected-folder-pin'
    await setWorkspaceState((state) => ({ ...state,
      panelBySession: { [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true } },
      treeBySessionPath: { [sessionId]: {
        '': { state: 'ok', path: '', entries: [{ name: 'outside', path: '/outside', isDirectory: true }] },
      } },
    }))
    const view = await renderPanel(sessionId)
    fireEvent.contextMenu((await view.findByText('outside')).closest('button')!)
    fireEvent.click(view.getByRole('menuitem', { name: 'Pin to top' }))
    await waitFor(() => expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'error', message: 'Pin to top: Error' }))
    expect(view.queryByRole('region', { name: 'Pinned folders' })).toBeNull()
  })

  it('hides special directories, pins a folder at the top and retains preferences on remount', async () => {
    const sessionId = 'folder-shortcuts'
    await setWorkspaceState((state) => ({ ...state,
      panelBySession: { [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true } },
      treeBySessionPath: { [sessionId]: {
        '': { state: 'ok', path: '', entries: [
          { name: 'docs', path: 'docs', isDirectory: true },
          { name: '.cache', path: '.cache', isDirectory: true },
          { name: '_local', path: '_local', isDirectory: true },
          { name: '.env', path: '.env', isDirectory: false },
        ] },
        '/repo/docs': { state: 'ok', path: '/repo/docs', entries: [
          { name: 'guide.md', path: '/repo/docs/guide.md', isDirectory: false },
          { name: '_nested', path: '/repo/docs/_nested', isDirectory: true },
        ] },
      } },
    }))
    const view = await renderPanel(sessionId)
    expect(await view.findByText('docs')).not.toBeNull()
    expect(view.queryByText('.cache')).toBeNull()
    expect(view.queryByText('_local')).toBeNull()
    expect(view.getByText('.env')).not.toBeNull()
    fireEvent.contextMenu(view.getByText('docs').closest('button')!)
    fireEvent.click(view.getByRole('menuitem', { name: 'Pin to top' }))
    const favorites = await view.findByRole('region', { name: 'Pinned folders' })
    fireEvent.click(within(favorites).getByText('docs').closest('button')!)
    expect(await within(favorites).findByText('guide.md')).not.toBeNull()
    expect(within(favorites).queryByText('_nested')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Show hidden folders' }))
    expect(await view.findByText('_local')).not.toBeNull()
    expect(within(favorites).getByText('_nested')).not.toBeNull()
    view.unmount()
    const reopened = await renderPanel(sessionId)
    expect(await reopened.findByRole('region', { name: 'Pinned folders' })).not.toBeNull()
    expect(reopened.getByText('_local')).not.toBeNull()
    fireEvent.contextMenu(within(reopened.getByRole('region', { name: 'Pinned folders' })).getByText('docs').closest('button')!)
    fireEvent.click(reopened.getByRole('menuitem', { name: 'Unpin folder' }))
    await waitFor(() => expect(reopened.queryByRole('region', { name: 'Pinned folders' })).toBeNull())
  })

  it.each([
    ['diff:src/app.ts', 'modified', 'Modified'],
    ['file:src/app.ts', 'added', 'Added'],
  ] as const)('marks the changed row active for %s and localizes its %s status', async (activeTabId, status, statusLabel) => {
    const sessionId = `session-active-${status}`
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [{ path: 'src/app.ts', status, additions: 2, deletions: 1 }],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: activeTabId,
          path: 'src/app.ts',
          kind: activeTabId.startsWith('diff:') ? 'diff' : 'file',
          title: 'app.ts',
          state: 'ok',
          ...(activeTabId.startsWith('diff:')
            ? { diff: '@@ -1 +1 @@\n-old\n+new' }
            : { content: 'const app = true', language: 'typescript', size: 16 }),
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        [sessionId]: activeTabId,
      },
    }))

    const view = await renderPanel(sessionId)
    await clickElement(view.getByRole('button', { name: 'Expand all' }))
    const row = view.container.querySelector('[data-workspace-file-path="src/app.ts"]')
    if (!row) throw new Error('Changed file row was not rendered')
    expect(row.getAttribute('aria-current')).toBe('true')
    expect(row.className).toContain('bg-[var(--color-info-container)]')
    expect(view.getByLabelText(statusLabel).textContent).toBe(status === 'modified' ? 'M' : 'A')
  })

  it('keeps the status badge but hides unavailable diff counts in the tree and preview', async () => {
    const sessionId = 'session-unavailable-stats'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true } },
      statusBySession: { ...state.statusBySession, [sessionId]: {
        state: 'ok', workDir: '/repo', repoName: 'repo', branch: null, isGitRepo: false, vcs: 'svn',
        changedFiles: [{ path: 'src/app.ts', status: 'modified', additions: 0, deletions: 0, statsUnavailable: true }],
      } },
      previewTabsBySession: { ...state.previewTabsBySession, [sessionId]: [{
        id: 'file:src/app.ts', path: 'src/app.ts', kind: 'file', title: 'app.ts', state: 'ok',
        content: 'const app = true', language: 'typescript', size: 16,
      }] },
      activePreviewTabIdBySession: { ...state.activePreviewTabIdBySession, [sessionId]: 'file:src/app.ts' },
    }))

    const view = await renderPanel(sessionId)
    await clickElement(view.getByRole('button', { name: 'Expand all' }))
    const row = view.container.querySelector('[data-workspace-file-path="src/app.ts"]')
    if (!row) throw new Error('Changed file row was not rendered')
    expect(within(row as HTMLElement).getByLabelText('Modified').textContent).toBe('M')
    expect(row.textContent).not.toContain('+0')
    expect(row.textContent).not.toContain('-0')
    const header = view.getByTestId('workspace-preview-header')
    expect(header.textContent).not.toContain('+0')
    expect(header.textContent).not.toContain('-0')
  })

  it('keeps navigator controls and filter feedback in one header when no file is open', async () => {
    const sessionId = 'session-review-toolbar'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'claude-code-haha',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [
            { path: 'desktop/src/App.tsx', status: 'modified', additions: 7, deletions: 2 },
            { path: 'desktop/src/theme.css', status: 'modified', additions: 3, deletions: 1 },
            { path: 'docs/review.md', status: 'added', additions: 5, deletions: 0 },
          ],
        },
      },
    }))

    const view = await renderPanel(sessionId)

    expect(view.queryByTestId('workspace-review-toolbar')).toBeNull()
    const navigatorHeader = view.getByTestId('workspace-file-navigator-header')
    expect(navigatorHeader.tagName).toBe('HEADER')
    expect(navigatorHeader.textContent).toContain('Changed files')
    expect(view.getByRole('button', { name: /Refresh/ })).toBeTruthy()
    expect(view.queryByText('claude-code-haha')).toBeNull()
    expect(view.queryByText('main')).toBeNull()

    const filter = view.getByPlaceholderText('Filter changed files...')
    expect(view.queryByText('3 files')).toBeNull()
    fireEvent.change(filter, { target: { value: 'theme' } })

    expect(view.getByText('1 of 3 files')).toBeTruthy()
    expect(view.container.querySelector('[data-workspace-file-path="desktop/src/theme.css"]')).toBeTruthy()
    expect(view.container.querySelector('[data-workspace-file-path="desktop/src/App.tsx"]')).toBeNull()
    expect(view.container.querySelector('[data-workspace-file-path="docs/review.md"]')).toBeNull()
  })

  it('separates the full workbench tab into file-tree and file-viewer tabs', async () => {
    const sessionId = 'session-full-review-workbench'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [{ path: 'src/app.ts', status: 'modified', additions: 1, deletions: 1 }],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: 'diff:src/app.ts',
          path: 'src/app.ts',
          kind: 'diff',
          title: 'app.ts',
          diff: '@@ -1 +1 @@\n-old\n+new',
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        [sessionId]: 'diff:src/app.ts',
      },
    }))

    const view = await renderPanel(sessionId, { embedded: true, forceVisible: true })

    expect(view.getByTestId('workspace-review-layout').className).toContain('flex-col')
    expect(view.getByTestId('workspace-review-layout').className).toContain('overflow-hidden')
    expect(view.getByTestId('workspace-preview-column').className).toContain('min-h-0')
    expect(view.getByTestId('workspace-preview-column').className).toContain('overflow-hidden')
    expect(view.getByRole('tab', { name: 'File tree' }).getAttribute('aria-selected')).toBe('true')
    await clickElement(view.getByRole('tab', { name: /View files/ }))
    expect(view.getByRole('tab', { name: /View files/ }).getAttribute('aria-selected')).toBe('true')
    expect(view.getByTestId('workspace-file-navigator').className).toContain('hidden')
  })

  it('groups changed files by directory without weakening file filtering', async () => {
    const sessionId = 'session-grouped-changes'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [
            { path: 'desktop/src/App.tsx', status: 'modified', additions: 7, deletions: 2 },
            { path: 'desktop/src/theme.css', status: 'modified', additions: 3, deletions: 1 },
            { path: 'docs/review.md', status: 'added', additions: 5, deletions: 0 },
          ],
        },
      },
    }))

    const view = await renderPanel(sessionId)

    expect(view.getByText('desktop')).toBeTruthy()
    expect(view.queryByText('src')).toBeNull()
    expect(view.queryByText('App.tsx')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Expand all' }))
    expect(view.getByText('src')).toBeTruthy()
    expect(view.getByText('docs')).toBeTruthy()
    expect(view.getByText('App.tsx')).toBeTruthy()
    expect(view.getByText('theme.css')).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: 'Collapse all' }))
    expect(view.getByText('desktop')).toBeTruthy()
    expect(view.getByText('docs')).toBeTruthy()
    expect(view.queryByText('src')).toBeNull()
    expect(view.queryByText('theme.css')).toBeNull()
    await clickElement(view.getByRole('button', { name: 'Expand all' }))
    await act(() => useWorkspacePanelStore.getState().closePanel(sessionId))
    await act(() => useWorkspacePanelStore.getState().openPanel(sessionId))
    expect(view.getByText('desktop')).toBeTruthy()
    expect(view.queryByText('src')).toBeNull()

    fireEvent.change(view.getByPlaceholderText('Filter changed files...'), { target: { value: 'theme' } })

    expect(view.getByText('desktop')).toBeTruthy()
    expect(view.getByText('src')).toBeTruthy()
    expect(view.queryByText('docs')).toBeNull()
    expect(view.getByText('theme.css')).toBeTruthy()
    expect(view.queryByText('App.tsx')).toBeNull()
  })

  it('offers a separate source-control tab with flat files, paths, filters and SVN commit input', async () => {
    const sessionId = 'session-source-control'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true } },
      statusBySession: { ...state.statusBySession, [sessionId]: {
        state: 'ok', workDir: '/repo', repoName: 'repo', branch: null, isGitRepo: false, vcs: 'svn',
        changedFiles: [
          { path: 'deep/nested/app.ts', status: 'modified', additions: 3, deletions: 1 },
          { path: 'other/app.ts', status: 'added', additions: 2, deletions: 0 },
        ],
      } },
    }))
    const view = await renderPanel(sessionId)
    expect(view.queryByRole('textbox', { name: 'Commit message' })).toBeNull()
    await clickElement(view.getByRole('tab', { name: 'Source control' }))
    const navigator = within(view.getByTestId('workspace-file-navigator'))
    expect(view.getByRole('tab', { name: 'Source control' }).getAttribute('aria-selected')).toBe('true')
    expect(view.getByRole('tab', { name: 'File tree' }).getAttribute('aria-selected')).toBe('false')
    expect(navigator.getAllByText('app.ts')).toHaveLength(2)
    expect(navigator.getByText('deep/nested')).toBeTruthy()
    expect(navigator.queryByRole('button', { name: 'Expand all' })).toBeNull()
    expect(navigator.getByRole('textbox', { name: 'Commit message' })).toBeTruthy()
    fireEvent.change(navigator.getByPlaceholderText('Filter changed files...'), { target: { value: 'deep' } })
    expect(navigator.getAllByText('app.ts')).toHaveLength(1)
    await clickElement(navigator.getByText('app.ts'))
    await waitFor(() => expect(getMocks().getWorkspaceFileMock).toHaveBeenCalledWith(sessionId, 'deep/nested/app.ts'))
    await clickElement(view.getByRole('tab', { name: 'Source control' }))
    await clickElement(view.getByRole('tab', { name: 'File tree' }))
    expect(navigator.queryByRole('textbox', { name: 'Commit message' })).toBeNull()
    expect(navigator.getByRole('button', { name: 'Expand all' })).toBeTruthy()
  })

  it('expands a linked SVN directory in the changed-files view and opens its logical file path', async () => {
    const sessionId = 'session-linked-svn-changes'
    getMocks().getWorkspaceDiffMock.mockResolvedValue({
      state: 'ok',
      path: 'project-brain/note.md',
      diff: '@@ -1 +1 @@\n-old\n+new',
    })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: null,
          isGitRepo: false,
          changedFiles: [
            {
              path: 'project-brain',
              status: 'untracked',
              additions: 0,
              deletions: 0,
              isDirectory: true,
              isSymlink: true,
            },
            {
              path: 'project-brain/note.md',
              status: 'modified',
              additions: 3,
              deletions: 1,
            },
            {
              path: 'project-brain/new.lua',
              status: 'untracked',
              additions: 1,
              deletions: 0,
            },
            {
              path: 'project-brain/artifact.pdb',
              status: 'untracked',
              additions: 0,
              deletions: 0,
            },
            {
              path: 'project-brain/deep/changed.md',
              status: 'modified',
              additions: 2,
              deletions: 0,
            },
          ],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        [sessionId]: {
          'project-brain': {
            state: 'ok',
            path: 'project-brain',
            entries: [
              { name: 'note.md', path: 'project-brain/note.md', isDirectory: false },
              { name: 'clean.md', path: 'project-brain/clean.md', isDirectory: false },
            ],
          },
        },
      },
    }))

    const view = await renderPanel(sessionId)
    const linkedDirectory = view.getByText('project-brain').closest('button')!

    expect(linkedDirectory.getAttribute('aria-expanded')).toBe('false')
    expect(view.getByLabelText('软链接目录')).toBeTruthy()
    expect(view.queryByText('note.md')).toBeNull()

    await clickElement(linkedDirectory)

    expect(linkedDirectory.getAttribute('aria-expanded')).toBe('true')
    const changedFile = view.getByText('note.md').closest('button')!
    expect(changedFile.textContent).toContain('+3')
    expect(changedFile.textContent).toContain('-1')
    expect(view.getByText('new.lua')).toBeTruthy()
    expect(view.getByText('deep')).toBeTruthy()
    expect(view.queryByText('changed.md')).toBeNull()
    expect(view.queryByText('artifact.pdb')).toBeNull()
    expect(view.queryByText('clean.md')).toBeNull()

    await clickElement(view.getByText('deep').closest('button')!)
    expect(view.getByText('changed.md')).toBeTruthy()

    await clickElement(view.getByRole('button', { name: 'Text only' }))
    expect(view.getByText('artifact.pdb')).toBeTruthy()

    await clickElement(view.getByRole('button', { name: 'Versioned' }))
    expect(view.getByText('project-brain').closest('button')?.textContent).not.toContain('U')
    expect(view.getByText('note.md')).toBeTruthy()
    expect(view.queryByText('new.lua')).toBeNull()
    expect(view.queryByText('artifact.pdb')).toBeNull()

    await clickElement(view.getByRole('button', { name: 'Untracked' }))
    expect(view.queryByText('note.md')).toBeNull()
    expect(view.getByText('new.lua')).toBeTruthy()
    expect(view.getByText('artifact.pdb')).toBeTruthy()

    await clickElement(view.getByRole('button', { name: 'Versioned' }))

    getMocks().getWorkspaceFileMock.mockResolvedValueOnce({
      state: 'ok', path: 'project-brain/note.md', previewType: 'text', content: '# note', language: 'markdown', size: 6,
    })
    await clickElement(view.getByText('note.md').closest('button')!)
    expect(getMocks().getWorkspaceFileMock).toHaveBeenCalledWith(sessionId, 'project-brain/note.md')
  })

  it('gives renamed files enough height to show the old path without overlapping the next row', async () => {
    const sessionId = 'session-renamed-file-height'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'changed', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [
            {
              path: 'desktop/src/components/workspace/NewWorkspacePanel.tsx',
              oldPath: 'desktop/src/components/workspace/LegacyWorkspacePanelWithALongName.tsx',
              status: 'renamed',
              additions: 2,
              deletions: 2,
            },
            { path: 'desktop/src/components/workspace/next.ts', status: 'modified', additions: 1, deletions: 0 },
          ],
        },
      },
    }))

    const view = await renderPanel(sessionId)
    await clickElement(view.getByRole('button', { name: 'Expand all' }))
    const oldPath = view.getByText('desktop/src/components/workspace/LegacyWorkspacePanelWithALongName.tsx')
    const renamedRow = oldPath.closest('button')

    expect(renamedRow?.className).toContain('min-h-11')
    expect(renamedRow?.className).not.toContain('h-9')
    expect(view.getByText('next.ts')).toBeTruthy()
  })

  it('reuses loaded status on reopen and preserves an explicitly selected changed-files view', async () => {
    getMocks().getWorkspaceStatusMock.mockResolvedValue({
      state: 'ok',
      workDir: '/repo',
      repoName: 'repo',
      branch: 'main',
      isGitRepo: true,
      changedFiles: [
        {
          path: 'src/Fresh.ts',
          status: 'modified',
          additions: 4,
          deletions: 1,
        },
      ],
    })
    getMocks().getWorkspaceTreeMock.mockResolvedValue({
      state: 'ok',
      path: '',
      entries: [{ name: 'src', path: 'src', isDirectory: true }],
    })

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-stale-all': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-stale-all': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
    }))

    const view = await renderPanel('session-stale-all')

    expect(getMocks().getWorkspaceStatusMock).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: 'Changed files' })).toBeTruthy()
    expect(view.container.querySelector('[data-workspace-file-path="src/Fresh.ts"]')).toBeNull()
  })

  it('loads workspace status when opened while the chat is running', async () => {
    getMocks().getWorkspaceStatusMock.mockResolvedValue({
      state: 'ok',
      workDir: '/repo',
      repoName: 'repo',
      branch: 'main',
      isGitRepo: true,
      changedFiles: [
        {
          path: 'src/running.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        'session-running-open': {
          chatState: 'thinking',
        } as never,
      },
    })

    await act(() => {
      useWorkspacePanelStore.getState().openPanel('session-running-open')
      useWorkspacePanelStore.getState().setActiveView('session-running-open', 'changed')
    })

    const view = await renderPanel('session-running-open')
    await view.findByText('src')
    await clickElement(view.getByRole('button', { name: 'Expand all' }))

    await waitFor(() => {
      expect(getMocks().getWorkspaceStatusMock).toHaveBeenCalledWith('session-running-open')
    })
    await waitFor(() => {
      expect(view.container.querySelector('[data-workspace-file-path="src/running.ts"]')).toBeTruthy()
    })
    expect(view.queryByText('Loading...')).toBeNull()
  })

  it('renders transcript-derived changed files for non-git sessions', async () => {
    getMocks().getWorkspaceStatusMock.mockResolvedValue({
      state: 'ok',
      workDir: '/tmp/non-git-session',
      repoName: 'non-git-session',
      branch: null,
      isGitRepo: false,
      changedFiles: [
        {
          path: 'src/app.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
        },
      ],
    })
    getMocks().getWorkspaceFileMock.mockResolvedValue({
      state: 'ok',
      path: 'src/app.ts',
      previewType: 'text',
      content: 'export const answer = 2',
      language: 'typescript',
      size: 23,
    })

    await act(() => {
      useWorkspacePanelStore.getState().openPanel('session-non-git')
      useWorkspacePanelStore.getState().setActiveView('session-non-git', 'changed')
    })

    const view = await renderPanel('session-non-git')
    await view.findByText('src')
    await clickElement(view.getByRole('button', { name: 'Expand all' }))

    await waitFor(() => {
      expect(view.container.querySelector('[data-workspace-file-path="src/app.ts"]')).toBeTruthy()
    })
    expect(view.queryByText('No matching files')).toBeNull()

    await clickElement(view.container.querySelector('[data-workspace-file-path="src/app.ts"]')!)

    await waitFor(() => {
      expect(getMocks().getWorkspaceFileMock).toHaveBeenCalledWith('session-non-git', 'src/app.ts')
    })
    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('export const answer = 2')
    })
  })

  it('opens to all files when the current turn has no changed files', async () => {
    const statusRequest = deferred<{
      state: 'ok'
      workDir: string
      repoName: string
      branch: string
      isGitRepo: true
      changedFiles: []
    }>()
    const rootTreeRequest = deferred<{
      state: 'ok'
      path: ''
      entries: Array<{ name: string; path: string; isDirectory: boolean }>
    }>()

    getMocks().getWorkspaceStatusMock.mockReturnValue(statusRequest.promise)
    getMocks().getWorkspaceTreeMock.mockReturnValue(rootTreeRequest.promise)

    await act(() => {
      useWorkspacePanelStore.getState().openPanel('session-empty-tree')
    })

    const view = await renderPanel('session-empty-tree')
    expect(view.getByRole('button', { name: 'All files' })).toBeTruthy()

    await act(async () => {
      statusRequest.resolve({
        state: 'ok',
        workDir: '/repo',
        repoName: 'repo',
        branch: 'main',
        isGitRepo: true,
        changedFiles: [],
      })
      await statusRequest.promise
    })

    await waitFor(() => {
      expect(useWorkspacePanelStore.getState().getActiveView('session-empty-tree')).toBe('all')
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-empty-tree', '')
    })

    await act(async () => {
      rootTreeRequest.resolve({
        state: 'ok',
        path: '',
        entries: [
          { name: 'src', path: 'src', isDirectory: true },
          { name: 'README.md', path: 'README.md', isDirectory: false },
        ],
      })
      await rootTreeRequest.promise
    })

    expect(view.getByRole('button', { name: 'All files' })).toBeTruthy()
    expect(await view.findByText('src')).toBeTruthy()
    expect(await view.findByText('README.md')).toBeTruthy()
    expect(view.queryByRole('status')).toBeNull()
    expect(view.queryByText('No changes')).toBeNull()

    getMocks().searchWorkspaceMock.mockResolvedValueOnce({
      state: 'ok',
      query: 'readme',
      truncated: false,
      entries: [{ name: 'README.md', path: 'README.md', isDirectory: false }],
    })
    fireEvent.change(view.getByPlaceholderText('Search all files...'), { target: { value: 'readme' } })

    expect(await view.findByText('1 search results')).toBeTruthy()
    expect(view.getByText('README.md')).toBeTruthy()
    expect(view.queryByText('src')).toBeNull()
  })

  it('searches unopened directories in a deep Java project without expanding the tree first', async () => {
    const sessionId = 'session-deep-java-search'
    const targetPath = 'services/mental-health-service/src/main/java/com/example/campus/mentalhealth/controller/MentalHealthTrendController.java'

    getMocks().searchWorkspaceMock.mockResolvedValue({
      state: 'ok',
      query: 'MentalHealthTrendController',
      truncated: false,
      entries: [{
        name: 'MentalHealthTrendController.java',
        path: targetPath,
        isDirectory: false,
      }],
    })
    getMocks().getWorkspaceFileMock.mockResolvedValue({
      state: 'ok',
      path: targetPath,
      content: 'package com.example.campus;\n\npublic final class MentalHealthTrendController {}\n',
      language: 'java',
      size: 82,
    })

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo/campus-agent-platform',
          repoName: 'campus-agent-platform',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        [sessionId]: {
          '': {
            state: 'ok',
            path: '',
            entries: [
              { name: 'identity-domain', path: 'identity-domain', isDirectory: true },
              { name: 'identity-application', path: 'identity-application', isDirectory: true },
              { name: 'identity-adapter', path: 'identity-adapter', isDirectory: true },
              { name: 'services', path: 'services', isDirectory: true },
              { name: 'build.gradle', path: 'build.gradle', isDirectory: false },
            ],
          },
        },
      },
    }))

    const view = await renderPanel(sessionId)
    fireEvent.change(view.getByPlaceholderText('Search all files...'), {
      target: { value: 'MentalHealthTrendController' },
    })

    expect(await view.findByText('MentalHealthTrendController.java')).toBeTruthy()
    expect(view.getByText('services/mental-health-service/src/main/java/com/example/campus/mentalhealth/controller')).toBeTruthy()
    expect(view.queryByRole('button', { name: 'services' })).toBeNull()
    expect(getMocks().searchWorkspaceMock).toHaveBeenCalledWith(sessionId, 'MentalHealthTrendController')
    expect(getMocks().getWorkspaceTreeMock).not.toHaveBeenCalledWith(sessionId, 'services')

    await clickElement(view.getByRole('button', {
      name: 'MentalHealthTrendController.java, services/mental-health-service/src/main/java/com/example/campus/mentalhealth/controller',
    }))
    expect((await view.findByTestId('workspace-preview-header')).textContent).toContain(targetPath)
    await waitFor(() => {
      expect(document.activeElement).toBe(view.getByTestId('workspace-preview-header'))
    })

    const searchInput = view.getByPlaceholderText('Search all files...') as HTMLInputElement
    expect(searchInput.value).toBe('MentalHealthTrendController')
    expect(view.getAllByText('MentalHealthTrendController.java').length).toBeGreaterThan(0)
    expect(document.activeElement).toBe(view.getByTestId('workspace-preview-header'))

    const staleSearch = deferred<{
      state: 'ok'
      query: string
      truncated: boolean
      entries: Array<{ name: string; path: string; isDirectory: boolean }>
    }>()
    getMocks().searchWorkspaceMock.mockReset()
    getMocks().searchWorkspaceMock
      .mockReturnValueOnce(staleSearch.promise)
      .mockResolvedValueOnce({
        state: 'ok',
        query: 'JdbcOrganizationHierarchyRepository',
        truncated: false,
        entries: [{
          name: 'JdbcOrganizationHierarchyRepository.java',
          path: 'identity-adapter/src/main/java/com/example/campus/identity/adapter/persistence/mysql/JdbcOrganizationHierarchyRepository.java',
          isDirectory: false,
        }, {
          name: 'JdbcOrganizationHierarchyRepositoryTest.java',
          path: 'identity-adapter/src/test/java/com/example/campus/identity/adapter/persistence/mysql/JdbcOrganizationHierarchyRepositoryTest.java',
          isDirectory: false,
        }],
      })

    fireEvent.change(view.getByPlaceholderText('Search all files...'), {
      target: { value: 'DeepOrganizationHierarchySearchService' },
    })
    await waitFor(() => {
      expect(getMocks().searchWorkspaceMock).toHaveBeenCalledWith(sessionId, 'DeepOrganizationHierarchySearchService')
    })
    fireEvent.change(view.getByPlaceholderText('Search all files...'), {
      target: { value: 'JdbcOrganizationHierarchyRepository' },
    })

    expect(await view.findByText('JdbcOrganizationHierarchyRepository.java')).toBeTruthy()
    staleSearch.resolve({
      state: 'ok',
      query: 'DeepOrganizationHierarchySearchService',
      truncated: false,
      entries: [{
        name: 'DeepOrganizationHierarchySearchService.java',
        path: 'identity-application/src/main/java/com/example/campus/identity/application/query/DeepOrganizationHierarchySearchService.java',
        isDirectory: false,
      }],
    })
    await flushReactWork()
    expect(view.queryByText('DeepOrganizationHierarchySearchService.java')).toBeNull()
    expect(view.getByText('JdbcOrganizationHierarchyRepository.java')).toBeTruthy()

    const currentSearchInput = view.getByPlaceholderText('Search all files...')
    fireEvent.keyDown(currentSearchInput, { key: 'ArrowDown' })
    const currentResult = view.getByRole('button', {
      name: /JdbcOrganizationHierarchyRepository\.java, identity-adapter\/src\/main/,
    })
    expect(document.activeElement).toBe(currentResult)
    const nextResult = view.getByRole('button', {
      name: /JdbcOrganizationHierarchyRepositoryTest\.java/,
    })
    fireEvent.keyDown(currentResult, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(nextResult)
    fireEvent.keyDown(nextResult, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(currentResult)
    fireEvent.keyDown(currentResult, { key: 'End' })
    expect(document.activeElement).toBe(nextResult)
    fireEvent.keyDown(nextResult, { key: 'Home' })
    expect(document.activeElement).toBe(currentResult)
    fireEvent.keyDown(currentResult, { key: 'Escape' })
    await waitFor(() => {
      expect(document.activeElement).toBe(currentSearchInput)
    })
    expect(view.getByText('services')).toBeTruthy()
    expect(view.queryByText('JdbcOrganizationHierarchyRepository.java')).toBeNull()
  })

  it('shows workspace search errors and empty results without falling back to the loaded root tree', async () => {
    const sessionId = 'session-workspace-search-states'
    getMocks().searchWorkspaceMock
      .mockRejectedValueOnce(new Error('Workspace search failed'))
      .mockResolvedValueOnce({ state: 'ok', query: 'missing-class', truncated: false, entries: [] })

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo/campus-agent-platform',
          repoName: 'campus-agent-platform',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        [sessionId]: {
          '': {
            state: 'ok',
            path: '',
            entries: [{ name: 'services', path: 'services', isDirectory: true }],
          },
        },
      },
    }))

    const view = await renderPanel(sessionId)
    fireEvent.change(view.getByPlaceholderText('Search all files...'), {
      target: { value: 'broken-search' },
    })
    expect(await view.findByText('Workspace search failed')).toBeTruthy()
    expect(view.queryByText('services')).toBeNull()

    fireEvent.change(view.getByPlaceholderText('Search all files...'), {
      target: { value: 'missing-class' },
    })
    expect(await view.findByText('No matching files')).toBeTruthy()
    expect(view.queryByText('services')).toBeNull()
  })

  it('lazy loads the root tree, expands directories, and opens file previews from the all-files view', async () => {
    const statusRequest = deferred<{
      state: 'ok'
      workDir: string
      repoName: string
      branch: string
      isGitRepo: true
      changedFiles: []
    }>()
    const rootTreeRequest = deferred<{
      state: 'ok'
      path: ''
      entries: Array<{ name: string; path: string; isDirectory: boolean }>
    }>()
    const childTreeRequest = deferred<{
      state: 'ok'
      path: 'src'
      entries: Array<{ name: string; path: string; isDirectory: boolean }>
    }>()
    const fileRequest = deferred<{
      state: 'ok'
      path: string
      content: string
      language: string
      size: number
    }>()

    getMocks().getWorkspaceStatusMock.mockReturnValue(statusRequest.promise)
    getMocks().getWorkspaceTreeMock
      .mockReturnValueOnce(rootTreeRequest.promise)
      .mockReturnValueOnce(childTreeRequest.promise)
    getMocks().getWorkspaceFileMock.mockReturnValue(fileRequest.promise)

    await act(() => {
      useWorkspacePanelStore.getState().openPanel('session-tree')
    })

    const view = await renderPanel('session-tree')

    expect(view.getByRole('button', { name: 'All files' })).toBeTruthy()

    await waitFor(() => {
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-tree', '')
    })

    await act(async () => {
      statusRequest.resolve({
        state: 'ok',
        workDir: '/repo',
        repoName: 'repo',
        branch: 'main',
        isGitRepo: true,
        changedFiles: [],
      })
      rootTreeRequest.resolve({
        state: 'ok',
        path: '',
        entries: [
          { name: 'src', path: 'src', isDirectory: true },
          { name: 'README.md', path: 'README.md', isDirectory: false },
        ],
      })
      await Promise.all([statusRequest.promise, rootTreeRequest.promise])
    })

    const folderLabel = await view.findByText('src')
    const folderButton = folderLabel.closest('button')
    if (!folderButton) {
      throw new Error('Expected src label to be rendered inside a folder button')
    }
    expect(folderButton.getAttribute('aria-expanded')).toBe('false')

    await clickElement(folderButton)

    await waitFor(() => {
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-tree', 'src')
    })
    await act(async () => {
      childTreeRequest.resolve({
        state: 'ok',
        path: 'src',
        entries: [{ name: 'index.ts', path: 'src/index.ts', isDirectory: false }],
      })
      await childTreeRequest.promise
    })
    await waitFor(() => {
      expect(folderButton.getAttribute('aria-expanded')).toBe('true')
    })

    await clickElement(await view.findByText('index.ts'))

    await waitFor(() => {
      expect(getMocks().getWorkspaceFileMock).toHaveBeenCalledWith('session-tree', 'src/index.ts')
    })
    await act(async () => {
      fileRequest.resolve({
        state: 'ok',
        path: 'src/index.ts',
        content: 'export const ready = true',
        language: 'typescript',
        size: 25,
      })
      await fileRequest.promise
    })

    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('export const ready = true')
    })
  })

  it('renders multiple preview tabs and closes only the exact requested tab', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-tabs': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-tabs': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-tabs': [
          {
            id: 'file:src/a.ts',
            path: 'src/a.ts',
            kind: 'file',
            title: 'a.ts',
            language: 'typescript',
            content: 'export const a = 1',
            state: 'ok',
            size: 18,
          },
          {
            id: 'diff:src/a.ts',
            path: 'src/a.ts',
            kind: 'diff',
            title: 'a.ts',
            diff: '@@ -1 +1 @@',
            state: 'ok',
          },
          {
            id: 'file:src/b.ts',
            path: 'src/b.ts',
            kind: 'file',
            title: 'b.ts',
            language: 'typescript',
            content: 'export const b = 1',
            state: 'ok',
            size: 18,
          },
        ],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-tabs': 'diff:src/a.ts',
      },
    }))

    const view = await renderPanel('session-tabs')

    expect(view.getByRole('tablist', { name: 'Preview tabs' })).toBeTruthy()
    expect(view.getAllByRole('tab', { name: /a\.ts/ })).toHaveLength(2)
    expect(view.getAllByText('a.ts').length).toBeGreaterThanOrEqual(2)
    expect(view.getAllByText('b.ts').length).toBeGreaterThanOrEqual(1)

    await clickElement(view.getByLabelText('Close tab a.ts Diff'))

    expect(view.queryByLabelText('Close tab a.ts Diff')).toBeNull()
    expect(view.getByLabelText('Close tab a.ts File')).toBeTruthy()
    expect(view.getAllByText('b.ts').length).toBeGreaterThanOrEqual(1)
  })

  it('shows the file tree beside multiple switchable previews in VS Code layout', async () => {
    const sessionId = 'session-vscode-workspace'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: false, activeView: 'all', hasUserSelectedView: true },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        [sessionId]: {
          '': {
            state: 'ok',
            path: '',
            entries: [
              { name: 'README.md', path: 'README.md', isDirectory: false },
              { name: 'app.ts', path: 'src/app.ts', isDirectory: false },
            ],
          },
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [
          {
            id: 'file:README.md',
            path: 'README.md',
            kind: 'file',
            title: 'README.md',
            language: 'markdown',
            content: '# Plan',
            state: 'ok',
            size: 6,
          },
          {
            id: 'file:src/app.ts',
            path: 'src/app.ts',
            kind: 'file',
            title: 'app.ts',
            language: 'typescript',
            content: 'export const ready = true',
            state: 'ok',
            size: 25,
          },
        ],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        [sessionId]: 'file:README.md',
      },
    }))

    const view = await renderPanel(sessionId, { embedded: true, forceVisible: true, layout: 'vscode' })

    expect(view.getByTestId('workspace-review-layout').getAttribute('data-layout')).toBe('vscode')
    expect(view.getByTestId('workspace-review-layout').className).toContain('flex-row')
    expect(view.getByTestId('workspace-file-navigator').className).toContain('flex')
    expect(view.getByTestId('workspace-preview-column').className).toContain('flex')
    expect(view.getAllByText('README.md').length).toBeGreaterThan(0)
    expect(view.getAllByText('app.ts').length).toBeGreaterThan(0)
    expect(view.queryByRole('tablist', { name: 'Workspace views' })).toBeNull()

    await clickElement(view.getByRole('tab', { name: /app\.ts/ }))
    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('export const ready = true')
    })
    expect(view.getByTestId('workspace-file-navigator').className).toContain('flex')
  })

  it('resizes the VSCode file navigator by dragging its divider and persists the width', async () => {
    window.localStorage.removeItem('workspace.navigatorWidth')
    const sessionId = 'session-vscode-navigator-resize'
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: { isOpen: true, activeView: 'all', hasUserSelectedView: true },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        [sessionId]: {
          '': { state: 'ok', path: '', entries: [] },
        },
      },
    }))

    const view = await renderPanel(sessionId, { embedded: true, forceVisible: true, layout: 'vscode' })
    const layout = view.getByTestId('workspace-review-layout')
    const navigatorPanel = view.getByTestId('workspace-file-navigator')
    const divider = view.getByTestId('workspace-file-navigator-resize-handle')
    vi.spyOn(layout, 'getBoundingClientRect').mockReturnValue({
      width: 1200,
      height: 700,
      top: 0,
      right: 1200,
      bottom: 700,
      left: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    expect(navigatorPanel.style.width).toBe('320px')
    expect(divider.getAttribute('role')).toBe('separator')

    fireEvent.mouseDown(divider, { button: 0, clientX: 320 })
    fireEvent.mouseMove(window, { clientX: 500 })
    fireEvent.mouseUp(window)

    expect(navigatorPanel.style.width).toBe('500px')
    expect(window.localStorage.getItem('workspace.navigatorWidth')).toBe('500')

    fireEvent.doubleClick(divider)
    expect(navigatorPanel.style.width).toBe('320px')

    fireEvent.keyDown(divider, { key: 'ArrowRight' })
    expect(navigatorPanel.style.width).toBe('336px')
    window.localStorage.removeItem('workspace.navigatorWidth')
  })

  it('keeps a close control available for the last preview tab', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-last-preview-tab': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-last-preview-tab': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [{
            path: 'src/app.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
          }],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-last-preview-tab': [{
          id: 'diff:src/app.ts',
          path: 'src/app.ts',
          kind: 'diff',
          title: 'app.ts',
          diff: '@@ -1 +1 @@\n-old\n+new',
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-last-preview-tab': 'diff:src/app.ts',
      },
    }))

    const view = await renderPanel('session-last-preview-tab')

    expect(view.getByTestId('workspace-code').textContent).toContain('new')
    await clickElement(view.getByLabelText('Close tab app.ts Diff'))

    expect(view.queryByTestId('workspace-preview-column')).toBeNull()
  })

  it('keeps the file navigator visible while previewing', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-preview-focused': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-preview-focused': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [
            {
              path: 'src/app.ts',
              status: 'modified',
              additions: 4,
              deletions: 1,
            },
          ],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-preview-focused': [{
          id: 'diff:src/app.ts',
          path: 'src/app.ts',
          kind: 'diff',
          title: 'app.ts',
          diff: '@@ -1 +1 @@\n-old\n+new',
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-preview-focused': 'diff:src/app.ts',
      },
    }))

    const view = await renderPanel('session-preview-focused')
    await view.findByText('src')
    await clickElement(view.getByRole('button', { name: 'Expand all' }))

    expect(view.getByTestId('workspace-code').textContent).toContain('new')
    expect(view.getByRole('button', { name: 'Changed files' })).toBeTruthy()
    expect(view.getByPlaceholderText('Filter changed files...')).toBeTruthy()
    expect(view.container.querySelector('[data-workspace-file-path="src/app.ts"]')).toBeTruthy()
    expect(view.getByRole('button', { name: 'Hide file navigator' })).toBeTruthy()
  })

  it('preserves the all-files navigator when a preview is already open', async () => {
    getMocks().getWorkspaceTreeMock.mockResolvedValue({
      state: 'ok',
      path: '',
      entries: [{ name: 'src', path: 'src', isDirectory: true }],
    })

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-preview-hidden-tree': {
          isOpen: true,
          activeView: 'all',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-preview-hidden-tree': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [{
            path: 'src/app.ts',
            status: 'modified',
            additions: 2,
            deletions: 1,
          }],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-preview-hidden-tree': [{
          id: 'file:src/app.ts',
          path: 'src/app.ts',
          kind: 'file',
          title: 'app.ts',
          content: 'export const ready = true',
          language: 'typescript',
          state: 'ok',
          size: 25,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-preview-hidden-tree': 'file:src/app.ts',
      },
    }))

    const view = await renderPanel('session-preview-hidden-tree')
    await flushReactWork()

    await waitFor(() => {
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-preview-hidden-tree', '')
    })

    expect(view.getByRole('button', { name: 'All files' })).toBeTruthy()
    expect(view.getByPlaceholderText('Search all files...')).toBeTruthy()
    expect(view.getByText('src')).toBeTruthy()
    expect(view.container.querySelector('[data-workspace-file-path="src/app.ts"]')).toBeNull()
  })

  it('uses theme tokens for the panel, preview header, and code surface in dark mode', async () => {
    await setSettingsState({ ...settingsInitialState, locale: 'en' })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-dark-theme': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-dark-theme': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-dark-theme': [{
          id: 'file:src/theme.ts',
          path: 'src/theme.ts',
          kind: 'file',
          title: 'theme.ts',
          language: 'typescript',
          content: 'export const theme = "dark"',
          state: 'ok',
          size: 27,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-dark-theme': 'file:src/theme.ts',
      },
    }))

    const view = await renderPanel('session-dark-theme')
    const panel = view.getByTestId('workspace-panel')
    const previewHeader = view.getByTestId('workspace-preview-header')
    const codeSurface = view.getByTestId('workspace-code')

    expect(panel.className).toContain('bg-[var(--color-surface)]')
    expect(panel.className).not.toContain('bg-white')
    expect(view.getByRole('tablist', { name: 'Preview tabs' })).toBeTruthy()
    expect(previewHeader.className).toContain('bg-[var(--color-surface)]')
    expect(previewHeader.className).not.toContain('bg-white')
    const addToChatLabel = Array.from(previewHeader.querySelectorAll('span'))
      .find((element) => element.textContent === 'Add to chat')
    expect(addToChatLabel?.className).toContain('hidden min-[960px]:inline')
    expect(classNameContains(codeSurface, 'bg-[var(--color-code-bg)]')).toBe(true)
    expect(classNameContains(codeSurface, 'bg-white')).toBe(false)
  })

  it('syntax highlights Java source previews instead of rendering them as plain text', async () => {
    const sessionId = 'session-java-preview'
    const javaSource = [
      'package com.example.campus;',
      '',
      'import java.util.List;',
      '',
      'public final class MentalHealthTrendController {',
      '  private final List<String> campusIds;',
      '',
      '  public int countVisibleOrganizations() {',
      '    return campusIds.size();',
      '  }',
      '}',
    ].join('\n')

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: {
          isOpen: true,
          activeView: 'all',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: 'file:src/MentalHealthTrendController.java',
          path: 'src/MentalHealthTrendController.java',
          kind: 'file',
          title: 'MentalHealthTrendController.java',
          language: 'java',
          content: javaSource,
          state: 'ok',
          size: javaSource.length,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        [sessionId]: 'file:src/MentalHealthTrendController.java',
      },
    }))

    const view = await renderPanel(sessionId)
    await waitFor(() => {
      expect(view.getByTestId('workspace-code').getAttribute('data-highlight-engine')).toBe('shiki')
    })
    const tokens = Array.from(view.getByTestId('workspace-code').querySelectorAll<HTMLElement>('[data-workspace-token]'))
    const tokenColor = (text: string) => tokens.find((token) => token.textContent === text)?.style.color

    expect(tokenColor('package')).toBe('var(--color-code-keyword)')
    expect(tokenColor('MentalHealthTrendController')).toBe('var(--color-code-type)')
    expect(tokenColor('countVisibleOrganizations')).toBe('var(--color-code-function)')
  })

  it('can expand long diff previews beyond the default rendered line cap', async () => {
    const longDiff = Array.from({ length: 2300 }, (_, index) => `+line ${index + 1}`).join('\n')

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-large-preview': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-large-preview': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-large-preview': [{
          id: 'diff:large.ts',
          path: 'large.ts',
          kind: 'diff',
          title: 'large.ts',
          diff: longDiff,
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-large-preview': 'diff:large.ts',
      },
    }))

    const view = await renderPanel('session-large-preview')
    const highlightedCode = view.getByTestId('workspace-code').textContent ?? ''

    expect(highlightedCode).toContain('line 1')
    expect(highlightedCode).toContain('line 1999')
    expect(highlightedCode).toContain('line 2000')
    expect(highlightedCode).not.toContain('line 2001')
    await clickElement(view.getByRole('button', { name: 'Show all loaded lines' }))

    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('line 2001')
      expect(view.getByTestId('workspace-code').textContent).toContain('line 2300')
    })
    expect(view.getByRole('button', { name: 'Collapse preview' })).toBeTruthy()
  })

  it('keeps both diff panes visible while long H5 lines scroll inside their pane', async () => {
    const longDiffLine = '+const label = "this is a very long generated line that should not be compressed into the phone viewport";'

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-wide-diff': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-wide-diff': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-wide-diff': [{
          id: 'diff:wide.ts',
          path: 'wide.ts',
          kind: 'diff',
          title: 'wide.ts',
          diff: longDiffLine,
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-wide-diff': 'diff:wide.ts',
      },
    }))

    const view = await renderPanel('session-wide-diff')
    const diffSurface = view.getByTestId('workspace-code')
    const diffContent = view.getByTestId('workspace-side-by-side-diff-content')
    const firstCell = diffSurface.querySelector('[data-diff-cell]')

    expect(diffContent.className).toContain('w-full')
    expect(diffContent.className).toContain('min-w-0')
    expect(diffContent.className).not.toContain('w-max')
    expect((firstCell as HTMLElement | null)?.style.gridTemplateColumns).toBe('6ch minmax(0, 1fr)')
    expect(firstCell?.className).toContain('min-w-0')
    expect(firstCell?.className).toContain('overflow-hidden')
    const rowText = firstCell?.querySelector('[data-row-text]')
    const naturalContent = rowText?.querySelector('[data-diff-pane-natural-content]')
    expect(rowText?.className).toContain('min-w-0')
    expect(rowText?.className).toContain('overflow-x-auto')
    expect(rowText?.className).toContain('[scrollbar-width:none]')
    expect(naturalContent?.className).toContain('whitespace-pre')
    expect(naturalContent?.className).toContain('w-max')
    expect(diffSurface.querySelector('[data-visual-pane="old"]')).toBeTruthy()
    expect(diffSurface.querySelector('[data-visual-pane="new"]')).toBeTruthy()
    expect(firstCell?.querySelector('[data-diff-line-number]')).toBeTruthy()
    expect(diffSurface.textContent).toContain(longDiffLine.slice(1))
  })

  it('can expand long file previews beyond the default rendered line cap', async () => {
    const longFile = Array.from(
      { length: workspacePreviewLineLimitForTests + 3 },
      (_, index) => `const line${index + 1} = ${index + 1}`,
    ).join('\n')

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-large-file-preview': {
          isOpen: true,
          activeView: 'all',
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-large-file-preview': [{
          id: 'file:large-file.ts',
          path: 'large-file.ts',
          kind: 'file',
          title: 'large-file.ts',
          content: longFile,
          language: 'typescript',
          previewType: 'text',
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-large-file-preview': 'file:large-file.ts',
      },
    }))

    const view = await renderPanel('session-large-file-preview')
    const highlightedCode = view.getByTestId('workspace-code').textContent ?? ''

    expect(highlightedCode).toContain('const line1 = 1')
    expect(highlightedCode).toContain('const line20 = 20')
    expect(highlightedCode).not.toContain('const line21 = 21')
    await clickElement(view.getByRole('button', { name: 'Show all loaded lines' }))

    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('const line23 = 23')
    })
    expect(view.getByRole('button', { name: 'Collapse preview' })).toBeTruthy()
  })

  it('marks the revealed line when a reference carries one', async () => {
    // #1146: clicking `src/app.ts:3` in the chat has to land on line 3, not just
    // open the file.
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-reveal-line': { isOpen: true, activeView: 'all' },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-reveal-line': [{
          id: 'file:src/app.ts',
          path: 'src/app.ts',
          kind: 'file',
          title: 'app.ts',
          content: 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4',
          language: 'typescript',
          previewType: 'text',
          state: 'ok',
          reveal: { line: 3, nonce: 1 },
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-reveal-line': 'file:src/app.ts',
      },
    }))

    const view = await renderPanel('session-reveal-line')
    const code = view.getByTestId('workspace-code')

    const revealed = code.querySelector('[data-workspace-line-number="3"]')
    expect(revealed?.className).toContain('bg-[var(--color-brand-soft)]')
    // The inset rule is the load-bearing part of the mark: every soft fill in the
    // palette sits under 1.11 contrast against the code background. See
    // theme/contrast.test.ts.
    expect(revealed?.className).toContain('shadow-[inset_2px_0_0_var(--color-brand)]')
    // Neighbours keep the plain hover treatment.
    expect(code.querySelector('[data-workspace-line-number="2"]')?.className)
      .toContain('hover:bg-[var(--color-surface-hover)]')
  })

  it('expands a truncated preview when the revealed line is past the fold', async () => {
    // Without this the reference silently does nothing: the row it points at is
    // not rendered at all while the preview is capped.
    const longFile = Array.from(
      { length: workspacePreviewLineLimitForTests + 10 },
      (_, index) => `const line${index + 1} = ${index + 1}`,
    ).join('\n')
    const revealLine = workspacePreviewLineLimitForTests + 5

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-reveal-past-fold': { isOpen: true, activeView: 'all' },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-reveal-past-fold': [{
          id: 'file:long.ts',
          path: 'long.ts',
          kind: 'file',
          title: 'long.ts',
          content: longFile,
          language: 'typescript',
          previewType: 'text',
          state: 'ok',
          reveal: { line: revealLine, nonce: 1 },
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-reveal-past-fold': 'file:long.ts',
      },
    }))

    const view = await renderPanel('session-reveal-past-fold')

    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain(`const line${revealLine} = ${revealLine}`)
    })
    expect(view.getByTestId('workspace-code')
      .querySelector(`[data-workspace-line-number="${revealLine}"]`)?.className)
      .toContain('bg-[var(--color-brand-soft)]')
  })

  it('renders image previews from workspace files', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-image-preview': {
          isOpen: true,
          activeView: 'all',
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        'session-image-preview': {
          '': {
            state: 'ok',
            path: '',
            entries: [{ name: 'logo.png', path: 'logo.png', isDirectory: false }],
          },
        },
      },
    }))

    getMocks().getWorkspaceFileMock.mockResolvedValue({
      state: 'ok',
      path: 'logo.png',
      previewType: 'image',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      mimeType: 'image/png',
      language: 'image',
      size: 8,
    })

    const view = await renderPanel('session-image-preview')

    await clickElement(await view.findByText('logo.png'))

    const image = await view.findByRole('img', { name: 'logo.png' })
    expect(image.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=')
  })

  it('opens document-relative Markdown links and reveals anchors after loading and on cached reopens', async () => {
    const sessionId = 'markdown-links'
    const source = 'docs/start.md'
    const sourceContent = '[Local](#t1)\n\n[Next](../guide.md#中文章节)\n\n## T1'
    getMocks().getWorkspaceFileMock.mockImplementation(async (_session: string, path: string) => ({
      state: 'ok', path, language: 'markdown', size: 80,
      content: path === source ? sourceContent : '[Back](docs/start.md#t1)\n\n## 中文章节',
    }))
    await act(async () => { await useWorkspacePanelStore.getState().openPreview(sessionId, source, 'file') })
    const view = await renderPanel(sessionId)
    const old = HTMLElement.prototype.scrollIntoView
    const scrolled: string[] = []
    HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.id) }
    try {
      await clickElement(view.getByRole('link', { name: 'Local' }))
      expect(scrolled).toContain('t1')
      await clickElement(view.getByRole('link', { name: 'Next' }))
      await waitFor(() => expect(view.getByRole('heading', { name: '中文章节' })).toBeTruthy())
      expect(scrolled).toContain('中文章节')
      expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.map(tab => tab.path)).toEqual([source, 'guide.md'])
      await clickElement(view.getByRole('link', { name: 'Back' }))
      await waitFor(() => expect(view.getByRole('link', { name: 'Next' })).toBeTruthy())
      const count = scrolled.filter(id => id === '中文章节').length
      await clickElement(view.getByRole('link', { name: 'Next' }))
      await waitFor(() => expect(scrolled.filter(id => id === '中文章节').length).toBeGreaterThan(count))
      expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]).toHaveLength(2)
    } finally { HTMLElement.prototype.scrollIntoView = old }
  })

  it('switches markdown files between rendered preview and source like VS Code', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-markdown-preview': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-markdown-preview': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-markdown-preview': [{
          id: 'file:README.md',
          path: 'README.md',
          kind: 'file',
          title: 'README.md',
          language: 'markdown',
          content: '# Project Notes\n\n- **Done** item\n\n```ts\nexport const ok = true\n```',
          state: 'ok',
          size: 70,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-markdown-preview': 'file:README.md',
      },
    }))

    const view = await renderPanel('session-markdown-preview')

    expect(view.getByRole('heading', { name: 'Project Notes', level: 1 })).toBeTruthy()
    expect(view.getByText('Done')).toBeTruthy()
    expect(view.container.textContent).toContain('export const ok = true')
    expect(view.queryByTestId('workspace-code')).toBeNull()

    await clickElement(view.getByRole('button', { name: 'Open Markdown source' }))
    expect(view.getByTestId('workspace-code').textContent).toContain('# Project Notes')
    expect(view.queryByRole('heading', { name: 'Project Notes', level: 1 })).toBeNull()

    await clickElement(view.getByRole('button', { name: 'Open Markdown preview' }))
    expect(view.getByRole('heading', { name: 'Project Notes', level: 1 })).toBeTruthy()
    expect(view.queryByTestId('workspace-code')).toBeNull()
  })

  it('opens local HTML in the native browser while retaining its workspace source tab', async () => {
    const sessionId = 'session-html-preview'
    getMocks().getWorkspaceFileMock.mockResolvedValue({
      state: 'ok',
      path: 'reports/dashboard.html',
      content: '<!doctype html><h1>Dashboard</h1>',
      language: 'html',
      size: 34,
    })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        [sessionId]: {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        [sessionId]: {
          '': {
            state: 'ok',
            path: '',
            entries: [{ name: 'dashboard.html', path: 'reports/dashboard.html', isDirectory: false }],
          },
        },
      },
    }))

    const view = await renderPanel(sessionId)
    await clickElement(await view.findByText('dashboard.html'))

    await waitFor(() => {
      expect(getMocks().getWorkspaceFileMock).toHaveBeenCalledWith(sessionId, 'reports/dashboard.html')
      expect(useWorkspacePanelStore.getState().getMode(sessionId)).toBe('browser')
      expect(useBrowserPanelStore.getState().bySession[sessionId]).toMatchObject({
        isOpen: true,
        url: `${getServerBaseUrl()}/local-file/repo/reports/dashboard.html`,
      })
    })

    useWorkspacePanelStore.getState().setMode(sessionId, 'workspace')
    await waitFor(() => {
      expect(view.getByTestId('workspace-code').textContent).toContain('<h1>Dashboard</h1>')
    })
  })

  it('renders CSV files as tables and switches back to source', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-table-preview': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-table-preview': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-table-preview': [{
          id: 'file:report.csv',
          path: 'report.csv',
          kind: 'file',
          title: 'report.csv',
          language: 'text',
          content: 'name,note\nAlice,"hello, world"\nBob,ready\n',
          state: 'ok',
          size: 48,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-table-preview': 'file:report.csv',
      },
    }))

    const view = await renderPanel('session-table-preview')

    expect(view.getByTestId('workspace-table')).toBeTruthy()
    expect(view.getByRole('columnheader', { name: 'name' })).toBeTruthy()
    expect(view.getByRole('cell', { name: 'hello, world' })).toBeTruthy()
    expect(view.queryByTestId('workspace-code')).toBeNull()

    await clickElement(view.getByRole('button', { name: 'Open table source' }))
    expect(view.getByTestId('workspace-code').textContent).toContain('Alice,"hello, world"')
    expect(view.queryByTestId('workspace-table')).toBeNull()

    await clickElement(view.getByRole('button', { name: 'Open table preview' }))
    expect(view.getByTestId('workspace-table')).toBeTruthy()
  })

  it('resolves relative and remote markdown preview images to loadable URLs', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-markdown-images': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-markdown-images': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-markdown-images': [{
          id: 'file:docs/guide.md',
          path: 'docs/guide.md',
          kind: 'file',
          title: 'guide.md',
          language: 'markdown',
          content: [
            '# Guide',
            '',
            '![logo](assets/logo.png)',
            '![banner](../shared/banner.png)',
            '![badge](https://img.shields.io/badge/stars-1k.svg)',
            '![absolute](/repo/docs/raw.png)',
            '![inline](data:image/png;base64,AAAA)',
          ].join('\n'),
          state: 'ok',
          size: 160,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-markdown-images': 'file:docs/guide.md',
      },
    }))

    const view = await renderPanel('session-markdown-images')

    const base = getServerBaseUrl()
    const images = await waitFor(() => {
      const found = Array.from(view.container.querySelectorAll('img'))
      expect(found).toHaveLength(5)
      return found
    })
    expect(images.map((image) => image.getAttribute('src'))).toEqual([
      `${base}/preview-fs/session-markdown-images/docs/assets/logo.png`,
      `${base}/preview-fs/session-markdown-images/shared/banner.png`,
      'https://img.shields.io/badge/stars-1k.svg',
      `${base}/local-file/repo/docs/raw.png`,
      'data:image/png;base64,AAAA',
    ])
  })

  it('renders Mermaid diagrams in markdown file previews when labels contain HTML breaks and braces', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-markdown-mermaid-preview': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-markdown-mermaid-preview': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-markdown-mermaid-preview': [{
          id: 'file:architecture.md',
          path: 'architecture.md',
          kind: 'file',
          title: 'architecture.md',
          language: 'markdown',
          content: [
            '# Architecture',
            '',
            '```mermaid',
            'graph LR',
            '    subgraph "Yjs CRDT 核心"',
            '        Y[Yjs Document]',
            '        A[嵌入类型<br/>Text / Map / Array]',
            '        I[插入操作<br/>{content, position, clock, clientID}]',
            '        D[删除操作<br/>{position, length, clock, clientID}]',
            '        RM[Room Manager<br/>map[string]*Room]',
            '    end',
            '    I --> Y',
            '    D --> Y',
            '    RM --> Y',
            '```',
          ].join('\n'),
          state: 'ok',
          size: 256,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-markdown-mermaid-preview': 'file:architecture.md',
      },
    }))

    const view = await renderPanel('session-markdown-mermaid-preview')

    const surface = await view.findByTestId('mermaid-diagram-surface', {}, { timeout: 5_000 })
    expect(surface.textContent).toContain('插入操作')
    expect(surface.textContent).toContain('{content, position, clock, clientID}')
    expect(surface.textContent).toContain('map[string]*Room')
    expect(view.queryByText('Mermaid Error')).toBeNull()
    expect(view.queryByTestId('workspace-code')).toBeNull()
  })

  it('opens a context menu for preview tabs and closes tabs to the right', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-preview-menu': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-preview-menu': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-preview-menu': [
          {
            id: 'file:src/App.jsx',
            path: 'src/App.jsx',
            kind: 'file',
            title: 'App.jsx',
            language: 'jsx',
            content: 'app',
            state: 'ok',
            size: 3,
          },
          {
            id: 'diff:vite.config.js',
            path: 'vite.config.js',
            kind: 'diff',
            title: 'vite.config.js',
            diff: '@@ -1 +1 @@',
            state: 'ok',
            size: 12,
          },
          {
            id: 'file:src/index.css',
            path: 'src/index.css',
            kind: 'file',
            title: 'index.css',
            language: 'css',
            content: 'body{}',
            state: 'ok',
            size: 6,
          },
        ],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-preview-menu': 'diff:vite.config.js',
      },
    }))

    const view = await renderPanel('session-preview-menu')

    await act(() => {
      fireEvent.contextMenu(view.getByRole('tab', { name: /vite\.config\.js/i }), {
        clientX: 320,
        clientY: 42,
      })
    })

    await clickElement(view.getByRole('menuitem', { name: 'Close to the Right' }))

    expect(useWorkspacePanelStore.getState().previewTabsBySession['session-preview-menu']).toMatchObject([
      { id: 'file:src/App.jsx' },
      { id: 'diff:vite.config.js' },
    ])
    expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession['session-preview-menu']).toBe('diff:vite.config.js')
    expect(view.queryByRole('tab', { name: /index\.css/i })).toBeNull()
  })

  it('adds a workspace file to the chat context from the file tree menu', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-add-file': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-add-file': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        'session-add-file': {
          '': {
            state: 'ok',
            path: '',
            entries: [{ name: 'App.tsx', path: 'src/App.tsx', isDirectory: false }],
          },
        },
      },
    }))

    const view = await renderPanel('session-add-file')

    await act(() => {
      fireEvent.contextMenu(view.getByRole('button', { name: /App\.tsx/i }), {
        clientX: 260,
        clientY: 80,
      })
    })

    await clickElement(view.getByRole('menuitem', { name: 'Add to chat' }))

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-add-file']).toMatchObject([
      {
        kind: 'file',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
      },
    ])
  })

  it('adds a workspace directory to the chat context from the file tree menu', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-add-directory': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-add-directory': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        'session-add-directory': {
          '': {
            state: 'ok',
            path: '',
            entries: [{ name: 'src', path: 'src', isDirectory: true }],
          },
        },
      },
    }))

    const view = await renderPanel('session-add-directory')

    await act(() => {
      fireEvent.contextMenu(view.getByRole('button', { name: /src/i }), {
        clientX: 260,
        clientY: 80,
      })
    })

    await clickElement(view.getByRole('menuitem', { name: 'Add to chat' }))

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-add-directory']).toMatchObject([
      {
        kind: 'file',
        path: 'src',
        absolutePath: '/repo/src',
        name: 'src/',
        isDirectory: true,
      },
    ])
  })

  it('does not show duplicate inline citation actions in the file tree menu', async () => {
    useChatStore.setState({
      sessions: {
        'session-cite-file': {
          messages: [],
          chatState: 'idle',
          connectionState: 'connected',
          streamingText: '',
          streamingToolInput: '',
          activeToolUseId: null,
          activeToolName: null,
          activeThinkingId: null,
          pendingPermission: null,
          pendingComputerUsePermission: null,
          tokenUsage: { input_tokens: 0, output_tokens: 0 },
          streamingResponseChars: 0,
          elapsedSeconds: 0,
          statusVerb: '',
          slashCommands: [],
          agentTaskNotifications: {},
          elapsedTimer: null,
        },
      },
    })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-cite-file': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-cite-file': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        'session-cite-file': {
          '': {
            state: 'ok',
            path: '',
            entries: [{ name: 'App.tsx', path: 'src/App.tsx', isDirectory: false }],
          },
        },
      },
    }))

    const view = await renderPanel('session-cite-file')

    await act(() => {
      fireEvent.contextMenu(view.getByRole('button', { name: /App\.tsx/i }), {
        clientX: 260,
        clientY: 80,
      })
    })

    expect(view.queryByRole('menuitem', { name: 'Cite in message' })).toBeNull()
  })

  it('copies relative and absolute file paths from the file tree menu with the legacy clipboard fallback', async () => {
    const originalClipboard = navigator.clipboard
    const originalExecCommand = document.execCommand
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn().mockReturnValue(true),
    })
    const execCommand = vi.mocked(document.execCommand)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error('clipboard blocked')),
      },
    })
    const writeText = vi.mocked(navigator.clipboard.writeText)

    try {
      await setWorkspaceState((state) => ({
        ...state,
        panelBySession: {
          ...state.panelBySession,
          'session-copy-file': {
            isOpen: true,
            activeView: 'all',
          },
        },
        statusBySession: {
          ...state.statusBySession,
          'session-copy-file': {
            state: 'ok',
            workDir: '/repo',
            repoName: 'repo',
            branch: 'main',
            isGitRepo: true,
            changedFiles: [],
          },
        },
        treeBySessionPath: {
          ...state.treeBySessionPath,
          'session-copy-file': {
            '': {
              state: 'ok',
              path: '',
              entries: [{ name: 'App.tsx', path: 'src/App.tsx', isDirectory: false }],
            },
          },
        },
      }))

      const view = await renderPanel('session-copy-file')

      await act(() => {
        fireEvent.contextMenu(view.getByRole('button', { name: /App\.tsx/i }), {
          clientX: 260,
          clientY: 80,
        })
      })

      await clickElement(view.getByRole('menuitem', { name: 'Copy path' }))

      await waitFor(() => {
        expect(execCommand).toHaveBeenCalledWith('copy')
      })
      expect(writeText).toHaveBeenCalledWith('src/App.tsx')
      expect(useUIStore.getState().toasts[useUIStore.getState().toasts.length - 1]).toMatchObject({
        type: 'success',
        message: 'Path copied.',
      })

      await act(() => {
        fireEvent.contextMenu(view.getByRole('button', { name: /App\.tsx/i }), {
          clientX: 260,
          clientY: 80,
        })
      })

      await clickElement(view.getByRole('menuitem', { name: 'Copy absolute path' }))

      expect(writeText).toHaveBeenLastCalledWith('/repo/src/App.tsx')
    } finally {
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: originalExecCommand,
      })
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it('copies a file path through the native desktop clipboard without waiting for the browser clipboard', async () => {
    const originalDesktopHost = window.desktopHost
    const originalClipboard = navigator.clipboard
    const nativeWriteText = vi.fn().mockResolvedValue(undefined)
    const browserWriteText = vi.fn(() => new Promise<void>(() => {}))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: browserWriteText },
    })
    window.desktopHost = {
      kind: 'electron',
      isDesktop: true,
      capabilities: { clipboard: true },
      clipboard: { writeText: nativeWriteText },
    } as unknown as typeof window.desktopHost

    try {
      await setWorkspaceState((state) => ({
        ...state,
        panelBySession: {
          ...state.panelBySession,
          'session-native-copy': { isOpen: true, activeView: 'all' },
        },
        statusBySession: {
          ...state.statusBySession,
          'session-native-copy': {
            state: 'ok', workDir: '/repo', repoName: 'repo', branch: 'main', isGitRepo: true, changedFiles: [],
          },
        },
        treeBySessionPath: {
          ...state.treeBySessionPath,
          'session-native-copy': {
            '': { state: 'ok', path: '', entries: [{ name: 'App.tsx', path: 'src/App.tsx', isDirectory: false }] },
          },
        },
      }))

      const view = await renderPanel('session-native-copy')
      await act(() => {
        fireEvent.contextMenu(view.getByRole('button', { name: /App\.tsx/i }), { clientX: 260, clientY: 80 })
      })
      await clickElement(view.getByRole('menuitem', { name: 'Copy path' }))

      expect(nativeWriteText).toHaveBeenCalledWith('src/App.tsx')
      expect(browserWriteText).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'success', message: 'Path copied.' })
    } finally {
      window.desktopHost = originalDesktopHost
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it('adds a line comment from a code preview to the chat context', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-line-comment': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-line-comment': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-line-comment': [{
          id: 'file:src/App.tsx',
          path: 'src/App.tsx',
          kind: 'file',
          title: 'App.tsx',
          language: 'tsx',
          content: 'const title = "Todo"\nexport default title',
          state: 'ok',
          size: 42,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-line-comment': 'file:src/App.tsx',
      },
    }))

    const view = await renderPanel('session-line-comment')

    await clickElement(view.getByRole('button', { name: 'Comment line 1' }))
    const textarea = view.getByPlaceholderText('Describe what should change here...')
    await act(() => {
      fireEvent.change(textarea, { target: { value: 'Rename this title' } })
    })
    await clickElement(view.getByRole('button', { name: 'Add comment' }))

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-line-comment']).toMatchObject([
      {
        kind: 'code-comment',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
        lineStart: 1,
        lineEnd: 1,
        note: 'Rename this title',
        quote: 'const title = "Todo"',
      },
    ])
  })

  it('adds a Shift-selected line range comment from a code preview to the chat context', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-line-range-comment': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-line-range-comment': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-line-range-comment': [{
          id: 'file:src/App.tsx',
          path: 'src/App.tsx',
          kind: 'file',
          title: 'App.tsx',
          language: 'tsx',
          content: 'const title = "Todo"\nconst count = 1\nexport default title',
          state: 'ok',
          size: 64,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-line-range-comment': 'file:src/App.tsx',
      },
    }))

    const view = await renderPanel('session-line-range-comment')
    const firstLine = view.getByRole('button', { name: 'Comment line 1' })
    const secondLine = view.getByRole('button', { name: 'Comment line 2' })
    const thirdLine = view.getByRole('button', { name: 'Comment line 3' })

    await clickElement(firstLine)
    await act(async () => {
      fireEvent.click(thirdLine, { shiftKey: true })
      await Promise.resolve()
    })

    expect(firstLine.getAttribute('aria-pressed')).toBe('true')
    expect(secondLine.getAttribute('aria-pressed')).toBe('true')
    expect(thirdLine.getAttribute('aria-pressed')).toBe('true')
    expect(view.getByText('Lines 1–3')).toBeTruthy()

    const textarea = view.getByPlaceholderText('Describe what should change here...')
    await act(() => {
      fireEvent.change(textarea, { target: { value: 'Extract this setup' } })
    })
    await clickElement(view.getByRole('button', { name: 'Add comment' }))

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-line-range-comment']).toMatchObject([
      {
        kind: 'code-comment',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
        lineStart: 1,
        lineEnd: 3,
        note: 'Extract this setup',
        quote: 'const title = "Todo"\nconst count = 1\nexport default title',
      },
    ])
  })

  it('adds a side-aware diff comment, keeps the diff open, and focuses the composer', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-diff-comment': {
          isOpen: true,
          activeView: 'changed',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-diff-comment': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-diff-comment': [{
          id: 'diff:src/a.ts',
          path: 'src/a.ts',
          kind: 'diff',
          title: 'a.ts',
          diff: '@@ -10,2 +11,2 @@\n-const result = makeResult()\n-return result\n+const result = buildResult()\n+return result',
          state: 'ok',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-diff-comment': 'diff:src/a.ts',
      },
    }))

    const otherComposerShell = document.createElement('div')
    otherComposerShell.dataset.testid = 'chat-input-shell'
    otherComposerShell.dataset.sessionId = 'another-session'
    const otherComposer = document.createElement('div')
    otherComposer.setAttribute('data-composer-editor', 'true')
    otherComposer.tabIndex = -1
    otherComposerShell.append(otherComposer)
    document.body.append(otherComposerShell)

    const composerShell = document.createElement('div')
    composerShell.dataset.testid = 'chat-input-shell'
    composerShell.dataset.sessionId = 'session-diff-comment'
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-editor', 'true')
    composer.tabIndex = -1
    composerShell.append(composer)
    document.body.append(composerShell)

    const view = await renderPanel('session-diff-comment')

    await clickElement(view.getByRole('button', { name: 'Comment on src/a.ts new line 11' }))
    const editor = view.getByRole('textbox', { name: 'Review comment' })
    await act(() => {
      fireEvent.change(editor, { target: { value: 'Use a shared helper' } })
    })
    await clickElement(view.getByRole('button', { name: 'Submit review comment' }))

    await waitFor(() => expect(document.activeElement).toBe(composer))
    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-diff-comment']).toMatchObject([
      {
        kind: 'code-comment',
        path: 'src/a.ts',
        absolutePath: '/repo/src/a.ts',
        name: 'a.ts',
        lineStart: 11,
        lineEnd: 11,
        diffSide: 'new',
        hunkId: expect.any(String),
        note: 'Use a shared helper',
        quote: 'const result = buildResult()',
      },
    ])
    expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession['session-diff-comment']).toBe('diff:src/a.ts')
    expect(view.getByTestId('workspace-code')).toBeTruthy()
    composerShell.remove()
    otherComposerShell.remove()
  })

  it('adds selected code from a preview to the chat context without requiring a note', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-code-selection': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-code-selection': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-code-selection': [{
          id: 'file:src/App.ts',
          path: 'src/App.ts',
          kind: 'file',
          title: 'App.ts',
          language: 'text',
          content: 'const title = "Todo"\nexport default title',
          state: 'ok',
          size: 42,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-code-selection': 'file:src/App.ts',
      },
    }))

    const view = await renderPanel('session-code-selection')

    await selectWorkspaceCodeText(view, 1, 'const title = "Todo"', 2, 'export default title')
    const addButtons = view.getAllByRole('button', { name: 'Add to chat' })
    await clickElement(addButtons[addButtons.length - 1]!)

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-code-selection']).toMatchObject([
      {
        kind: 'code-selection',
        path: 'src/App.ts',
        absolutePath: '/repo/src/App.ts',
        name: 'App.ts',
        lineStart: 1,
        lineEnd: 2,
        quote: 'const title = "Todo"\nexport default title',
      },
    ])
    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-code-selection']?.[0]?.note).toBeUndefined()
  })

  it('keeps the selected-code action near the preview instead of the file tree', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-selection-position': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-selection-position': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-selection-position': [{
          id: 'file:src/App.ts',
          path: 'src/App.ts',
          kind: 'file',
          title: 'App.ts',
          language: 'text',
          content: 'const title = "Todo"\nexport default title',
          state: 'ok',
          size: 42,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-selection-position': 'file:src/App.ts',
      },
    }))

    const view = await renderPanel('session-selection-position')

    await selectWorkspaceCodeText(view, 1, 'const title = "Todo"', 1, 'const title = "Todo"')
    const addButtons = view.getAllByRole('button', { name: 'Add to chat' })
    const floatingAddButton = addButtons[addButtons.length - 1]!

    expect(floatingAddButton.style.left).toBe('101px')
    expect(floatingAddButton.style.top).toBe('46px')

    fireEvent.keyDown(view.getByTestId('workspace-code').parentElement?.parentElement ?? view.getByTestId('workspace-code'), {
      key: 'Escape',
    })
    await flushReactWork()
    expect(view.queryAllByRole('button', { name: 'Add to chat' })).toHaveLength(1)
  })

  it('dismisses the selected-code action when clicking outside the popover', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-selection-dismiss': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-selection-dismiss': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-selection-dismiss': [{
          id: 'file:src/App.ts',
          path: 'src/App.ts',
          kind: 'file',
          title: 'App.ts',
          language: 'text',
          content: 'const title = "Todo"\nexport default title',
          state: 'ok',
          size: 42,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-selection-dismiss': 'file:src/App.ts',
      },
    }))

    const view = await renderPanel('session-selection-dismiss')

    await selectWorkspaceCodeText(view, 1, 'const title = "Todo"', 1, 'const title = "Todo"')
    expect(view.getAllByRole('button', { name: 'Add to chat' })).toHaveLength(2)

    await act(async () => {
      fireEvent.pointerDown(document.body)
      await Promise.resolve()
    })
    await flushReactWork()

    expect(view.queryAllByRole('button', { name: 'Add to chat' })).toHaveLength(1)
    expect(window.getSelection()?.toString()).toBe('')
  })

  it('adds selected markdown text from a preview to the chat context', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-markdown-selection': {
          isOpen: true,
          activeView: 'all',
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-markdown-selection': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-markdown-selection': [{
          id: 'file:docs/guide.md',
          path: 'docs/guide.md',
          kind: 'file',
          title: 'guide.md',
          language: 'markdown',
          content: '# Guide\nAlpha note and Beta note',
          state: 'ok',
          size: 33,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-markdown-selection': 'file:docs/guide.md',
      },
    }))

    const view = await renderPanel('session-markdown-selection')
    const paragraph = view.getByText('Alpha note and Beta note')
    const markdownSurface = paragraph.closest('.min-h-0') ?? paragraph

    await selectRenderedText(paragraph, 'Alpha note and Beta note', markdownSurface)
    const addButtons = view.getAllByRole('button', { name: 'Add to chat' })
    const floatingAddButton = addButtons[addButtons.length - 1]!
    await clickElement(floatingAddButton)

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-markdown-selection']).toMatchObject([
      {
        kind: 'code-selection',
        path: 'docs/guide.md',
        absolutePath: '/repo/docs/guide.md',
        name: 'guide.md',
        lineStart: 2,
        lineEnd: 2,
        quote: 'Alpha note and Beta note',
      },
    ])
  })

  it('uses the localized view menu label', async () => {
    await setSettingsState({ ...settingsInitialState, locale: 'zh' })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-zh': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-zh': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
    }))

    const view = await renderPanel('session-zh')

    expect(view.getByRole('button', { name: '已更改文件' })).toBeTruthy()
  })

  it('keeps the workspace header controls compact', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-compact-header': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-compact-header': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
    }))

    const view = await renderPanel('session-compact-header')
    const viewMenuButton = view.getByRole('button', { name: 'Changed files' })
    const refreshButton = view.getByRole('button', { name: 'Refresh workspace' })
    const closeButton = view.getByRole('button', { name: 'Close workspace panel' })

    expect(viewMenuButton.className).toContain('text-[14px]')
    expect(viewMenuButton.className).not.toContain('text-[18px]')
    expect(viewMenuButton.querySelector('.material-symbols-outlined')?.className).toContain('text-[15px]')
    expect(refreshButton.className).toContain('h-8 w-8')
    expect(closeButton.className).toContain('h-8 w-8')
    expect(refreshButton.querySelector('.lucide-refresh-cw')).toBeTruthy()
    expect(closeButton.querySelector('.lucide-x')).toBeTruthy()
  })

  it('shows explicit empty and error states in the changed view', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-empty': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      statusBySession: {
        ...state.statusBySession,
        'session-empty': {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [],
        },
      },
    }))

    const view = await renderPanel('session-empty')

    expect(view.getByText('No changes')).toBeTruthy()

    getMocks().getWorkspaceStatusMock.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'session-error') {
        throw new Error('status failed')
      }
      return useWorkspacePanelStore.getState().statusBySession[sessionId] ?? {
        state: 'ok',
        workDir: '/repo',
        repoName: 'repo',
        branch: 'main',
        isGitRepo: true,
        changedFiles: [],
      }
    })

    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-error': {
          isOpen: true,
          activeView: 'changed',
          hasUserSelectedView: true,
        },
      },
      errors: {
        ...state.errors,
        statusBySession: {
          ...state.errors.statusBySession,
          'session-error': 'status failed',
        },
      },
    }))

    await act(async () => {
      view.rerender(<WorkspacePanel sessionId="session-error" />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(view.getByText('status failed')).toBeTruthy()
    })
  })

  it('keeps a loaded diff visible and marks the preview busy while it refreshes', async () => {
    const refresh = deferred<{ state: 'ok'; path: string; diff: string }>()
    getMocks().getWorkspaceDiffMock.mockReturnValue(refresh.promise)
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-preview-refresh': { isOpen: true, activeView: 'changed' },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-preview-refresh': [{
          id: 'diff:src/a.ts',
          path: 'src/a.ts',
          kind: 'diff',
          title: 'a.ts',
          state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+cached',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-preview-refresh': 'diff:src/a.ts',
      },
    }))

    const view = await renderPanel('session-preview-refresh')
    expect(view.getByText('cached')).toBeTruthy()

    await clickElement(view.getByRole('button', { name: 'Refresh workspace' }))

    expect(view.getByText('cached')).toBeTruthy()
    expect(view.getByTestId('workspace-preview-content').getAttribute('aria-busy')).toBe('true')

    refresh.resolve({
      state: 'ok',
      path: 'src/a.ts',
      diff: '@@ -1 +1 @@\n-old\n+latest',
    })
    await flushReactWork()

    expect(view.getByText('latest')).toBeTruthy()
    expect(view.queryByText('cached')).toBeNull()
    expect(view.getByTestId('workspace-preview-content').getAttribute('aria-busy')).toBe('false')
  })

  it('deduplicates manual refresh clicks and restores the refresh control when the shared request path settles', async () => {
    const refresh = deferred<{ state: 'ok'; path: string; diff: string }>()
    getMocks().getWorkspaceDiffMock.mockReturnValue(refresh.promise)
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-refresh-dedup': { isOpen: true, activeView: 'changed' },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-refresh-dedup': [{
          id: 'diff:src/a.ts',
          path: 'src/a.ts',
          kind: 'diff',
          title: 'a.ts',
          state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+cached',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-refresh-dedup': 'diff:src/a.ts',
      },
    }))

    const view = await renderPanel('session-refresh-dedup')
    getMocks().getWorkspaceDiffMock.mockClear()
    const refreshButton = view.getByRole('button', { name: 'Refresh workspace' })
    await act(async () => {
      fireEvent.click(refreshButton)
      fireEvent.click(refreshButton)
      await Promise.resolve()
    })

    expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledTimes(1)
    expect((refreshButton as HTMLButtonElement).disabled).toBe(true)
    expect(refreshButton.getAttribute('aria-busy')).toBe('true')

    refresh.resolve({ state: 'ok', path: 'src/a.ts', diff: '@@ -1 +1 @@\n-old\n+latest' })
    await flushReactWork()
    expect((refreshButton as HTMLButtonElement).disabled).toBe(false)
    expect(refreshButton.getAttribute('aria-busy')).toBeNull()
    expect(view.getByText('latest')).toBeTruthy()
  })

  it('refreshes every expanded file tree directory instead of leaving nested entries cached', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-tree-refresh': { isOpen: true, activeView: 'all' },
      },
      expandedPathsBySession: {
        ...state.expandedPathsBySession,
        'session-tree-refresh': ['src'],
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        'session-tree-refresh': {
          '': { state: 'ok', path: '', entries: [{ name: 'src', path: 'src', isDirectory: true }] },
          src: { state: 'ok', path: 'src', entries: [{ name: 'App.tsx', path: 'src/App.tsx', isDirectory: false }] },
        },
      },
    }))

    const view = await renderPanel('session-tree-refresh')
    getMocks().getWorkspaceTreeMock.mockClear()

    await clickElement(view.getByRole('button', { name: 'Refresh workspace' }))

    await waitFor(() => {
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-tree-refresh', '')
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-tree-refresh', 'src')
    })
  })

  it('refreshes the folder listing after files change on disk', async () => {
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-folder-list-refresh': { isOpen: true, activeView: 'all' },
      },
      treeBySessionPath: {
        ...state.treeBySessionPath,
        'session-folder-list-refresh': {
          '': { state: 'ok', path: '', entries: [{ name: 'before.txt', path: 'before.txt', isDirectory: false }] },
        },
      },
    }))

    getMocks().getWorkspaceTreeMock.mockResolvedValue({
      state: 'ok',
      path: '',
      entries: [{ name: 'after.txt', path: 'after.txt', isDirectory: false }],
    })

    const view = await renderPanel('session-folder-list-refresh')
    expect(view.getByText('before.txt')).toBeTruthy()

    await clickElement(view.getByRole('button', { name: 'Refresh folder view' }))

    await waitFor(() => {
      expect(view.getByText('after.txt')).toBeTruthy()
      expect(view.queryByText('before.txt')).toBeNull()
      expect(getMocks().getWorkspaceTreeMock).toHaveBeenCalledWith('session-folder-list-refresh', '')
      expect(getMocks().getWorkspaceStatusMock).toHaveBeenCalledWith('session-folder-list-refresh')
    })
  })

  it('localizes an initial missing preview without describing it as a refresh failure', async () => {
    await setSettingsState({ ...settingsInitialState, locale: 'zh' })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-initial-missing-zh': { isOpen: true, activeView: 'changed' },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-initial-missing-zh': [{
          id: 'diff:src/missing.ts',
          path: 'src/missing.ts',
          kind: 'diff',
          title: 'missing.ts',
          state: 'missing',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-initial-missing-zh': 'diff:src/missing.ts',
      },
    }))

    const view = await renderPanel('session-initial-missing-zh')

    expect(view.getByText('文件不存在。')).toBeTruthy()
    expect(view.queryByText(/refresh/i)).toBeNull()
    expect(view.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('localizes stale diff state and completes retry after a non-ok refresh omits an error', async () => {
    const refresh = deferred<{ state: 'missing'; path: string }>()
    const retry = deferred<{ state: 'ok'; path: string; diff: string }>()
    getMocks().getWorkspaceDiffMock
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(retry.promise)
    await setSettingsState({ ...settingsInitialState, locale: 'zh' })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: {
        ...state.panelBySession,
        'session-preview-refresh-error': { isOpen: true, activeView: 'changed' },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        'session-preview-refresh-error': [{
          id: 'diff:src/a.ts',
          path: 'src/a.ts',
          kind: 'diff',
          title: 'a.ts',
          state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+cached',
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        'session-preview-refresh-error': 'diff:src/a.ts',
      },
    }))

    const view = await renderPanel('session-preview-refresh-error')
    await clickElement(view.getByRole('button', { name: '刷新工作区' }))
    refresh.resolve({ state: 'missing', path: 'src/a.ts' })
    await flushReactWork()

    expect(view.getByText('cached')).toBeTruthy()
    expect(view.getByRole('alert').textContent).toContain('文件不存在。')
    expect(view.getByRole('alert').textContent).not.toMatch(/refresh/i)
    await clickElement(view.getByRole('button', { name: '重试' }))

    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByText('cached')).toBeTruthy()
    expect(view.getByTestId('workspace-preview-content').getAttribute('aria-busy')).toBe('true')

    retry.resolve({
      state: 'ok',
      path: 'src/a.ts',
      diff: '@@ -1 +1 @@\n-old\n+recovered',
    })
    await flushReactWork()

    expect(view.getByText('recovered')).toBeTruthy()
    expect(view.queryByText('cached')).toBeNull()
    expect(view.getByTestId('workspace-preview-content').getAttribute('aria-busy')).toBe('false')
  })

  it('cancels a refresh when the active comparison buffer is dirty', async () => {
    const sessionId = 'session-dirty-refresh'
    const comparison = editableComparison()
    getMocks().getWorkspaceDiffMock.mockResolvedValue({
      state: 'ok',
      path: 'src/edit.ts',
      diff: '@@ -1 +1 @@\n-old\n+new',
      comparison,
    })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed' } },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: 'diff:src/edit.ts',
          path: 'src/edit.ts',
          kind: 'diff',
          title: 'edit.ts',
          state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+new',
          comparison,
          comparisonSession: dirtyComparisonSession(),
        }],
      },
      activePreviewTabIdBySession: { ...state.activePreviewTabIdBySession, [sessionId]: 'diff:src/edit.ts' },
    }))

    const view = await renderPanel(sessionId)
    getMocks().getWorkspaceDiffMock.mockClear()
    await clickElement(view.getByRole('button', { name: 'Refresh workspace' }))

    const dialog = view.getByRole('dialog', { name: 'Unsaved comparison changes' })
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Discard' })).toBeTruthy()
    await clickElement(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(view.queryByRole('dialog', { name: 'Unsaved comparison changes' })).toBeNull()
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession?.right.dirty).toBe(true)
  })

  it('recovers each source encoding after a failed decode with no patch rows through real preview actions', async () => {
    const sessionId = 'session-encoding-recovery'
    const path = 'src/edit.ts'
    const initial = editableComparison(path)
    getMocks().getWorkspaceDiffMock.mockImplementation(async (
      _sessionId, _path, _encoding, encodings = { left: 'auto', right: 'auto' },
    ) => ({
      state: 'ok', path, diff: '',
      comparison: {
        ...initial,
        ...Object.fromEntries((['left', 'right'] as const).map((sourceSide) => [sourceSide, {
          ...initial[sourceSide],
          requestedEncoding: encodings[sourceSide],
          actualEncoding: encodings[sourceSide] === 'utf8' ? 'utf8' : 'gbk',
          state: encodings[sourceSide] === 'utf8' ? 'undecodable' : 'ok',
          content: encodings[sourceSide] === 'utf8' ? undefined : sourceSide === 'left' && encodings.left === 'auto' ? '旧\n' : '中文\n',
        }])),
      },
    }))
    await act(async () => {
      await useWorkspacePanelStore.getState().openPreview(sessionId, path, 'diff')
    })
    const view = await renderPanel(sessionId)
    for (const [sourceSide, label] of [['right', 'new'], ['left', 'old']] as const) {
      await act(async () => {
        fireEvent.change(view.getByRole('combobox', { name: `${label} source encoding` }), {
          target: { value: 'utf8' },
        })
      })
      await waitFor(() => {
        const tab = useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]
        expect(tab?.comparison?.[sourceSide].state).toBe('undecodable')
        expect(tab?.comparisonSession).toBeUndefined()
      })
      const recovery = view.getByRole('combobox', { name: `${label} source encoding` })
      expect((recovery as HTMLSelectElement).value).toBe('utf8')
      await act(async () => { fireEvent.change(recovery, { target: { value: 'gbk' } }) })
      await waitFor(() => {
        const session = useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession
        expect(session?.[sourceSide].content).toBe('中文\n')
        expect(session?.[sourceSide].requestedEncoding).toBe('gbk')
      })
      expect(view.getAllByRole('combobox', { name: /source encoding/ })).toHaveLength(2)
    }
    expect(getMocks().getWorkspaceDiffMock).toHaveBeenLastCalledWith(
      sessionId, path, 'auto', { left: 'gbk', right: 'gbk' },
    )
  })

  it('guards per-side encoding reload with Cancel and Discard before requesting fresh bytes', async () => {
    const sessionId = 'session-dirty-encoding'
    const comparison = editableComparison()
    const gbkComparison = {
      ...comparison,
      right: {
        ...comparison.right,
        content: '新\r\n',
        requestedEncoding: 'gbk' as const,
        actualEncoding: 'gbk' as const,
        contentFingerprint: 'sha256:gbk',
        lineEnding: 'crlf' as const,
      },
    }
    getMocks().getWorkspaceDiffMock.mockResolvedValue({
      state: 'ok',
      path: 'src/edit.ts',
      diff: '@@ -1 +1 @@\n-old\n+新',
      comparison: gbkComparison,
    })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed' } },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: 'diff:src/edit.ts', path: 'src/edit.ts', kind: 'diff', title: 'edit.ts', state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+new', comparison, comparisonSession: dirtyComparisonSession(),
        }],
      },
      activePreviewTabIdBySession: { ...state.activePreviewTabIdBySession, [sessionId]: 'diff:src/edit.ts' },
    }))

    const view = await renderPanel(sessionId)
    const rightEncoding = view.getByRole('combobox', { name: 'new source encoding' })
    fireEvent.change(rightEncoding, { target: { value: 'gbk' } })
    let dialog = view.getByRole('dialog', { name: 'Unsaved comparison changes' })
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
    await clickElement(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
    expect((rightEncoding as HTMLSelectElement).value).toBe('auto')

    fireEvent.change(rightEncoding, { target: { value: 'gbk' } })
    dialog = view.getByRole('dialog', { name: 'Unsaved comparison changes' })
    await clickElement(within(dialog).getByRole('button', { name: 'Discard' }))

    await waitFor(() => expect(getMocks().getWorkspaceDiffMock).toHaveBeenCalledWith(
      sessionId,
      'src/edit.ts',
      'auto',
      { left: 'auto', right: 'gbk' },
    ))
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession).toMatchObject({
      right: { requestedEncoding: 'gbk', actualEncoding: 'gbk', dirty: false },
    })
  })

  it('discards a dirty buffer before switching preview tabs', async () => {
    const sessionId = 'session-dirty-switch'
    const comparison = editableComparison()
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed' } },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [
          {
            id: 'diff:src/edit.ts', path: 'src/edit.ts', kind: 'diff', title: 'edit.ts', state: 'ok',
            diff: '@@ -1 +1 @@\n-old\n+new', comparison, comparisonSession: dirtyComparisonSession(),
          },
          {
            id: 'file:src/other.ts', path: 'src/other.ts', kind: 'file', title: 'other.ts', state: 'ok',
            content: 'other\n', previewType: 'text',
          },
        ],
      },
      activePreviewTabIdBySession: { ...state.activePreviewTabIdBySession, [sessionId]: 'diff:src/edit.ts' },
    }))

    const view = await renderPanel(sessionId)
    await clickElement(view.getByRole('tab', { name: /other\.ts/ }))
    const dialog = view.getByRole('dialog', { name: 'Unsaved comparison changes' })
    await clickElement(within(dialog).getByRole('button', { name: 'Discard' }))

    expect(useWorkspacePanelStore.getState().activePreviewTabIdBySession[sessionId]).toBe('file:src/other.ts')
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession).toMatchObject({
      right: { content: 'new\n', dirty: false },
      undoStack: [],
    })
    expect(getMocks().getWorkspaceFileMock).not.toHaveBeenCalled()
  })

  it('keeps a dirty closing tab on CAS conflict, then closes it after a successful save', async () => {
    const sessionId = 'session-dirty-close-save'
    const comparison = editableComparison()
    getMocks().writeWorkspaceFileMock
      .mockResolvedValueOnce({ state: 'conflict', path: 'src/edit.ts', error: 'changed on disk' })
      .mockResolvedValueOnce({ state: 'ok', path: 'src/edit.ts', content: 'edited\n', size: 7 })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed' } },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: 'diff:src/edit.ts', path: 'src/edit.ts', kind: 'diff', title: 'edit.ts', state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+new', comparison, comparisonSession: dirtyComparisonSession(),
        }],
      },
      activePreviewTabIdBySession: { ...state.activePreviewTabIdBySession, [sessionId]: 'diff:src/edit.ts' },
    }))

    const view = await renderPanel(sessionId)
    await clickElement(view.getByRole('button', { name: 'Close tab edit.ts Diff' }))
    let dialog = view.getByRole('dialog', { name: 'Unsaved comparison changes' })
    await clickElement(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('changed on disk'))
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]).toHaveLength(1)
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession?.right.dirty).toBe(true)
    expect(getMocks().writeWorkspaceFileMock).toHaveBeenNthCalledWith(1, sessionId, {
      path: 'src/edit.ts',
      expectedContent: 'new\n',
      expectedFingerprint: 'fp:new\n',
      content: 'edited\n',
      encoding: 'utf8',
      bom: 'none',
      lineEnding: 'lf',
    })

    dialog = view.getByRole('dialog', { name: 'Unsaved comparison changes' })
    await clickElement(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId] ?? []).toEqual([]))
    expect(getMocks().writeWorkspaceFileMock).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('preserves the comparison when granting external write access (rejected: %s)', async (rejected) => {
    const sessionId = 'session-external-write-access'
    const comparisonPath = 'legacy-svn/tracked.ts'
    const comparison = editableComparison(comparisonPath)
    const readOnlyComparison: WorkspaceComparison = {
      ...comparison,
      right: {
        ...comparison.right,
        writable: false,
        readOnlyReason: 'Registered external roots are read-only.',
      },
    }
    const writableComparison: WorkspaceComparison = {
      ...comparison,
      right: { ...comparison.right, writable: true, readOnlyReason: undefined },
    }
    getMocks().getWorkspaceDiffMock.mockResolvedValue({
      state: 'ok',
      path: comparisonPath,
      diff: '@@ -1 +1 @@\n-old\n+new',
      comparison: writableComparison,
    })
    await setWorkspaceState((state) => ({
      ...state,
      panelBySession: { ...state.panelBySession, [sessionId]: { isOpen: true, activeView: 'changed' } },
      statusBySession: {
        ...state.statusBySession,
        [sessionId]: {
          state: 'ok',
          workDir: '/repo',
          repoName: 'repo',
          branch: 'main',
          isGitRepo: true,
          changedFiles: [{
            path: comparisonPath,
            status: 'modified',
            additions: 1,
            deletions: 1,
          }],
        },
      },
      previewTabsBySession: {
        ...state.previewTabsBySession,
        [sessionId]: [{
          id: `diff:${comparisonPath}`,
          path: comparisonPath,
          kind: 'diff',
          title: 'tracked.ts',
          state: 'ok',
          diff: '@@ -1 +1 @@\n-old\n+new',
          diffSource: { kind: 'workspace' },
          comparison: readOnlyComparison,
          comparisonSession: createWorkspaceComparisonSession(readOnlyComparison)!,
        }],
      },
      activePreviewTabIdBySession: {
        ...state.activePreviewTabIdBySession,
        [sessionId]: `diff:${comparisonPath}`,
      },
    }))

    const view = await renderPanel(sessionId)
    getMocks().getWorkspaceDiffMock.mockClear()
    getMocks().getWorkspaceDiffMock.mockResolvedValue({ state: 'missing', path: comparisonPath })
    if (rejected) getMocks().grantWorkspaceFileWriteAccessMock.mockRejectedValueOnce(new Error('Access denied'))
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession?.right).toMatchObject({
      source: { kind: 'working_tree', path: comparisonPath },
      writable: false,
      readOnlyReason: 'Registered external roots are read-only.',
    })
    await clickElement(view.getByRole('button', { name: 'Allow editing this file' }))

    await waitFor(() => expect(getMocks().grantWorkspaceFileWriteAccessMock).toHaveBeenCalledWith(
      sessionId,
      comparisonPath,
    ))
    if (rejected) {
      await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Access denied'))
      expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession?.right.writable).toBe(false)
      expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
      expect(view.queryByRole('textbox', { name: 'Edit final version line 1' })).toBeNull()
      return
    }
    await waitFor(() => expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession).toMatchObject({
      right: { writable: true },
    }))
    expect(getMocks().getWorkspaceDiffMock).not.toHaveBeenCalled()
    expect(view.queryByRole('button', { name: 'Allow editing this file' })).toBeNull()
    const editor = view.getByRole('textbox', { name: 'Edit final version line 1' })
    await act(async () => {
      fireEvent.focus(editor)
      fireEvent.change(editor, { target: { value: 'edited' } })
      fireEvent.blur(editor)
    })
    getMocks().writeWorkspaceFileMock
      .mockResolvedValueOnce({ state: 'conflict', path: comparisonPath })
      .mockResolvedValueOnce({ state: 'ok', path: comparisonPath, content: 'edited\n', size: 7 })
    await clickElement(view.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(getMocks().writeWorkspaceFileMock).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      path: comparisonPath, content: 'edited\n', expectedFingerprint: 'fp:new\n',
    })))
    expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession?.right.dirty).toBe(true)
    await clickElement(view.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(useWorkspacePanelStore.getState().previewTabsBySession[sessionId]?.[0]?.comparisonSession?.right.dirty).toBe(false))
  })
})
