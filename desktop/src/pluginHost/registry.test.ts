import { describe, expect, it, vi } from 'vitest'
import { UIPluginRegistry, type UIPlugin } from './registry'

const component = () => null
const plugin: UIPlugin = { id: 'one', name: 'One', defaultEnabled: true, contributions: [
  { id: 'toolbar', slot: 'navigator.toolbar', component },
  { id: 'panel', slot: 'navigator.panel', component },
] }

describe('UI plugin registry', () => {
  it('registers both independent UI slots and disposes the plugin', () => {
    const registry = new UIPluginRegistry()
    const notify = vi.fn()
    const unsubscribe = registry.subscribe(notify)
    const dispose = registry.register(plugin)
    expect(registry.list()[0]?.contributions.map((item) => item.slot)).toEqual(['navigator.toolbar', 'navigator.panel'])
    expect(notify).toHaveBeenCalledTimes(1)
    dispose()
    expect(registry.list()).toEqual([])
    expect(notify).toHaveBeenCalledTimes(2)
    unsubscribe()
  })
  it('rejects colliding plugin and contribution identities', () => {
    const registry = new UIPluginRegistry()
    registry.register(plugin)
    expect(() => registry.register(plugin)).toThrow()
    expect(() => registry.register({ ...plugin, id: 'other', contributions: [plugin.contributions[0]!, plugin.contributions[0]!] })).toThrow()
    expect(registry.list()).toHaveLength(1)
  })
})
