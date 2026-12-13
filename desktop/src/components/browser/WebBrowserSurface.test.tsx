import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebBrowserSurface, injectHtmlBaseHref } from './WebBrowserSurface'
import { handleMobileBack } from '../../hooks/useMobileBack'
import { useBrowserPanelStore } from '../../stores/browserPanelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { setBaseUrl, getDefaultBaseUrl } from '../../api/client'

beforeEach(() => {
  useBrowserPanelStore.setState(useBrowserPanelStore.getInitialState(), true)
  useSettingsStore.setState({ locale: 'en' })
  setBaseUrl('https://gateway.example')
})
afterEach(() => { cleanup(); setBaseUrl(getDefaultBaseUrl()) })

describe('injectHtmlBaseHref', () => {
  it('inserts base into an existing head', () => {
    expect(injectHtmlBaseHref('<html><head><title>t</title></head><body>x</body></html>', 'https://gw/local-file/G%3A/a/')).toBe(
      '<html><head><base href="https://gw/local-file/G%3A/a/"><title>t</title></head><body>x</body></html>',
    )
  })
})

describe('WebBrowserSurface', () => {
  it('renders local HTML through the current gateway in an isolated frame and supports reload', async () => {
    useBrowserPanelStore.getState().open('s', 'G:/reports/报告.html')
    render(<WebBrowserSurface sessionId="s" />)
    const frame = await screen.findByTitle('Browser')
    // jsdom fetch to gateway.example fails → fallback to direct iframe src
    await waitFor(() => expect(frame).toHaveAttribute('src', 'https://gateway.example/local-file/G%3A/reports/%E6%8A%A5%E5%91%8A.html'))
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', 'https://gateway.example/local-file/G%3A/reports/%E6%8A%A5%E5%91%8A.html?download=1')
    fireEvent.load(frame)
    expect(useBrowserPanelStore.getState().bySession.s?.loading).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(useBrowserPanelStore.getState().bySession.s?.loading).toBe(true)
    await screen.findByTitle('Browser')
  })

  it('uses Android back for browser history before leaving the workbench', () => {
    useBrowserPanelStore.getState().open('s', 'https://gateway.example/one.html')
    render(<WebBrowserSurface sessionId="s" />)
    act(() => useBrowserPanelStore.getState().navigate('s', 'https://gateway.example/two.html'))
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.getByTitle('Browser')).toHaveAttribute('src', 'https://gateway.example/one.html')
    expect(handleMobileBack()).toBe(false)
  })

  it('navigates back to a prior document and rejects executable URL schemes', async () => {
    useBrowserPanelStore.getState().open('s', 'https://gateway.example/one.html')
    render(<WebBrowserSurface sessionId="s" />)
    await waitFor(() => expect(screen.getByTitle('Browser')).toHaveAttribute('src', 'https://gateway.example/one.html'))
    expect(screen.queryByRole('link', { name: 'Download' })).not.toBeInTheDocument()
    act(() => useBrowserPanelStore.getState().navigate('s', 'https://gateway.example/two.html'))
    await waitFor(() => expect(screen.getByTitle('Browser')).toHaveAttribute('src', 'https://gateway.example/two.html'))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.getByTitle('Browser')).toHaveAttribute('src', 'https://gateway.example/one.html'))
    act(() => useBrowserPanelStore.getState().navigate('s', 'javascript:alert(1)'))
    expect(screen.queryByTitle('Browser')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })
})
