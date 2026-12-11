import { api, getApiContextRevision } from '@/api/client'
import { Component, useSyncExternalStore, type ErrorInfo, type ReactNode } from 'react'
import { uiPluginRegistry, type NavigatorPluginContext, type NavigatorContribution, type UIPlugin } from './registry'

const preferenceKey = 'cc-haha.ui-plugins.disabled.v1'
let preferences = readPreferences()
let revision = 0
const listeners = new Set<() => void>()
let remoteStarted = false
let initializedServerRevision = -1
let remoteQueue: Promise<void> = Promise.resolve()

function readPreferences(): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(preferenceKey) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([, enabled]) => typeof enabled === 'boolean'))
  } catch { return {} }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const unregister = uiPluginRegistry.subscribe(listener)
  return () => { listeners.delete(listener); unregister() }
}
function snapshot() { return `${uiPluginRegistry.getRevision()}:${revision}` }
function emit() { revision++; for (const listener of listeners) listener() }
if (typeof window !== 'undefined') window.addEventListener('storage', (event) => {
  if (event.key === preferenceKey || event.key === null) { preferences = readPreferences(); emit() }
})
/** Server is authoritative; local storage is startup cache and offline fallback. */
async function ensureRemotePreferences(serverRevision: number, localRevision: number, legacy: Record<string, boolean>): Promise<boolean> {
  if (getApiContextRevision() !== serverRevision) return false
  if (initializedServerRevision === serverRevision) return true
  const result = await api.put<{ uiPlugins: Record<string, boolean> }>('/api/desktop-ui/preferences/ui-plugins', { action: 'initialize', legacy })
  if (getApiContextRevision() !== serverRevision) return false
  initializedServerRevision = serverRevision
  if (revision === localRevision) {
    preferences = Object.fromEntries(Object.entries(result.uiPlugins).filter(([, enabled]) => typeof enabled === 'boolean'))
    try { localStorage.setItem(preferenceKey, JSON.stringify(preferences)) } catch { /* Server data remains authoritative. */ }
    emit()
  }
  return true
}

export function initializeUIPluginPreferences(): void {
  remoteStarted = true
  const serverRevision = getApiContextRevision()
  const localRevision = revision
  const legacy = { ...preferences }
  remoteQueue = remoteQueue.catch(() => {}).then(async () => {
    await ensureRemotePreferences(serverRevision, localRevision, legacy)
  }).catch(() => { /* Keep the local cache if this server is unavailable. */ })
}

export function isUIPluginEnabled(plugin: UIPlugin): boolean {
  const enabled = Object.prototype.hasOwnProperty.call(preferences, plugin.id) ? preferences[plugin.id] : undefined
  return typeof enabled === 'boolean' ? enabled : plugin.defaultEnabled
}
export function setUIPluginEnabled(plugin: UIPlugin, enabled: boolean): void {
  const next = { ...preferences, [plugin.id]: enabled }
  try { localStorage.setItem(preferenceKey, JSON.stringify(next)) } catch { /* Server persistence may still succeed. */ }
  preferences = next
  emit()
  if (remoteStarted) {
    const serverRevision = getApiContextRevision()
    const localRevision = revision
    const legacy = { ...preferences }
    remoteQueue = remoteQueue.catch(() => {}).then(async () => {
      if (await ensureRemotePreferences(serverRevision, localRevision, legacy)) {
        await api.put('/api/desktop-ui/preferences/ui-plugins', { id: plugin.id, enabled })
      }
    }).catch(() => { /* Local preference remains available offline. */ })
  }
}

class ContributionBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* Other plugins and the file tree remain usable. */ }
  render() { return this.state.failed ? null : this.props.children }
}

export function useUIPlugins(): UIPlugin[] {
  useSyncExternalStore(subscribe, snapshot, snapshot)
  return uiPluginRegistry.list()
}

export function NavigatorPluginSlot({ slot, context }: { slot: NavigatorContribution['slot']; context: NavigatorPluginContext }) {
  useSyncExternalStore(subscribe, snapshot, snapshot)
  const entries = uiPluginRegistry.list().filter(isUIPluginEnabled).flatMap((plugin) =>
    plugin.contributions.filter((item) => item.slot === slot && !(context.versionManagement && item.fileTreeOnly)).map((item) => ({ plugin, item })),
  ).sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0))
  return <>{entries.map(({ plugin, item }) => {
    const Contribution = item.component
    return <ContributionBoundary key={`${plugin.id}:${item.id}`}><Contribution {...context} /></ContributionBoundary>
  })}</>
}
