import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { NavigatorPluginSlot, setUIPluginEnabled } from './NavigatorPluginSlot'
import { uiPluginRegistry, type UIPlugin } from './registry'

const context = { sessionId: 'session', projectPath: '/project', revealPath: async () => {} }
afterEach(() => { cleanup(); localStorage.clear() })

describe('navigator plugin slots', () => {
  it('renders both contributions and disables only the chosen plugin', () => {
    const first: UIPlugin = { id: 'test-one', name: 'One', defaultEnabled: true, contributions: [
      { id: 'toolbar', slot: 'navigator.toolbar', component: () => <span>first toolbar</span> },
      { id: 'panel', slot: 'navigator.panel', component: () => <span>first panel</span> },
    ] }
    const second: UIPlugin = { id: 'test-two', name: 'Two', defaultEnabled: true, contributions: [
      { id: 'toolbar', slot: 'navigator.toolbar', component: () => <span>second toolbar</span> },
    ] }
    const disposeFirst = uiPluginRegistry.register(first)
    const disposeSecond = uiPluginRegistry.register(second)
    try {
      const view = render(<><NavigatorPluginSlot slot="navigator.toolbar" context={context} /><NavigatorPluginSlot slot="navigator.panel" context={context} /></>)
      expect(screen.getByText('first panel')).toBeTruthy()
      act(() => setUIPluginEnabled(first, false))
      view.rerender(<><NavigatorPluginSlot slot="navigator.toolbar" context={context} /><NavigatorPluginSlot slot="navigator.panel" context={context} /></>)
      expect(screen.queryByText('first toolbar')).toBeNull()
      expect(screen.queryByText('first panel')).toBeNull()
      expect(screen.getByText('second toolbar')).toBeTruthy()
      act(() => setUIPluginEnabled(first, true))
    } finally { cleanup(); disposeFirst(); disposeSecond() }
  })
})

it('observes settings changed in another window', () => {
  const plugin: UIPlugin = { id: 'cross-window-test', name: 'Cross', defaultEnabled: true, contributions: [{ id: 'panel', slot: 'navigator.panel', component: () => <span>cross-window plugin</span> }] }
  const dispose = uiPluginRegistry.register(plugin)
  try {
    render(<NavigatorPluginSlot slot="navigator.panel" context={context} />)
    expect(screen.getByText('cross-window plugin')).toBeTruthy()
    act(() => {
      localStorage.setItem('cc-haha.ui-plugins.disabled.v1', JSON.stringify({ 'cross-window-test': false }))
      window.dispatchEvent(new StorageEvent('storage', { key: 'cc-haha.ui-plugins.disabled.v1' }))
    })
    expect(screen.queryByText('cross-window plugin')).toBeNull()
  } finally { cleanup(); dispose(); localStorage.clear(); window.dispatchEvent(new StorageEvent('storage', { key: 'cc-haha.ui-plugins.disabled.v1' })) }
})
