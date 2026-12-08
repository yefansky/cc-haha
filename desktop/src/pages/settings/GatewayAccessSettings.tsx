import { useEffect, useId, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { Copy, ExternalLink, Globe, Play, RefreshCw, Square, Unplug } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Input } from '@/components/ui/Input'
import { Switch } from '@/components/ui/Switch'
import { useTranslation } from '@/i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import type { GatewayConfig, GatewayErrorCode, GatewayStatus, GatewayTestResult } from '@/lib/desktopHost/gatewayTypes'

const errorKeys = {
  CONFIG_INVALID: 'settings.gateway.error.CONFIG_INVALID',
  BINDING_CODE_INVALID: 'settings.gateway.error.BINDING_CODE_INVALID',
  RATE_LIMITED: 'settings.gateway.error.RATE_LIMITED',
  KEY_REQUIRED: 'settings.gateway.error.KEY_REQUIRED',
  KEY_INVALID: 'settings.gateway.error.KEY_INVALID',
  KEY_REVOKED: 'settings.gateway.error.KEY_REVOKED',
  KEY_IN_USE: 'settings.gateway.error.KEY_IN_USE',
  PROTOCOL_ERROR: 'settings.gateway.error.PROTOCOL_ERROR',
  LOCAL_SERVER_UNAVAILABLE: 'settings.gateway.error.LOCAL_SERVER_UNAVAILABLE',
  CLIENT_NOT_INSTALLED: 'settings.gateway.error.CLIENT_NOT_INSTALLED',
  CONNECTION_FAILED: 'settings.gateway.error.CONNECTION_FAILED',
  TLS_ERROR: 'settings.gateway.error.TLS_ERROR',
  STORAGE_ERROR: 'settings.gateway.error.STORAGE_ERROR',
  BUSY: 'settings.gateway.error.BUSY',
  PROCESS_EXITED: 'settings.gateway.error.PROCESS_EXITED',
} as const
const stateKeys = {
  stopped: 'settings.gateway.state.stopped',
  testing: 'settings.gateway.state.testing',
  connecting: 'settings.gateway.state.connecting',
  online: 'settings.gateway.state.online',
  backoff: 'settings.gateway.state.backoff',
  error: 'settings.gateway.state.error',
  stopping: 'settings.gateway.state.stopping',
} as const
const resultKeys = {
  localReady: 'settings.gateway.localReady',
  gatewayConnected: 'settings.gateway.gatewayConnected',
  keyAccepted: 'settings.gateway.keyAccepted',
  endToEndVerified: 'settings.gateway.endToEndVerified',
} as const

function safeCode(error: unknown): GatewayErrorCode {
  const code = typeof error === 'object' && error !== null
    ? ('code' in error ? error.code : 'message' in error ? error.message : error) : error
  return typeof code === 'string' && Object.hasOwn(errorKeys, code) ? code as GatewayErrorCode : 'CONNECTION_FAILED'
}

function gatewayLoginUrl(origin: string): string {
  const url = new URL(origin)
  url.pathname = '/gateway/login'
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function GatewayAccessSettings() {
  const t = useTranslation()
  const [host] = useState(getDesktopHost)
  const titleId = useId()
  const errorId = useId()
  const [config, setConfig] = useState<GatewayConfig | null>(null)
  const [bindingCode, setBindingCode] = useState('')
  const [qrDataUrl, setQrDataUrl] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [autoStart, setAutoStart] = useState(false)
  const [status, setStatus] = useState<GatewayStatus>({ generation: -1, state: 'stopped' })
  const [result, setResult] = useState<GatewayTestResult | null>(null)
  const [error, setError] = useState<GatewayErrorCode | null>(null)
  const [busy, setBusy] = useState(true)
  const mounted = useRef(false)
  const actionLock = useRef(false)
  const latestStatus = useRef(status)
  const statusRevision = useRef(0)

  function acceptStatus(next: GatewayStatus) {
    if (!mounted.current || next.generation < latestStatus.current.generation) return
    latestStatus.current = next
    statusRevision.current += 1
    setStatus(next)
  }

  function acceptConfig(next: GatewayConfig) {
    setConfig(next)
    setAutoStart(next.autoStart)
  }

  const loginUrl = config?.gatewayUrl ? gatewayLoginUrl(config.gatewayUrl) : ''

  useEffect(() => {
    let active = true
    if (!config?.hasKey || !loginUrl) { setQrDataUrl(''); return }
    void QRCode.toDataURL(loginUrl, { errorCorrectionLevel: 'M', margin: 1, width: 128 })
      .then(value => { if (active) setQrDataUrl(value) })
      .catch(() => { if (active) setQrDataUrl('') })
    return () => { active = false }
  }, [loginUrl, config?.hasKey])

  async function load(isActive: () => boolean = () => mounted.current) {
    const revision = statusRevision.current
    const [nextConfig, nextStatus] = await Promise.allSettled([host.gateway.getConfig(), host.gateway.getStatus()])
    if (!mounted.current || !isActive()) return
    if (nextConfig.status === 'fulfilled') acceptConfig(nextConfig.value)
    if (nextStatus.status === 'fulfilled' && statusRevision.current === revision) acceptStatus(nextStatus.value)
    if (nextConfig.status === 'rejected') throw nextConfig.reason
    if (nextStatus.status === 'rejected') throw nextStatus.reason
  }

  useEffect(() => {
    if (!host.isDesktop || !host.gateway) return
    let active = true
    let unsubscribe: (() => void) | undefined
    mounted.current = true
    void host.gateway.onStatus(next => {
      if (active) acceptStatus(next)
    }).then(dispose => {
      if (!active) dispose()
      else unsubscribe = dispose
    }).catch(reason => { if (active) setError(safeCode(reason)) })
    void load(() => active).catch(reason => { if (active) setError(safeCode(reason)) }).finally(() => {
      if (active) setBusy(false)
    })
    return () => {
      active = false
      mounted.current = false
      unsubscribe?.()
    }
  }, [host])

  useEffect(() => {
    if (status.state !== 'error' || status.code !== 'KEY_REVOKED') return
    let active = true
    void host.gateway.getConfig().then(next => {
      if (!active || !mounted.current) return
      setConfig(next)
      setAutoStart(next.autoStart)
    }).catch(reason => {
      if (active && mounted.current) setError(safeCode(reason))
    })
    return () => { active = false }
  }, [host, status.state, status.code, status.generation])

  if (!host.isDesktop || !host.gateway) return null

  const running = !['stopped', 'error'].includes(status.state)
  const locked = busy || running || !config || status.generation < 0
  const dirty = !!config && autoStart !== config.autoStart
  const keyUnavailable = config?.credentialStorage === 'unavailable'
  const canConnect = !locked && !dirty && !!config?.hasKey && !!config.gatewayUrl
  const shownError = error ?? (keyUnavailable ? 'STORAGE_ERROR' : undefined) ?? result?.code ?? status.code
  const warningClass = 'text-xs rounded-[var(--radius-md)] bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)] p-3'

  async function openGatewayLogin() {
    if (!loginUrl) return
    try {
      await host.shell.open(loginUrl)
    } catch {
      // The Electron navigation guard routes this fallback to the system browser.
      window.open(loginUrl, '_blank', 'noopener,noreferrer')
    }
    setNotice(t('settings.gateway.opened'))
  }

  async function run(action: () => Promise<void>) {
    if (actionLock.current) return
    actionLock.current = true
    setBusy(true)
    setResult(null)
    try {
      await action()
      if (mounted.current) setError(null)
    } catch (reason) {
      if (mounted.current) setError(safeCode(reason))
    } finally {
      actionLock.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function transition(action: () => Promise<GatewayStatus>) {
    const revision = statusRevision.current
    const next = await action()
    if (next.generation > latestStatus.current.generation || revision === statusRevision.current) acceptStatus(next)
  }

  return (
    <section aria-labelledby={titleId} className="mt-6">
      <Card radius="xl" surface="low" padding="none" className="p-4 space-y-3">
        <h3 id={titleId} className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
          <Globe size={16} aria-hidden="true" />{t('settings.gateway.title')}
        </h3>
        <p className="text-xs text-[var(--color-text-secondary)]">{t('settings.gateway.description')}</p>
        <p role="status" className="text-xs text-[var(--color-text-secondary)]">{t(stateKeys[status.state])}</p>
        {config?.hasKey ? <div className="space-y-2">
          <p className="text-sm font-semibold text-[var(--color-success)]">{t('settings.gateway.bound')}</p>
          <label className="block text-sm font-medium text-[var(--color-text-primary)]" htmlFor={`${titleId}-origin`}>{t('settings.gateway.gatewayUrl')}</label>
          <Input id={`${titleId}-origin`} value={loginUrl} readOnly disabled={locked} size="md" />
          <p className="text-xs text-[var(--color-text-secondary)]">{t('settings.gateway.saveBookmark')}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => void run(async () => {
              await host.clipboard.writeText(loginUrl)
              setNotice(t('settings.gateway.copied'))
            })} icon={<Copy size={14} aria-hidden="true" />}>{t('settings.gateway.copyUrl')}</Button>
            <Button size="sm" variant="secondary" onClick={() => void run(openGatewayLogin)}
              icon={<ExternalLink size={14} aria-hidden="true" />}>{t('settings.gateway.openBrowser')}</Button>
          </div>
          {qrDataUrl && <div className="flex items-center gap-3 rounded-[var(--radius-md)] border border-[var(--color-border)] p-3">
            <img src={qrDataUrl} alt={t('settings.gateway.qrAlt')} width={96} height={96} />
            <p className="text-xs text-[var(--color-text-secondary)]">{t('settings.gateway.qrHint')}</p>
          </div>}
        </div> : <div className="space-y-2">
          <label className="block text-sm font-medium text-[var(--color-text-primary)]" htmlFor={`${titleId}-binding-code`}>{t('settings.gateway.bindingCode')}</label>
          <textarea id={`${titleId}-binding-code`} value={bindingCode} disabled={locked} spellCheck={false}
            autoCapitalize="off" autoComplete="off" rows={3} aria-describedby={shownError ? errorId : undefined}
            placeholder={t('settings.gateway.bindingCodePlaceholder')}
            className="w-full resize-y rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-text-primary)]"
            onChange={event => setBindingCode(event.target.value)} />
          <p className="text-xs text-[var(--color-text-secondary)]">{t('settings.gateway.bindingCodeHint')}</p>
          {config?.credentialStorage === 'unavailable' && <p className={warningClass}>{t('settings.gateway.keyUnavailable')}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={locked || keyUnavailable || !bindingCode.trim()} onClick={() => void run(async () => {
              const next = await host.gateway.bindCode(bindingCode.trim(), autoStart)
              if (mounted.current) { acceptConfig(next); setBindingCode(''); setNotice(null) }
            })}>{t('settings.gateway.bind')}</Button>
          </div>
        </div>}
        <Switch label={t('settings.gateway.autoStart')} checked={autoStart} onChange={setAutoStart} disabled={locked} size="sm" />
        {config?.hasKey && config.gatewayUrl.trim().toLowerCase().startsWith('http:') && <p className={warningClass}>{t('settings.gateway.httpWarning')}</p>}
        {config?.credentialStorage === 'memory' && <p className={warningClass}>{t('settings.gateway.memoryWarning')}</p>}
        {dirty && <p className="text-xs text-[var(--color-text-secondary)]">{t('settings.gateway.saveFirst')}</p>}
        <div className="flex flex-wrap gap-2">
          {config?.hasKey && <Button size="sm" variant="secondary" disabled={locked || !dirty} onClick={() => void run(async () => {
            const next = await host.gateway.saveConfig({ gatewayUrl: config.gatewayUrl, autoStart })
            if (mounted.current) acceptConfig(next)
          })}>{t('settings.gateway.save')}</Button>}
          {(!config || shownError) && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(load)}>
            {t('settings.gateway.retryLoad')}
          </Button>}
          {shownError === 'STORAGE_ERROR' && !config?.hasKey && <Button size="sm" variant="secondary" disabled={busy || running}
            onClick={() => void run(async () => {
              const next = await host.gateway.recoverConfig()
              if (mounted.current) acceptConfig(next)
              const nextStatus = await host.gateway.getStatus()
              latestStatus.current = { generation: -1, state: 'stopped' }
              acceptStatus(nextStatus)
            })}>{t('settings.gateway.recoverConfig')}</Button>}
          {config?.hasKey && <Button size="sm" variant="secondary" disabled={busy || !config || status.generation < 0} icon={<RefreshCw size={14} aria-hidden="true" />}
            onClick={() => void run(async () => {
              const result = await host.gateway.unbind()
              if (mounted.current) {
                acceptConfig(result.config)
                setNotice(t(result.remoteRevoked ? 'settings.gateway.unbound' : 'settings.gateway.unboundOffline'))
              }
              await transition(() => host.gateway.getStatus())
            })}>{t('settings.gateway.rebind')}</Button>}
          <Button size="sm" variant="secondary" disabled={!canConnect} icon={<Unplug size={14} aria-hidden="true" />}
            onClick={() => void run(async () => {
              const next = await host.gateway.testConnection()
              if (mounted.current) setResult(next)
              await transition(() => host.gateway.getStatus())
            })}>{t('settings.gateway.test')}</Button>
          <Button size="sm" disabled={!canConnect} icon={<Play size={14} aria-hidden="true" />}
            onClick={() => void run(() => transition(() => host.gateway.start()))}>{t('settings.gateway.start')}</Button>
          <Button size="sm" variant="secondary" disabled={busy || !running || status.state === 'stopping' || status.state === 'testing'}
            icon={<Square size={14} aria-hidden="true" />} onClick={() => void run(() => transition(() => host.gateway.stop()))}>
            {t('settings.gateway.stop')}
          </Button>
        </div>
        {notice && <p role="status" className="text-xs text-[var(--color-text-secondary)]">{notice}</p>}
        {shownError === 'STORAGE_ERROR' && <p className="text-xs text-[var(--color-text-secondary)]">
          {t('settings.gateway.recoveryHint')}
        </p>}
        {shownError && <p id={errorId} role="alert" className="text-xs text-[var(--color-error)]">{t(errorKeys[safeCode(shownError)])}</p>}
        {result && <dl aria-label={t('settings.gateway.testResults')} className="grid grid-cols-2 gap-2 text-xs text-[var(--color-text-secondary)]">
          {(Object.keys(resultKeys) as Array<keyof typeof resultKeys>).map(key => <div key={key}>
            <dt>{t(resultKeys[key])}</dt><dd>{t(result[key] ? 'settings.gateway.verified' : 'settings.gateway.notVerified')}</dd>
          </div>)}
        </dl>}
      </Card>
    </section>
  )
}
