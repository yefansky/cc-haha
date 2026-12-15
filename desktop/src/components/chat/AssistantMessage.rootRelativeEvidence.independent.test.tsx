import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAssistantOutputFileHref } from '../../lib/assistantOutputTargets'

const WORK_DIR = 'G:/workspace'
const VERIFIED_FILE = 'G:/workspace/星河项目/reports/session/航行纪要.md'
const ENCODED_ROOT_HREF = '/reports/session/%E8%88%AA%E8%A1%8C%E7%BA%AA%E8%A6%81.md'

const testDoubles = vi.hoisted(() => ({
  openPreviewLink: vi.fn(() => true),
  resolveFileReference: vi.fn(async (_session: string, request: { reference: string; candidates?: string[] }) => ({
    state: 'resolved', complete: true, path: request.candidates?.[0] ?? request.reference,
    scope: { workDir: 'G:/workspace', permissionGeneration: 1 },
  })),
  buildMenu: vi.fn().mockResolvedValue([]),
  workspaceState: {
    statusBySession: {
      'session-orbit': { workDir: 'G:/workspace' },
    },
  },
}))

vi.mock('../../lib/openWithMenuItems', () => ({ buildOpenWithMenuItemsForHref: testDoubles.buildMenu }))
vi.mock('../../api/sessions', () => ({ sessionsApi: { resolveFileReference: testDoubles.resolveFileReference } }))

vi.mock('../../lib/openPreviewLink', () => ({
  openPreviewLink: testDoubles.openPreviewLink,
}))

vi.mock('../../stores/workspacePanelStore', () => ({
  useWorkspacePanelStore: Object.assign(
    (selector: (state: typeof testDoubles.workspaceState) => unknown) => selector(testDoubles.workspaceState),
    { getState: () => testDoubles.workspaceState },
  ),
}))

vi.mock('../../i18n', () => ({
  t: (key: string) => key,
  useTranslation: () => (key: string) => key,
}))

vi.mock('./AssistantOutputTargetCard', () => ({ AssistantOutputTargetCard: () => null }))
vi.mock('./InlineImageGallery', () => ({ InlineImageGallery: () => null }))
vi.mock('./InlineVideoGallery', () => ({ InlineVideoGallery: () => null }))
vi.mock('./MessageActionBar', () => ({ MessageActionBar: () => null }))
vi.mock('./TurnCompletionStamp', () => ({ TurnCompletionStamp: () => null }))
vi.mock('@/components/composite/OpenWithMenu', () => ({ OpenWithMenu: () => null }))

import { AssistantMessage } from './AssistantMessage'
import { invalidateAssistantFileNavigation } from '../../lib/useAssistantFileActions'

beforeEach(() => invalidateAssistantFileNavigation())

function resolve(
  href: string,
  referencedFiles: string[] | undefined,
  workDir = WORK_DIR,
) {
  return resolveAssistantOutputFileHref(href, { workDir, referencedFiles })
}

afterEach(() => {
  cleanup()
  testDoubles.openPreviewLink.mockReset().mockReturnValue(true)
})

describe('root-relative assistant file links use verified evidence conservatively', () => {
  it('re-anchors an encoded Chinese href to the sole verified full-suffix match', () => {
    expect(resolve(ENCODED_ROOT_HREF, [VERIFIED_FILE]))
      .toBe('星河项目/reports/session/航行纪要.md')
  })

  it('keeps a root-relative href when there is no verified file evidence', () => {
    const href = '/notes/launch/启动说明.md'

    expect(resolve(href, undefined)).toBe(href)
  })

  it('keeps a root-relative href when the complete suffix is ambiguous', () => {
    const href = '/briefs/release/验收清单.md'

    expect(resolve(href, [
      'G:/workspace/北区/briefs/release/验收清单.md',
      'G:/workspace/南区/briefs/release/验收清单.md',
    ])).toBe(href)
  })

  it('does not promote a basename-only root href into a unique nested-file guess', () => {
    const href = '/孤本.md'

    expect(resolve(href, ['G:/workspace/档案馆/深层目录/孤本.md'])).toBe(href)
  })

  it.each([
    '//fileserver/share/reports/session/航行纪要.md',
    '\\\\fileserver\\share\\reports\\session\\航行纪要.md',
  ])('preserves forward- or backslash UNC input: %s', (href) => {
    expect(resolve(href, [VERIFIED_FILE])).toBe(href)
  })

  it.each([
    '/reports%2Fsession/%E8%88%AA%E8%A1%8C%E7%BA%AA%E8%A6%81.md',
    '/reports%5Csession%5C%E8%88%AA%E8%A1%8C%E7%BA%AA%E8%A6%81.md',
  ])('does not give an encoded separator new path semantics: %s', (href) => {
    expect(resolve(href, [VERIFIED_FILE])).toBe(href)
  })

  it.each([
    '/%2e%2e/reports/session/%E8%88%AA%E8%A1%8C%E7%BA%AA%E8%A6%81.md',
    '/%252e%252e/reports/session/%E8%88%AA%E8%A1%8C%E7%BA%AA%E8%A6%81.md',
  ])('does not reconcile encoded traversal input: %s', (href) => {
    expect(resolve(href, [VERIFIED_FILE])).toBe(href)
  })
})

describe('AssistantMessage root-relative link click boundary', () => {
  it('keeps an explicit root path as the authorized target even when evidence suggests another file', async () => {
    render(
      <AssistantMessage
        sessionId="session-orbit"
        content={`[打开航行纪要](${ENCODED_ROOT_HREF})`}
        turnReferencedFiles={[VERIFIED_FILE]}
      />,
    )

    const link = screen.getByRole('link', { name: '打开航行纪要' })
    expect(link).not.toHaveAttribute('title', expect.stringContaining('星河项目'))
    fireEvent.click(link)

    await waitFor(() => expect(testDoubles.openPreviewLink)
      .toHaveBeenCalledWith('/reports/session/航行纪要.md', 'session-orbit'))
  })

  it('refuses a different target returned for an explicit root path', async () => {
    testDoubles.resolveFileReference.mockResolvedValueOnce({
      state: 'resolved', complete: true, path: VERIFIED_FILE,
      scope: { workDir: WORK_DIR, permissionGeneration: 1 },
    })
    render(<AssistantMessage sessionId="session-orbit" content={`[打开航行纪要](${ENCODED_ROOT_HREF})`} turnReferencedFiles={[VERIFIED_FILE]} />)
    fireEvent.click(screen.getByRole('link', { name: '打开航行纪要' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(testDoubles.openPreviewLink).not.toHaveBeenCalled()
  })
})


describe('AssistantMessage file path hover', () => {
  it.each(['send.py', '`send.py`', '[send.py](send.py)'])('shares the nested source target for %s', async (reference) => {
    render(<AssistantMessage sessionId="session-orbit" content={`| 文件 |\n| --- |\n| ${reference} |`} turnReferencedFiles={['G:/workspace/项目/scripts/send.py']} />)
    const link = screen.getByRole('link', { name: 'send.py' })
    expect(link).toHaveAttribute('title', 'G:/workspace/项目/scripts/send.py')
    fireEvent.click(link)
    await waitFor(() => expect(testDoubles.openPreviewLink).toHaveBeenCalledWith('G:/workspace/项目/scripts/send.py', 'session-orbit'))
  })

  it('refreshes titles when evidence changes without changing Markdown', () => {
    const { rerender } = render(<AssistantMessage sessionId="session-orbit" content="send.py" turnReferencedFiles={['G:/workspace/a/send.py']} />)
    expect(screen.getByRole('link')).toHaveAttribute('title', 'G:/workspace/a/send.py')
    rerender(<AssistantMessage sessionId="session-orbit" content="send.py" turnReferencedFiles={['G:/workspace/b/send.py']} />)
    expect(screen.getByRole('link')).toHaveAttribute('title', 'G:/workspace/b/send.py')
  })
})


it('uses the hover target for the context menu too', async () => {
  render(<AssistantMessage sessionId="session-orbit" content="`send.py`" turnReferencedFiles={['G:/workspace/scripts/send.py']} />)
  const link = screen.getByRole('link', { name: 'send.py' })
  fireEvent.contextMenu(link)
  await waitFor(() => expect(testDoubles.buildMenu).toHaveBeenCalledWith(link.title, expect.objectContaining({ sessionId: 'session-orbit', workDir: 'G:/workspace' })))
})
