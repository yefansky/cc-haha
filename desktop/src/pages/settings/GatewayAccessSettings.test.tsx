import { StrictMode } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'
import { GatewayAccessSettings } from './GatewayAccessSettings'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { GATEWAY_ERROR_CODES, type GatewayConfig, type GatewayHost, type GatewayStatus, type GatewayTestResult } from '@/lib/desktopHost/gatewayTypes'
import { useSettingsStore } from '@/stores/settingsStore'
import { en } from '@/i18n/locales/en'
import { zh } from '@/i18n/locales/zh'
import { zh as zhTW } from '@/i18n/locales/zh-TW'
import { jp } from '@/i18n/locales/jp'
import { kr } from '@/i18n/locales/kr'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('GatewayAccessSettings', () => {
  let gateway: GatewayHost
  let config: GatewayConfig
  let status: GatewayStatus
  let listener: (next: GatewayStatus) => void
  let unsubscribe: ReturnType<typeof vi.fn>
  let original: typeof window.desktopHost

  beforeEach(() => {
    original = window.desktopHost
    useSettingsStore.getState().setLocale('en')
    config = { gatewayUrl: 'https://gateway.example', hasKey: true, credentialStorage: 'encrypted', autoStart: false }
    status = { generation: 0, state: 'stopped' }
    unsubscribe = vi.fn()
    gateway = {
      getConfig: vi.fn(async () => config),
      saveConfig: vi.fn(async input => {
        config = { ...config, gatewayUrl: input.gatewayUrl, autoStart: input.autoStart ?? config.autoStart, hasKey: !!input.accessKey || config.hasKey }
        return config
      }),
      bindCode: vi.fn(async () => { config = { ...config, gatewayUrl: 'https://gateway.example', hasKey: true, credentialStorage: 'encrypted' }; return config }),
      unbind: vi.fn(async () => {
        config = { ...config, hasKey: false, credentialStorage: 'none' }
        status = { generation: status.generation + 1, state: 'stopped' }
        listener(status)
        return { config, remoteRevoked: true }
      }),
      recoverConfig: vi.fn(async () => { config = { ...config, hasKey: false, credentialStorage: 'none' }; return config }),
      clearKey: vi.fn(async () => { config = { ...config, hasKey: false, credentialStorage: 'none' }; return config }),
      getStatus: vi.fn(async () => status),
      onStatus: vi.fn(async handler => { listener = handler; return unsubscribe }),
      testConnection: vi.fn(async () => ({ localReady: true, gatewayConnected: true, keyAccepted: true, endToEndVerified: false })),
      start: vi.fn(async () => { status = { generation: status.generation + 1, state: 'online' }; listener(status); return status }),
      stop: vi.fn(async () => { status = { generation: status.generation + 1, state: 'stopped' }; listener(status); return status }),
    }
    window.desktopHost = { ...browserHost, isDesktop: true, gateway }
  })
  afterEach(() => { cleanup(); window.desktopHost = original })

  async function ready() {
    render(<GatewayAccessSettings />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start connection' })).toBeEnabled())
    return userEvent.setup()
  }

  it('opens the login URL derived from the saved gateway origin through the native shell', async () => {
    const open = vi.spyOn(window.desktopHost!.shell, 'open').mockResolvedValue(undefined)
    const user = await ready()

    await user.click(screen.getByRole('button', { name: 'Open in browser' }))

    await waitFor(() => expect(open).toHaveBeenCalledWith('https://gateway.example/gateway/login'))
  })

  it('binds from one code and shows only the saved gateway origin after success', async () => {
    config = { gatewayUrl: '', hasKey: false, credentialStorage: 'none', autoStart: false }
    render(<GatewayAccessSettings />)
    await screen.findByLabelText('Binding code')
    const user = userEvent.setup()
    expect(screen.getByLabelText('Binding code')).toBeInTheDocument()
    expect(screen.queryByLabelText('Access key')).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('Binding code'), 'cgb1.example.signature')
    await user.click(screen.getByRole('button', { name: 'Bind gateway' }))
    await waitFor(() => expect(screen.getByLabelText('Gateway login URL')).toHaveValue('https://gateway.example/gateway/login'))
    expect(gateway.bindCode).toHaveBeenCalledWith('cgb1.example.signature', false)
    expect(screen.queryByLabelText('Binding code')).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'QR code for the gateway address' })).toBeInTheDocument()
  })

  it('unbinds locally and reports whether the gateway was reachable', async () => {
    const user = await ready()
    vi.mocked(gateway.unbind).mockImplementationOnce(async () => {
      config = { ...config, hasKey: false, credentialStorage: 'none' }
      return { config, remoteRevoked: false }
    })
    await user.click(screen.getByRole('button', { name: 'Unbind / bind another gateway' }))
    await waitFor(() => expect(screen.getByText(/Unbound on this computer/)).toBeInTheDocument())
    expect(gateway.unbind).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Binding code')).toBeInTheDocument()
  })

  it('refreshes the binding card immediately when the gateway revokes the key', async () => {
    await ready()
    config = { ...config, hasKey: false, credentialStorage: 'none' }
    act(() => listener({ generation: 1, state: 'error', code: 'KEY_REVOKED' }))
    expect(await screen.findByLabelText('Binding code')).toBeInTheDocument()
    expect(screen.queryByLabelText('Gateway login URL')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(en['settings.gateway.error.KEY_REVOKED'])
    expect(gateway.getConfig).toHaveBeenCalledTimes(2)
  })

  it('drives start and stop from host results and ignores old generation events', async () => {
    const user = await ready()
    await user.click(screen.getByRole('button', { name: 'Start connection' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Online'))
    for (const name of ['Save gateway settings', 'Test connection', 'Start connection']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByRole('button', { name: 'Unbind / bind another gateway' })).toBeEnabled()
    expect(screen.getByLabelText('Gateway login URL')).toBeDisabled()
    act(() => listener({ generation: 0, state: 'error', code: 'KEY_INVALID' }))
    expect(screen.getByRole('status')).toHaveTextContent('Online')
    await user.click(screen.getByRole('button', { name: 'Stop connection' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Stopped'))
    expect(gateway.stop).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled()
  })

  it('allows local unbind while a gateway connection is retrying', async () => {
    const user = await ready()
    await user.click(screen.getByRole('button', { name: 'Start connection' }))
    act(() => listener({ generation: 1, state: 'backoff' }))
    expect(screen.getByRole('status')).toHaveTextContent('Waiting to reconnect')
    const unbind = screen.getByRole('button', { name: 'Unbind / bind another gateway' })
    expect(unbind).toBeEnabled()
    await user.click(unbind)
    await waitFor(() => expect(screen.getByLabelText('Binding code')).toBeInTheDocument())
    expect(screen.getByText('Stopped')).toBeInTheDocument()
    expect(gateway.unbind).toHaveBeenCalledTimes(1)
  })

  it('does not replace a newer event with a late same-generation action response', async () => {
    const user = await ready()
    const start = deferred<GatewayStatus>()
    vi.mocked(gateway.start).mockReturnValueOnce(start.promise)
    await user.click(screen.getByRole('button', { name: 'Start connection' }))
    act(() => listener({ generation: 1, state: 'online' }))
    await act(async () => start.resolve({ generation: 1, state: 'connecting' }))
    expect(screen.getByRole('status')).toHaveTextContent('Online')
  })

  it('distinguishes handshake from end-to-end proof and prevents duplicate tests', async () => {
    const user = await ready()
    const test = deferred<GatewayTestResult>()
    vi.mocked(gateway.testConnection).mockReturnValueOnce(test.promise)
    await user.click(screen.getByRole('button', { name: 'Test connection' }))
    for (const name of ['Save gateway settings', 'Unbind / bind another gateway', 'Test connection', 'Start connection']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    await user.click(screen.getByRole('button', { name: 'Test connection' }))
    expect(gateway.testConnection).toHaveBeenCalledTimes(1)
    await act(async () => test.resolve({ localReady: true, gatewayConnected: true, keyAccepted: true, endToEndVerified: false }))
    const results = screen.getByLabelText('Connection test results')
    expect(within(results).getAllByText('Verified')).toHaveLength(3)
    expect(within(results).getByText('H5 end-to-end verified').parentElement).toHaveTextContent('Not verified')
    vi.mocked(gateway.testConnection).mockResolvedValueOnce({ localReady: true, gatewayConnected: true, keyAccepted: true, endToEndVerified: true })
    await user.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() => expect(within(screen.getByLabelText('Connection test results')).getAllByText('Verified')).toHaveLength(4))
  })

  it('warns for HTTP and memory-only storage including restart consequences', async () => {
    config = { ...config, gatewayUrl: 'http://192.168.1.2:8080', credentialStorage: 'memory' }
    await ready()
    expect(screen.getByText(/HTTP is unencrypted/)).toBeInTheDocument()
    expect(screen.getByText(/After restarting the app, enter it again/)).toBeInTheDocument()
  })

  it.each(GATEWAY_ERROR_CODES)('maps %s without showing raw diagnostics', async code => {
    const user = await ready()
    vi.mocked(gateway.testConnection).mockRejectedValueOnce({ code, message: 'private-secret raw subprocess log' })
    await user.click(screen.getByRole('button', { name: 'Test connection' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(en[`settings.gateway.error.${code}`])
    expect(screen.queryByText(/private-secret/)).not.toBeInTheDocument()
  })

  it('maps unknown failures to a fixed generic error and preserves the unsent binding code', async () => {
    const user = await ready()
    await user.click(screen.getByRole('button', { name: 'Unbind / bind another gateway' }))
    await user.type(screen.getByLabelText('Binding code'), 'cgb1.unsent-code.signature')
    vi.mocked(gateway.bindCode).mockRejectedValueOnce(new Error('raw-secret'))
    await user.click(screen.getByRole('button', { name: 'Bind gateway' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect to the gateway.')
    expect(screen.getByLabelText('Binding code')).toHaveValue('cgb1.unsent-code.signature')
  })

  it('offers retry after a transient loading failure without resetting credentials', async () => {
    vi.mocked(gateway.getConfig).mockRejectedValueOnce(new Error('offline private-secret'))
    render(<GatewayAccessSettings />)
    const retry = await screen.findByRole('button', { name: 'Retry loading' })
    await waitFor(() => expect(retry).toBeEnabled())
    expect(screen.queryByRole('button', { name: 'Back up and reset saved key' })).not.toBeInTheDocument()
    await userEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start connection' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(gateway.recoverConfig).not.toHaveBeenCalled()
  })

  it('recovers unreadable credentials explicitly and permits a new binding code', async () => {
    vi.mocked(gateway.getConfig).mockRejectedValueOnce(new Error('STORAGE_ERROR'))
    render(<GatewayAccessSettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent(en['settings.gateway.error.STORAGE_ERROR'])
    const reset = screen.getByRole('button', { name: 'Back up and reset saved key' })
    await waitFor(() => expect(reset).toBeEnabled())
    expect(gateway.recoverConfig).not.toHaveBeenCalled()
    await userEvent.click(reset)
    await waitFor(() => expect(screen.getByLabelText('Binding code')).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Start connection' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Binding code'), 'cgb1.new-code.signature')
    await userEvent.click(screen.getByRole('button', { name: 'Bind gateway' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start connection' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps recovery available after reset fails and prevents duplicate reset operations', async () => {
    vi.mocked(gateway.getConfig).mockRejectedValueOnce({ code: 'STORAGE_ERROR' })
    const resetResult = deferred<GatewayConfig>()
    vi.mocked(gateway.recoverConfig).mockReturnValueOnce(resetResult.promise)
    render(<GatewayAccessSettings />)
    const reset = await screen.findByRole('button', { name: 'Back up and reset saved key' })
    await waitFor(() => expect(reset).toBeEnabled())
    await userEvent.click(reset)
    expect(reset).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Retry loading' })).toBeDisabled()
    await act(async () => resetResult.reject(new Error('STORAGE_ERROR')))
    expect(reset).toBeEnabled()
    expect(gateway.recoverConfig).toHaveBeenCalledTimes(1)
  })

  it('shows the binding flow when a saved key is unreadable and permits recovery', async () => {
    config = { ...config, hasKey: false, autoStart: true, credentialStorage: 'unavailable' }
    const user = userEvent.setup()
    render(<GatewayAccessSettings />)
    await screen.findByLabelText('Binding code')
    expect(screen.getByRole('switch')).toBeChecked()
    expect(screen.getByRole('button', { name: 'Start connection' })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('credentials')
    await user.click(screen.getByRole('button', { name: 'Back up and reset saved key' }))
    expect(gateway.recoverConfig).toHaveBeenCalledTimes(1)
    await user.type(screen.getByLabelText('Binding code'), 'cgb1.replacement.signature')
    // The real host returns a usable storage state after explicit recovery.
    config = { ...config, credentialStorage: 'encrypted' }
    await user.click(screen.getByRole('button', { name: 'Bind gateway' }))
    await waitFor(() => expect(screen.getByLabelText('Gateway login URL')).toHaveValue('https://gateway.example/gateway/login'))
    expect(screen.queryByLabelText('Binding code')).not.toBeInTheDocument()
    expect(gateway.bindCode).toHaveBeenCalledWith('cgb1.replacement.signature', true)
  })

  it('retains a successful public snapshot if runtime status fails and keeps actions locked until retry', async () => {
    vi.mocked(gateway.getStatus).mockRejectedValueOnce(new Error('STORAGE_ERROR'))
    render(<GatewayAccessSettings />)
    await screen.findByDisplayValue('https://gateway.example/gateway/login')
    await screen.findByRole('alert')
    expect(screen.getByLabelText('Gateway login URL')).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    await waitFor(() => expect(screen.getByLabelText('Gateway login URL')).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not expose native controls or call host methods in a browser', () => {
    window.desktopHost = { ...browserHost, gateway }
    const { container } = render(<GatewayAccessSettings />)
    expect(container).toBeEmptyDOMElement()
    expect(gateway.getConfig).not.toHaveBeenCalled()
    expect(gateway.onStatus).not.toHaveBeenCalled()
  })

  it('unsubscribes even when subscription resolves after unmount and ignores late callbacks', async () => {
    const subscription = deferred<() => void>()
    vi.mocked(gateway.onStatus).mockImplementation(handler => { listener = handler; return subscription.promise })
    const view = render(<GatewayAccessSettings />)
    await screen.findByDisplayValue('https://gateway.example/gateway/login')
    view.unmount()
    await act(async () => subscription.resolve(unsubscribe))
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    act(() => listener({ generation: 99, state: 'error', code: 'KEY_INVALID' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps a subscription event ahead of a late loading snapshot and unsubscribes normally', async () => {
    const snapshot = deferred<GatewayStatus>()
    vi.mocked(gateway.getStatus).mockReturnValueOnce(snapshot.promise)
    const view = render(<GatewayAccessSettings />)
    act(() => listener({ generation: 1, state: 'online' }))
    await act(async () => snapshot.resolve({ generation: 0, state: 'stopped' }))
    expect(screen.getByRole('status')).toHaveTextContent('Online')
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled()
    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('ignores an initial config request from the cleaned up StrictMode effect', async () => {
    const stale = deferred<GatewayConfig>()
    vi.mocked(gateway.getConfig).mockReturnValueOnce(stale.promise)
    render(<StrictMode><GatewayAccessSettings /></StrictMode>)
    await screen.findByDisplayValue('https://gateway.example/gateway/login')
    await act(async () => stale.resolve({ ...config, gatewayUrl: 'https://stale.example' }))
    expect(screen.getByLabelText('Gateway login URL')).toHaveValue('https://gateway.example/gateway/login')
  })

  it('keeps all gateway translation keys present in all five locales', () => {
    const keys = Object.keys(en).filter(key => key.startsWith('settings.gateway.'))
    for (const locale of [en, zh, zhTW, jp, kr]) {
      expect(Object.keys(locale).filter(key => key.startsWith('settings.gateway.')).sort()).toEqual([...keys].sort())
      for (const key of keys) expect(locale[key as keyof typeof en].length).toBeGreaterThan(0)
    }
  })
})
