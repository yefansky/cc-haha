import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { ProviderBusinessSections } from '@/components/settings/ProviderBusinessSections'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { useSeasunStore } from './store'
import { parseSeasunStatus } from './types'

const initialProviders = useProviderStore.getState()
const initialSeasun = useSeasunStore.getState()
const initialSettings = useSettingsStore.getState()
const models = ['gpt-5.6-luna', 'grok-4.6', 'claude-sonnet-4-6', 'deepseek-v4-flash']
const provider = { id: 'seasun-test', presetId: 'seasun', name: 'Seasun', baseUrl: 'https://aihub.seasungame.com/airoute', apiKey: '***', apiFormat: 'anthropic', models: { main: models[0], haiku: models[0], sonnet: models[0], opus: models[0] }, modelCatalog: models.map(id => ({ id, capabilities: [] })) }
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve() }

describe('registered Seasun business UI', () => {
  let connected: boolean
  let access: 'ready' | 'unassigned' | 'unknown'
  let activeId: string
  let currentModelId: string
  let requestPaths: string[]
  let savedProvider: typeof provider
  let refreshError: string | undefined
  let autoRefresh: boolean
  let modelTestStatus: number | undefined
  let modelTestGate: Promise<void> | undefined
  const status = () => parseSeasunStatus({ phase: connected ? 'connected' : 'idle', identityConnected: connected, loggedIn: connected, modelAccess: access, providerId: connected ? provider.id : undefined, active: activeId === provider.id })
  beforeEach(() => {
    connected = false; access = 'unknown'; activeId = 'other-test'; currentModelId = models[0]!; requestPaths = []
    savedProvider = structuredClone(provider); refreshError = undefined; autoRefresh = false; modelTestStatus = undefined; modelTestGate = undefined
    useSeasunStore.setState(initialSeasun)
    useProviderStore.setState({ ...initialProviders, providers: [], activeId: null })
    useSettingsStore.setState({ locale: 'zh' })
    window.desktopHost = { ...browserHost, providerBusinesses: { seasun: {
      login: vi.fn(async () => { connected = true; return status() }),
      cancel: vi.fn(async () => status()),
    } } }
    vi.stubGlobal('fetch', vi.fn(async (raw: string, init?: RequestInit) => {
      const url = new URL(raw); requestPaths.push(`${init?.method || 'GET'} ${url.pathname}`)
      if (url.pathname === '/api/provider-integrations/seasun/status') return Response.json(status())
      if (url.pathname === '/api/kscc-oauth') return Response.json({ loggedIn: false, pending: false, active: false })
      if (url.pathname === '/api/providers') return Response.json({ providers: connected ? [savedProvider] : [], activeId, modelRefreshProviderIds: autoRefresh && connected ? [provider.id] : [] })
      if (url.pathname === `/api/providers/${provider.id}/refresh-models`) {
        if (refreshError) return Response.json({ error: refreshError, message: 'Refresh unavailable' }, { status: 401 })
        savedProvider = { ...savedProvider, modelCatalog: [{ id: 'new-seasun-model', capabilities: [] }] }
        return Response.json({ provider: savedProvider })
      }
      if (url.pathname === `/api/providers/${provider.id}/test`) {
        if (modelTestGate) await modelTestGate
        return Response.json({ result: { connectivity: { success: !modelTestStatus, latencyMs: 1, httpStatus: modelTestStatus, modelUsed: JSON.parse(String(init?.body)).modelId } } })
      }
      if (url.pathname === `/api/providers/${provider.id}` && init?.method === 'PUT') {
        savedProvider = { ...savedProvider, ...JSON.parse(String(init.body)) }
        return Response.json({ provider: savedProvider })
      }
      if (url.pathname === `/api/providers/${provider.id}/activate`) { activeId = provider.id; return Response.json({ ok: true }) }
      if (url.pathname === '/api/providers/other-test/activate') { activeId = 'other-test'; return Response.json({ ok: true }) }
      if (url.pathname === '/api/models/current' && init?.method === 'PUT') {
        currentModelId = JSON.parse(String(init.body)).modelId
        return Response.json({ ok: true, model: currentModelId })
      }
      if (url.pathname === '/api/models/current') return Response.json({ model: { id: currentModelId, name: currentModelId } })
      if (url.pathname === '/api/models') return Response.json({ models: [], provider: { id: activeId, name: 'test' } })
      if (url.pathname === '/api/effort') return Response.json({ level: 'medium', available: ['medium'] })
      if (url.pathname === '/api/permissions/mode') return Response.json({ mode: 'default' })
      if (url.pathname === '/api/settings/user') return Response.json({})
      if (url.pathname === '/api/h5-access') return Response.json({ enabled: false })
      if (url.pathname === '/api/traces/settings') return Response.json({ enabled: false, fullBodies: false })
      throw new Error('Unexpected mocked route')
    }))
  })
  afterEach(() => {
    cleanup(); useSeasunStore.setState(initialSeasun); useProviderStore.setState(initialProviders); useSettingsStore.setState(initialSettings)
    window.desktopHost = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks()
  })

  it('saves sign-in without activating, preserves all model families, and activates only explicitly', async () => {
    render(<ProviderBusinessSections />); await act(flush)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '登录 Seasun' })); await flush() })
    expect(screen.getByText('身份已连接')).toBeInTheDocument()
    expect(screen.getByText('模型权限尚未确认。')).toBeInTheDocument()
    expect(useProviderStore.getState().activeId).toBe('other-test')
    expect(requestPaths.some(path => path.endsWith('/activate'))).toBe(false)
    for (const model of models) expect(screen.getByText(model)).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '设为默认' })); await flush() })
    expect(useProviderStore.getState().activeId).toBe(provider.id)
    expect(screen.getByText('当前正在使用')).toBeInTheDocument()
    await act(async () => { await useProviderStore.getState().activateProvider('other-test'); await flush() })
    expect(screen.queryByText('当前正在使用')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设为默认' })).toBeEnabled()
    expect(requestPaths.some(path => path.includes('/seasun/start') || path.includes('/seasun/complete'))).toBe(false)
  })

  it('asks for a model, tests the explicit selection and saves without activating', async () => {
    connected = true
    savedProvider = { ...savedProvider, models: { main: '', haiku: '', sonnet: '', opus: '' } }
    render(<ProviderBusinessSections />); await act(flush)
    expect(screen.getByText(/尚未选择默认模型/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '测试所选模型' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '设为默认' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('选择默认模型'), { target: { value: models[1] } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '测试所选模型' })); await flush() })
    expect(screen.getByText(`模型 ${models[1]} 连通成功。`)).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存为默认模型' })); await flush() })
    expect(savedProvider.models.main).toBe(models[1])
    expect(useProviderStore.getState().activeId).toBe('other-test')
    expect(requestPaths.some(path => path.endsWith('/activate'))).toBe(false)
  })

  it('persists the selected default as the current model when Token Hub is active', async () => {
    connected = true
    activeId = provider.id
    render(<ProviderBusinessSections />); await act(flush)
    fireEvent.change(screen.getByLabelText('选择默认模型'), { target: { value: models[1] } })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存为默认模型' })); await flush() })

    expect(savedProvider.models.main).toBe(models[1])
    expect(currentModelId).toBe(models[1])
    expect(useSettingsStore.getState().currentModel?.id).toBe(models[1])
    expect(requestPaths).toContain('PUT /api/models/current')
  })

  it('tests the selected model before saving and never saves a failing model', async () => {
    connected = true; modelTestStatus = 503
    render(<ProviderBusinessSections />); await act(flush)
    fireEvent.change(screen.getByLabelText('选择默认模型'), { target: { value: models[1] } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存为默认模型' })); await flush() })
    expect(screen.getByText(/HTTP 503/)).toHaveTextContent(`模型 ${models[1]}`)
    expect(screen.getByLabelText('选择默认模型')).toHaveValue(models[1])
    expect(savedProvider.models.main).toBe(models[0])
    expect(requestPaths.some(path => path === `PUT /api/providers/${provider.id}`)).toBe(false)
    modelTestStatus = undefined
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存为默认模型' })); await flush() })
    expect(savedProvider.models.main).toBe(models[1])
    expect(requestPaths.filter(path => path.endsWith('/test'))).toHaveLength(2)
  })

  it('locks the selection while save is testing it and saves that tested choice', async () => {
    connected = true
    let finish!: () => void
    modelTestGate = new Promise<void>(resolve => { finish = resolve })
    render(<ProviderBusinessSections />); await act(flush)
    fireEvent.change(screen.getByLabelText('选择默认模型'), { target: { value: models[1] } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存为默认模型' })); await flush() })
    expect(screen.getByLabelText('选择默认模型')).toBeDisabled()
    expect(screen.getByRole('button', { name: '测试所选模型' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存为默认模型' })).toBeDisabled()
    expect(savedProvider.models.main).toBe(models[0])
    await act(async () => { finish(); await flush() })
    expect(savedProvider.models.main).toBe(models[1])
  })

  it('locks the candidate while a test is pending to prevent attributing a result to another model', async () => {
    connected = true
    let finish!: () => void
    modelTestGate = new Promise<void>(resolve => { finish = resolve })
    render(<ProviderBusinessSections />); await act(flush)
    fireEvent.change(screen.getByLabelText('选择默认模型'), { target: { value: models[1] } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '测试所选模型' })); await flush() })
    expect(screen.getByLabelText('选择默认模型')).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存为默认模型' })).toBeDisabled()
    await act(async () => { finish(); await flush() })
    expect(screen.getByText(`模型 ${models[1]} 连通成功。`)).toBeInTheDocument()
    expect(screen.getByLabelText('选择默认模型')).toBeEnabled()
  })

  it('shows model and upstream status without claiming a failure is a successful connection', async () => {
    connected = true; modelTestStatus = 403
    render(<ProviderBusinessSections />); await act(flush)
    fireEvent.change(screen.getByLabelText('选择默认模型'), { target: { value: models[1] } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '测试所选模型' })); await flush() })
    expect(screen.getByText(/HTTP 403/)).toHaveTextContent(`模型 ${models[1]}`)
    expect(screen.queryByText(/连通成功/)).not.toBeInTheDocument()
    expect(savedProvider.models.main).toBe(models[0])
  })

  it('keeps an identity connection when permissions are unassigned and does not claim model readiness', async () => {
    access = 'unassigned'; render(<ProviderBusinessSections />); await act(flush)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '登录 Seasun' })); await flush() })
    expect(screen.getByText('身份已连接')).toBeInTheDocument()
    expect(screen.getByText('模型权限尚未分配，已保留账号连接。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设为默认' })).toBeDisabled()
    expect(useProviderStore.getState().providers).toHaveLength(1)
  })

  it('automatically refreshes Seasun once and displays added and removed models without activation', async () => {
    connected = true; autoRefresh = true
    render(<ProviderBusinessSections />); await act(flush)
    expect(screen.getByText('new-seasun-model')).toBeInTheDocument()
    expect(screen.queryByText(models[0]!)).not.toBeInTheDocument()
    expect(screen.getByText(/模型已更新/)).toBeInTheDocument()
    await act(async () => { await useSeasunStore.getState().refresh(); await flush() })
    expect(requestPaths.filter(path => path.endsWith('/refresh-models'))).toHaveLength(1)
    expect(requestPaths.some(path => path.endsWith('/activate'))).toBe(false)
    expect(useProviderStore.getState().activeId).toBe('other-test')
  })

  it('explains old-login migration, retains cached models and retries through the manual model refresh button', async () => {
    connected = true; autoRefresh = true; refreshError = 'PROVIDER_RECONNECT_REQUIRED'
    render(<ProviderBusinessSections />); await act(flush)
    expect(screen.getByText(/请重新连接 Seasun 以启用模型同步/)).toBeInTheDocument()
    for (const model of models) expect(screen.getByText(model)).toBeInTheDocument()
    refreshError = undefined
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新模型' })); await flush() })
    expect(screen.getByText('new-seasun-model')).toBeInTheDocument()
    expect(screen.queryByText(/请重新连接 Seasun 以启用模型同步/)).not.toBeInTheDocument()
    expect(requestPaths.filter(path => path.endsWith('/refresh-models'))).toHaveLength(2)
    expect(useProviderStore.getState().activeId).toBe('other-test')
  })

  it('clears the reconnect hint after the user completes a new login', async () => {
    connected = true; autoRefresh = true; refreshError = 'PROVIDER_RECONNECT_REQUIRED'
    render(<ProviderBusinessSections />); await act(flush)
    expect(screen.getByText(/请重新连接 Seasun 以启用模型同步/)).toBeInTheDocument()
    window.desktopHost!.providerBusinesses!.seasun.login = vi.fn(async () => { refreshError = undefined; return status() })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新连接' })); await flush() })
    expect(screen.queryByText(/请重新连接 Seasun 以启用模型同步/)).not.toBeInTheDocument()
    expect(screen.getByText(/模型已更新/)).toBeInTheDocument()
    expect(screen.getByText('new-seasun-model')).toBeInTheDocument()
    expect(useProviderStore.getState().activeId).toBe('other-test')
  })

  it('explains the desktop login requirement in H5 while retaining existing provider use', async () => {
    connected = true; window.desktopHost = browserHost
    render(<ProviderBusinessSections />); await act(flush)
    expect(screen.getByText(/请在 cc-haha 桌面端完成登录/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新连接' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设为默认' })).toBeEnabled()
  })

  it('keeps unconfirmed cancellation distinct from verified server state without rendering secrets', async () => {
    let finishLogin!: (value: ReturnType<typeof status>) => void
    window.desktopHost!.providerBusinesses!.seasun.login = vi.fn(() => new Promise<ReturnType<typeof status>>(resolve => { finishLogin = resolve }))
    window.desktopHost!.providerBusinesses!.seasun.cancel = vi.fn(async () => parseSeasunStatus({ phase: 'error', errorCode: 'cancel_unconfirmed', token: 'must-not-render' }))
    render(<ProviderBusinessSections />); await act(flush)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '登录 Seasun' })); await flush() })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消登录' })); await flush() })
    expect(screen.getByRole('alert')).toHaveTextContent('服务端取消尚未确认')
    await act(async () => { finishLogin(status()); await flush() })
    expect(screen.getByRole('alert')).toHaveTextContent('服务端取消尚未确认')
    expect(screen.queryByText('must-not-render')).not.toBeInTheDocument()
  })
})
