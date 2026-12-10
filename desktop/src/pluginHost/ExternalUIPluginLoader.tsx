import { loadSessionTurnCheckpoints } from '@/lib/sessionTurnCheckpoints'
import { initializeUIPluginPreferences } from './NavigatorPluginSlot'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { api, getApiContextRevision, subscribeApiContext } from '@/api/client'
import { sessionsApi } from '@/api/sessions'
import { uiPluginRegistry, type NavigatorPluginContext, type NavigatorContribution, type UIPlugin } from './registry'

type ExternalContribution = { id: string; slot: NavigatorContribution['slot']; html: string; height: number }
type ExternalPlugin = { id: string; name: string; contributions: ExternalContribution[] }

function ExternalFrame({ contribution, name, context }: { contribution: ExternalContribution; name: string; context: NavigatorPluginContext }) {
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    const handle = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || !event.data || event.data.type !== 'cc-haha.request') return
      const { id, method, path } = event.data as { id: unknown; method: unknown; path: unknown }
      if (typeof id !== 'string' || id.length > 128) return
      const respond = (result: unknown, error?: string) => frame.current?.contentWindow?.postMessage({ type: 'cc-haha.response', id, result, error }, '*')
      if (method === 'context') respond({ sessionId: context.sessionId, projectPath: context.projectPath })
      else if (method === 'reveal' && typeof path === 'string' && path.length <= 4096) void context.revealPath(path).then(() => respond(true)).catch((error: unknown) => respond(null, String(error)))
      else if (method === 'session.messages') void sessionsApi.getMessages(context.sessionId).then((value) => respond(value.messages)).catch((error: unknown) => respond(null, String(error)))
      else if (method === 'session.changedFiles') void loadSessionTurnCheckpoints(context.sessionId).then((value) => respond(value.flatMap((item) => [...item.code.filesChanged, ...(item.reportedFiles ?? [])]))).catch((error: unknown) => respond(null, String(error)))
      else respond(null, 'Unknown method')
    }
    window.addEventListener('message', handle)
    return () => window.removeEventListener('message', handle)
  }, [context])
  return <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={contribution.html} style={{ height: contribution.height }} className="w-full border-0" />
}

function makePlugin(plugin: ExternalPlugin): UIPlugin {
  return {
    id: plugin.id, name: plugin.name, defaultEnabled: false,
    contributions: plugin.contributions.map((contribution) => ({
      id: contribution.id, slot: contribution.slot,
      component: (context: NavigatorPluginContext) => <ExternalFrame contribution={contribution} name={plugin.name} context={context} />,
    })),
  }
}

/** Re-discover when the active server changes; old server contributions are removed. */
export function ExternalUIPluginLoader() {
  const revision = useSyncExternalStore(subscribeApiContext, getApiContextRevision, getApiContextRevision)
  useEffect(() => {
    let cancelled = false
    initializeUIPluginPreferences()
    let disposers: Array<() => void> = []
    void api.get<{ plugins: ExternalPlugin[] }>('/api/ui-plugins').then(({ plugins }) => {
      if (cancelled) return
      for (const plugin of plugins) {
        try { disposers.push(uiPluginRegistry.register(makePlugin(plugin))) } catch { /* A conflicting package cannot replace an existing plugin. */ }
      }
    }).catch(() => {})
    return () => { cancelled = true; for (const dispose of disposers) dispose(); disposers = [] }
  }, [revision])
  return null
}
