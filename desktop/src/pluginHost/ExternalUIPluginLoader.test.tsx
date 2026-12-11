import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ExternalUIPluginLoader } from './ExternalUIPluginLoader'
import { NavigatorPluginSlot, setUIPluginEnabled } from './NavigatorPluginSlot'
import { uiPluginRegistry } from './registry'

const mocks = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/api/client', () => ({ api: { get: mocks.get }, getApiContextRevision: () => 0, subscribeApiContext: () => () => {} }))
vi.mock('@/api/sessions', () => ({ sessionsApi: { getMessages: vi.fn(), getTurnCheckpoints: vi.fn() } }))
afterEach(() => { cleanup(); localStorage.clear() })

it('loads an independently installed plugin, enables its sandbox, and forwards its reveal command', async () => {
  mocks.get.mockResolvedValue({ plugins: [{ id: 'external-test', name: 'External test', contributions: [{ id: 'panel', slot: 'navigator.panel', html: '<button>hello</button>', height: 140 }] }] })
  const revealPath = vi.fn().mockResolvedValue(undefined)
  render(<><ExternalUIPluginLoader /><NavigatorPluginSlot slot="navigator.panel" context={{ sessionId: 's', projectPath: '/work', revealPath }} /></>)
  await waitFor(() => expect(uiPluginRegistry.list().find((item) => item.id === 'external-test')).toBeTruthy())
  expect(screen.queryByTitle('External test')).toBeNull()
  const plugin = uiPluginRegistry.list().find((item) => item.id === 'external-test')!
  act(() => setUIPluginEnabled(plugin, true))
  const iframe = screen.getByTitle('External test') as HTMLIFrameElement
  expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
  fireEvent(window, new MessageEvent('message', { source: iframe.contentWindow, data: { type: 'cc-haha.request', id: '1', method: 'reveal', path: 'tasks/a' } }))
  await waitFor(() => expect(revealPath).toHaveBeenCalledWith('tasks/a'))
  act(() => setUIPluginEnabled(plugin, false))
  expect(screen.queryByTitle('External test')).toBeNull()
})
