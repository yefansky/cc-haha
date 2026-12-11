import { loadSessionTurnCheckpoints } from '@/lib/sessionTurnCheckpoints'
import { useEffect, useRef, useState } from 'react'
import { Bot, CalendarDays, ChevronDown, ChevronUp, FolderCheck, History, Home, Mail, MessageCircle, Target } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { api } from '@/api/client'
import { sessionsApi } from '@/api/sessions'
import { useTranslation } from '@/i18n'
import { useChatStore } from '@/stores/chatStore'
import type { NavigatorPluginContext, UIPlugin } from '@/pluginHost/registry'

type Hit = { target_path: string }
type Result = { target_path?: string | null; hit_list?: Hit[]; message?: string }
const accountKey = 'cc-haha.project-brain.account'
const buttons = [
  ['personal', 'uiPlugin.brain.personal', Home], ['tasks', 'uiPlugin.brain.tasks', FolderCheck],
  ['latest_task', 'uiPlugin.brain.latestTask', History], ['current_task', 'uiPlugin.brain.currentTask', Target],
  ['meetings', 'uiPlugin.brain.meetings', MessageCircle], ['latest_meeting', 'uiPlugin.brain.latestMeeting', CalendarDays],
  ['inbox', 'uiPlugin.brain.inbox', Mail], ['agents', 'uiPlugin.brain.agents', Bot],
] as const
const kinds = [['task', 'uiPlugin.brain.task'], ['project', 'uiPlugin.brain.project'], ['meeting', 'uiPlugin.brain.meeting'], ['letter', 'uiPlugin.brain.letter']] as const

function endpoint(sessionId: string) { return `/api/sessions/${encodeURIComponent(sessionId)}/ui-project-brain` }
function currentAccount() { try { return localStorage.getItem(accountKey) ?? '' } catch { return '' } }
function userText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(userText).join('\n')
  if (content && typeof content === 'object' && 'text' in content) return userText((content as { text: unknown }).text)
  return ''
}

function Toolbar({ sessionId, revealPath, cancelReveal }: NavigatorPluginContext) {
  const t = useTranslation()
  const messages = useChatStore((state) => state.sessions[sessionId]?.messages)
  const generation = useRef(0)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<string | null>(null)
  useEffect(() => { setPending(null); setError(''); return () => { generation.current++ } }, [sessionId])
  async function jump(kind: typeof buttons[number][0]) {
    if (pending === kind) return
    const request = ++generation.current
    cancelReveal?.()
    setError('')
    setPending(kind)
    try {
      let userMessages = (messages ?? []).filter((message) => message.type === 'user_text').map((message) => message.content)
      let changedPaths: string[] = []
      if (kind === 'current_task') {
        const [history, checkpoints] = await Promise.all([
          sessionsApi.getMessages(sessionId).catch(() => ({ messages: [] })),
          loadSessionTurnCheckpoints(sessionId).catch(() => []),
        ])
        userMessages = [...history.messages.filter((item) => item.type === 'user').map((item) => userText(item.content)), ...userMessages]
        changedPaths = checkpoints.flatMap((item) => [...item.code.filesChanged, ...(item.reportedFiles ?? [])])
      }
      const result = await api.post<Result>(endpoint(sessionId), { action: 'jump', kind, author: currentAccount(), messages: userMessages, changedPaths })
      if (request !== generation.current) return
      if (!result.target_path) throw new Error(result.message || t('uiPlugin.brain.empty'))
      await revealPath(result.target_path)
    } catch (cause) {
      if (request === generation.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === generation.current) setPending(null)
    }
  }
  return <div className="flex min-w-0 flex-wrap items-center" aria-label={t('uiPlugin.brain.name')}>
    {buttons.map(([kind, label, Icon]) => <IconButton key={kind} icon={<Icon size={15} />} label={t(label)} size="sm" tone="muted" loading={pending === kind} onClick={() => void jump(kind)} />)}
    {error && <span role="alert" className="w-full text-xs text-[var(--color-error)]">{error}</span>}
  </div>
}

function SearchPanel({ sessionId, projectPath, searchQuery = '', revealPath }: NavigatorPluginContext) {
  const t = useTranslation()
  const [types, setTypes] = useState<string[]>(['task'])
  const [scope, setScope] = useState('mine')
  const [match, setMatch] = useState('title')
  const [account, setAccount] = useState(currentAccount)
  const [hits, setHits] = useState<Hit[]>([])
  const [selected, setSelected] = useState(-1)
  const [error, setError] = useState('')
  const generation = useRef(0)
  useEffect(() => {
    const request = ++generation.current
    setHits([]); setSelected(-1); setError('')
    if (!searchQuery.trim()) return () => { generation.current++ }
    const timer = window.setTimeout(() => {
      void api.post<Result>(endpoint(sessionId), { action: 'search', query: searchQuery, types, scope, match, author: account })
        .then((result) => {
          if (request !== generation.current) return
          const next = result.hit_list ?? []
          setHits(next); setSelected(-1); setError(result.message ?? '')
        }).catch((cause: unknown) => { if (request === generation.current) setError(String(cause)) })
    }, 250)
    return () => { window.clearTimeout(timer); generation.current++ }
  }, [searchQuery, types, scope, match, account, sessionId, projectPath])
  function navigate(delta: number) {
    if (!hits.length) return
    const next = selected < 0 ? (delta > 0 ? 0 : hits.length - 1) : (selected + delta + hits.length) % hits.length
    setSelected(next)
    void revealPath(hits[next]!.target_path, { preserveFocus: true, collapseOthers: true }).catch((cause: unknown) => setError(String(cause)))
  }
  return <section className="border-b border-[var(--color-border)] p-2 text-xs text-[var(--color-text-primary)]" aria-label={t('uiPlugin.brain.search')}>
    <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
      {kinds.map(([kind, label]) => <label key={kind} className="shrink-0"><input type="checkbox" checked={types.includes(kind)} onChange={() => setTypes((current) => current.includes(kind) ? current.filter((item) => item !== kind) : [...current, kind])} />{t(label)}</label>)}
      <select aria-label={t('uiPlugin.brain.mine')} value={scope} onChange={(event) => setScope(event.target.value)}><option value="mine">{t('uiPlugin.brain.mine')}</option><option value="everyone">{t('uiPlugin.brain.everyone')}</option></select>
      <select aria-label={t('uiPlugin.brain.title')} value={match} onChange={(event) => setMatch(event.target.value)}><option value="title">{t('uiPlugin.brain.title')}</option><option value="body">{t('uiPlugin.brain.body')}</option></select>
      <input aria-label={t('uiPlugin.brain.account')} placeholder={t('uiPlugin.brain.account')} value={account} onChange={(event) => { setAccount(event.target.value); localStorage.setItem(accountKey, event.target.value) }} className="w-24 shrink-0 bg-[var(--color-surface)]" />
      {searchQuery.trim() && <span>{hits.length ? selected + 1 : 0}/{hits.length}</span>}
      <IconButton icon={<ChevronUp size={14} />} label={t('uiPlugin.brain.previous')} size="xs" onClick={() => navigate(-1)} />
      <IconButton icon={<ChevronDown size={14} />} label={t('uiPlugin.brain.next')} size="xs" onClick={() => navigate(1)} />
    </div>
    {error && <p role="alert" className="text-[var(--color-error)]">{error}</p>}
  </section>
}

export const projectBrainPlugin: UIPlugin = {
  id: 'project-brain', name: '项目大脑', defaultEnabled: true,
  contributions: [
    { id: 'navigation', slot: 'navigator.toolbar', component: Toolbar, fileTreeOnly: true },
    { id: 'search', slot: 'navigator.panel', component: SearchPanel, fileTreeOnly: true },
  ],
}
