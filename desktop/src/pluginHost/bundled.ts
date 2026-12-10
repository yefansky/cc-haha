import { uiPluginRegistry } from './registry'
import { projectBrainPlugin } from '../plugins/project-brain/desktop'

export function registerBundledUIPlugins() {
  if (!uiPluginRegistry.list().some((plugin) => plugin.id === projectBrainPlugin.id)) uiPluginRegistry.register(projectBrainPlugin)
}
