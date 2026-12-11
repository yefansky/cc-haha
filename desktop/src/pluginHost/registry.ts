import type { ComponentType } from 'react'

/** Stable context made available to contributions in the file navigator. */
export type NavigatorPluginContext = {
  sessionId: string
  projectPath: string
  searchQuery?: string
  versionManagement?: boolean
  revealPath: (path: string, options?: { preserveFocus?: boolean; collapseOthers?: boolean }) => Promise<void>
  cancelReveal?: () => void
}

export type NavigatorContribution = {
  id: string
  slot: 'navigator.toolbar' | 'navigator.panel'
  component: ComponentType<NavigatorPluginContext>
  order?: number
  fileTreeOnly?: boolean
}

export type UIPlugin = {
  id: string
  name: string
  defaultEnabled: boolean
  contributions: NavigatorContribution[]
}

/** The host owns registration; disposal removes every contribution from a plugin. */
export class UIPluginRegistry {
  private plugins = new Map<string, UIPlugin>()
  private listeners = new Set<() => void>()
  private revision = 0

  register(plugin: UIPlugin): () => void {
    if (!plugin.id || this.plugins.has(plugin.id)) throw new Error(`Duplicate plugin: ${plugin.id}`)
    const ids = new Set<string>()
    for (const contribution of plugin.contributions) {
      if (!contribution.id || ids.has(contribution.id)) throw new Error(`Duplicate contribution: ${contribution.id}`)
      ids.add(contribution.id)
    }
    this.plugins.set(plugin.id, plugin)
    this.emit()
    return () => {
      if (this.plugins.get(plugin.id) === plugin) {
        this.plugins.delete(plugin.id)
        this.emit()
      }
    }
  }

  list(): UIPlugin[] { return [...this.plugins.values()] }
  getRevision = (): number => this.revision
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private emit() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
}

export const uiPluginRegistry = new UIPluginRegistry()
