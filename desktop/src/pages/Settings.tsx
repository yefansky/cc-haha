import { isUIPluginEnabled, setUIPluginEnabled, useUIPlugins } from '@/pluginHost/NavigatorPluginSlot'
import { Switch } from '@/components/ui/Switch'
import { useEffect, useRef } from 'react'
import { useMobileBack } from '../hooks/useMobileBack'
import { useMobileViewport } from '../hooks/useMobileViewport'
import { useTranslation } from '../i18n'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import { AdapterSettings } from './AdapterSettings'
import { useSkillStore } from '../stores/skillStore'
import { SkillList } from '../components/skills/SkillList'
import { SkillDetail } from '../components/skills/SkillDetail'
import { usePluginStore } from '../stores/pluginStore'
import { PluginList } from '../components/plugins/PluginList'
import { PluginDetail } from '../components/plugins/PluginDetail'
import { ComputerUseSettings } from './ComputerUseSettings'
import { McpSettings } from './McpSettings'
import { TerminalSettings } from './TerminalSettings'
import { DiagnosticsSettings } from './DiagnosticsSettings'
import { TraceList } from './TraceList'
import { ActivitySettings } from './ActivitySettings'
import { MemorySettings } from './MemorySettings'
import { PetSettings } from '../features/pets/PetSettings'
import { useUIStore } from '../stores/uiStore'
import { SETTINGS_TAB_ID, useTabStore } from '../stores/tabStore'
import { AgentManager } from '../components/settings/AgentManager'
import { H5AccessSettings } from './settings/H5AccessSettings'
import { GeneralSettings } from './settings/GeneralSettings'
import { AboutSettings } from './settings/AboutSettings'
import { ProviderSettings } from './settings/ProviderSettings'
import { LayoutSettings } from './settings/LayoutSettings'

export function Settings() {
  const activeTab = useUIStore((s) => s.activeSettingsTab)
  const setActiveTab = useUIStore((s) => s.setActiveSettingsTab)
  const pendingSettingsTab = useUIStore((s) => s.pendingSettingsTab)
  const isMobile = useMobileViewport()
  const t = useTranslation()
  useMobileBack(isMobile, () => useTabStore.getState().closeTab(SETTINGS_TAB_ID), () => document.querySelector<HTMLElement>('[data-testid="settings-mobile-back"]'), 10)

  useEffect(() => {
    if (!pendingSettingsTab) return
    setActiveTab(pendingSettingsTab)
    useUIStore.getState().setPendingSettingsTab(null)
  }, [pendingSettingsTab, setActiveTab])

  const navButtons = (
    <>
      <TabButton icon="dns" label={t('settings.tab.providers')} active={activeTab === 'providers'} onClick={() => setActiveTab('providers')} compact={isMobile} />
      <TabButton icon="tune" label={t('settings.tab.general')} active={activeTab === 'general'} onClick={() => setActiveTab('general')} compact={isMobile} />
      <TabButton icon="view_quilt" label={t('settings.tab.layout')} active={activeTab === 'layout'} onClick={() => setActiveTab('layout')} compact={isMobile} />
      <TabButton icon="qr_code_2" label={t('settings.tab.h5Access')} active={activeTab === 'h5Access'} onClick={() => setActiveTab('h5Access')} compact={isMobile} />
      <TabButton icon="chat" label={t('settings.tab.adapters')} active={activeTab === 'adapters'} onClick={() => setActiveTab('adapters')} compact={isMobile} />
      <TabButton icon="terminal" label={t('settings.tab.terminal')} active={activeTab === 'terminal'} onClick={() => setActiveTab('terminal')} compact={isMobile} />
      <TabButton icon="dns" label={t('settings.tab.mcp')} active={activeTab === 'mcp'} onClick={() => setActiveTab('mcp')} compact={isMobile} />
      <TabButton icon="smart_toy" label={t('settings.tab.agents')} active={activeTab === 'agents'} onClick={() => setActiveTab('agents')} compact={isMobile} />
      <TabButton icon="auto_awesome" label={t('settings.tab.skills')} active={activeTab === 'skills'} onClick={() => setActiveTab('skills')} compact={isMobile} />
      <TabButton icon="history_edu" label={t('settings.tab.memory')} active={activeTab === 'memory'} onClick={() => setActiveTab('memory')} compact={isMobile} />
      <TabButton icon="extension" label={t('settings.tab.plugins')} active={activeTab === 'plugins'} onClick={() => setActiveTab('plugins')} compact={isMobile} />
      <TabButton icon="pets" label={t('settings.tab.pets')} active={activeTab === 'pets'} onClick={() => setActiveTab('pets')} compact={isMobile} />
      <TabButton icon="mouse" label={t('settings.tab.computerUse')} active={activeTab === 'computerUse'} onClick={() => setActiveTab('computerUse')} compact={isMobile} />
      <TabButton icon="monitoring" label={t('settings.tab.activity')} active={activeTab === 'activity'} onClick={() => setActiveTab('activity')} compact={isMobile} />
      <TabButton icon="account_tree" label={t('settings.tab.trace')} active={activeTab === 'trace'} onClick={() => setActiveTab('trace')} compact={isMobile} />
      <TabButton icon="monitor_heart" label={t('settings.tab.diagnostics')} active={activeTab === 'diagnostics'} onClick={() => setActiveTab('diagnostics')} compact={isMobile} />
      <TabButton icon="info" label={t('settings.tab.about')} active={activeTab === 'about'} onClick={() => setActiveTab('about')} compact={isMobile} />
    </>
  )

  const leaveSettings = () => {
    useTabStore.getState().closeTab(SETTINGS_TAB_ID)
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[var(--color-surface)]">
      {isMobile ? (
        <div
          data-testid="settings-mobile-back"
          className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2"
        >
          <button
            type="button"
            onClick={leaveSettings}
            className="inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[13.5px] font-medium text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            aria-label={t('settings.backToPrevious')}
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">arrow_back</span>
            <span>{t('settings.backToPrevious')}</span>
          </button>
        </div>
      ) : null}
      <div className={`flex-1 flex overflow-hidden ${isMobile ? 'flex-col' : ''}`}>
        {/* Tab navigation */}
        {/* Desktop keeps the Settings tab's 195px rail. H5/mobile stacks a
            horizontal chip strip so provider / general / theme remain reachable
            without a permanent left column eating the narrow viewport. */}
        <div
          data-testid="settings-navigation"
          className={isMobile
            ? 'flex shrink-0 flex-nowrap gap-1 overflow-x-auto border-b border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2'
            : 'w-[195px] flex-shrink-0 flex flex-col overflow-y-auto border-r border-[var(--color-border)] bg-[var(--color-surface)] py-4 pl-3 pr-1'}
        >
          {isMobile ? navButtons : (
            <>
              <div className="flex-1 flex flex-col gap-0.5">
                {navButtons}
              </div>
            </>
          )}
        </div>

        {/* Tab content; trace embeds a full-bleed page that manages its own scroll */}
        <div className={activeTab === 'trace' ? 'flex-1 flex min-h-0 flex-col overflow-hidden' : `flex-1 overflow-y-auto ${isMobile ? 'px-4 py-5' : 'px-9 py-8'}`}>
          {activeTab === 'providers' && <ProviderSettings />}
          {activeTab === 'activity' && <ActivitySettings />}
          {activeTab === 'general' && <GeneralSettings />}
          {activeTab === 'layout' && <LayoutSettings />}
          {activeTab === 'h5Access' && <H5AccessSettings />}
          {activeTab === 'adapters' && <AdapterSettings />}
          {activeTab === 'terminal' && <TerminalSettings showPreferences />}
          {activeTab === 'mcp' && <McpSettings />}
          {activeTab === 'agents' && <AgentManager />}
          {activeTab === 'skills' && <SkillSettings />}
          {activeTab === 'memory' && <MemorySettings />}
          {activeTab === 'plugins' && <PluginSettings />}
          {activeTab === 'pets' && <PetSettings />}
          {activeTab === 'computerUse' && <ComputerUseSettings />}
          {activeTab === 'trace' && <TraceList />}
          {activeTab === 'diagnostics' && <DiagnosticsSettings />}
          {activeTab === 'about' && <AboutSettings />}
        </div>
      </div>
    </div>
  )
}

function TabButton({ icon, label, active, onClick, compact = false }: { icon: string; label: string; active: boolean; onClick: () => void; compact?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null)

  // The rail is taller than its viewport, and Settings remounts whenever the
  // tab is re-entered — from a trace tab's "back to list", say — with the
  // scroll position reset to the top. Without this the selected section can be
  // highlighted somewhere off-screen. `nearest` is a no-op when already visible.
  // On H5 the strip scrolls horizontally; nearest still keeps the active chip in view.
  useEffect(() => {
    if (!active) return
    ref.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [active])

  return (
    <button
      ref={ref}
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      // `ring-offset` has to name the rail's own fill — it is painted, not
      // transparent, so it tracks whatever the rail is.
      className={`${compact ? 'shrink-0' : 'w-full'} flex items-center gap-2.5 rounded-[var(--radius-md)] ${compact ? 'px-3 py-2' : 'py-2 pl-3 pr-2'} text-[13.5px] text-left transition-[background-color,color] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface)] ${
        active
          ? 'bg-[var(--color-surface-hover)] text-[var(--color-text-primary)] font-medium'
          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]'
      }`}
    >
      <span
        className={`material-symbols-outlined text-[18px] ${active ? 'text-[var(--color-brand)]' : 'text-[var(--color-text-tertiary)]'}`}
        aria-hidden="true"
      >
        {icon}
      </span>
      <span className={compact ? "whitespace-nowrap" : "min-w-0 truncate"}>{label}</span>
    </button>
  )
}

// ─── Skill Settings ──────────────────────────────────────

function SkillSettings() {
  const selectedSkill = useSkillStore((s) => s.selectedSkill)
  const t = useTranslation()

  if (selectedSkill) {
    return (
      <div className="w-full min-w-0">
        <SkillDetail />
      </div>
    )
  }

  return (
    <div className="w-full min-w-0">
      <SettingsPageHeader
        title={t('settings.skills.title')}
        description={t('settings.skills.description')}
      />
      <SkillList />
    </div>
  )
}

function PluginSettings() {
  const uiPlugins = useUIPlugins()
  const selectedPlugin = usePluginStore((s) => s.selectedPlugin)
  const t = useTranslation()

  if (selectedPlugin) {
    return (
      <div className="w-full min-w-0">
        <PluginDetail />
      </div>
    )
  }

  return (
    <div className="w-full min-w-0">
      <SettingsPageHeader
        title={t('settings.plugins.title')}
        description={t('settings.plugins.description')}
      />
      {uiPlugins.length > 0 && <section className="mb-6">
        <h2 className="mb-3 text-sm font-semibold">{t('uiPlugin.brain.uiPlugins')}</h2>
        {uiPlugins.map((plugin) => <Switch key={plugin.id} label={plugin.id === 'project-brain' ? t('uiPlugin.brain.name') : plugin.name} checked={isUIPluginEnabled(plugin)} onChange={(enabled) => setUIPluginEnabled(plugin, enabled)} />)}
      </section>}
      <PluginList />
    </div>
  )
}
