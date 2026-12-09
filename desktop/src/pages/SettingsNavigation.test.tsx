import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mobileViewport = vi.hoisted(() => ({ current: false }))
vi.mock('../hooks/useMobileViewport', () => ({ useMobileViewport: () => mobileViewport.current }))

vi.mock('../api/traces', () => ({
  tracesApi: {
    list: vi.fn().mockResolvedValue({
      total: 0,
      storageDir: '/tmp/cc-haha/traces',
      settings: { enabled: true, storageDir: '/tmp/cc-haha/traces' },
      traces: [],
    }),
    deleteSession: vi.fn(),
  },
}))

import { Settings } from './Settings'
import { handleMobileBack } from '../hooks/useMobileBack'
import { SETTINGS_TAB_ID, useTabStore } from '../stores/tabStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'

/**
 * The rail is a scroll container taller than its viewport, and Settings
 * remounts every time the tab is re-entered — notably when a trace tab's "back
 * to list" walks the user here. These cover the two halves of landing
 * correctly: the right section is shown, and its rail entry is in view.
 */
describe('Settings section navigation', () => {
  const scrollIntoView = vi.fn()

  beforeEach(() => {
    mobileViewport.current = false
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    })
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ activeSettingsTab: 'providers', pendingSettingsTab: null })
  })

  afterEach(() => {
    cleanup()
    scrollIntoView.mockClear()
    useUIStore.setState({ activeSettingsTab: 'providers', pendingSettingsTab: null })
  })

  it('opens the section a pending request asked for and clears the request', async () => {
    useUIStore.setState({ pendingSettingsTab: 'trace' })

    render(<Settings />)

    expect(await screen.findByRole('heading', { level: 1, name: 'Trace list' })).toBeInTheDocument()
    expect(useUIStore.getState().activeSettingsTab).toBe('trace')
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  })

  it('brings the selected rail entry into view on mount', async () => {
    useUIStore.setState({ activeSettingsTab: 'trace' })

    render(<Settings />)

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    })
    const railEntry = screen.getByRole('button', { name: 'Trace', current: 'page' })
    expect(railEntry).toBeInTheDocument()
  })

  it('follows the selection when another section is picked', () => {
    render(<Settings />)
    scrollIntoView.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Diagnostics' }))

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    expect(useUIStore.getState().activeSettingsTab).toBe('diagnostics')
  })

  it('keeps the rail on paper so the Settings tab meets its own content', () => {
    render(<Settings />)

    const rail = screen.getByRole('button', { name: 'Providers' })
      .closest('div[class*="w-[195px]"]')

    // This rail is what sits directly under the Settings tab, and the tab is
    // filled with paper precisely so its bottom edge runs unbroken into the
    // view it opens onto. The rail used to be
    // `--color-surface-container-low`, which resolves to the same value as the
    // strip's trough — making Settings the one tab in the app whose paper met
    // a different colour at its own bottom edge, a white card stranded on a
    // grey panel. Paper plus the rule, the way the workbench and the diff
    // split already do it.
    expect(rail?.className).toContain('bg-[var(--color-surface)]')
    expect(rail?.className).not.toContain('bg-[var(--color-surface-container-low)]')
    // The rule is what separates the rail from the section beside it now, so
    // it is load-bearing rather than trim.
    expect(rail?.className).toContain('border-r')
    // Page chrome stays left-pinned. Chasing the settings tab's strip offset used
    // to shove this rail mid-panel whenever the tab was not leading.
    expect((rail as HTMLElement).style.marginLeft).toBe('')
  })
})


describe('Settings mobile back', () => {
  beforeEach(() => {
    mobileViewport.current = true
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ activeSettingsTab: 'providers', pendingSettingsTab: null })
    useTabStore.setState({
      activeTabId: SETTINGS_TAB_ID,
      tabs: [
        { sessionId: 'session-1', title: 'Chat', type: 'session', status: 'idle' },
        { sessionId: SETTINGS_TAB_ID, title: 'Settings', type: 'settings', status: 'idle' },
      ],
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('uses Android back to return to the previous tab', () => {
    render(<Settings />)
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(useTabStore.getState().activeTabId).toBe('session-1')
  })

  it('returns to the previous tab with the in-page back control', () => {
    render(<Settings />)
    fireEvent.click(screen.getByTestId('settings-mobile-back').querySelector('button')!)
    expect(useTabStore.getState().activeTabId).toBe('session-1')
    expect(useTabStore.getState().tabs.some((tab) => tab.sessionId === SETTINGS_TAB_ID)).toBe(false)
  })
})
