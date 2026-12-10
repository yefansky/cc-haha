import { getGlobalConfig } from '../../utils/config.js'
import { getCwd, runWithCwdOverride } from '../../utils/cwd.js'
import { isSettingSourceEnabled } from '../../utils/settings/constants.js'
import { getServerKey } from './auth.js'
import { getServerCacheKey } from './client.js'
import { getMcpConfigsByScope } from './config.js'
import type { ScopedMcpServerConfig } from './types.js'

// Credentials and connections use different identities. This only checks
// known persisted projects and scopes; dynamic/plugin and unregistered
// configurations are not discoverable through this registry.
export function getKnownSharedReferences(name: string, removed: ScopedMcpServerConfig) {
  let credentialsShared = false
  let connectionShared = false
  // Disabled sources are omitted by getMcpConfigsByScope, not proven empty.
  let uncertain = (['localSettings', 'projectSettings', 'userSettings'] as const)
    .some(source => !isSettingSourceEnabled(source))
  const credentialKey = removed.type === 'sse' || removed.type === 'http' ? getServerKey(name, removed) : undefined
  const connectionKey = getServerCacheKey(name, removed)
  const projects = new Set([getCwd(), ...Object.keys(getGlobalConfig().projects ?? {})])
  for (const project of projects) {
    runWithCwdOverride(project, () => {
      for (const scope of ['local', 'project', 'user', 'enterprise'] as const) {
        const result = getMcpConfigsByScope(scope)
        const prefix = `mcpServers.${name}`
        if (result.errors.some(error => !error.path?.startsWith('mcpServers.') || error.path === prefix || error.path.startsWith(`${prefix}.`))) uncertain = true
        const other = result.servers[name]
        if (!other) continue
        if (getServerCacheKey(name, other) === connectionKey) connectionShared = true
        if (credentialKey && (other.type === 'sse' || other.type === 'http') && getServerKey(name, other) === credentialKey) credentialsShared = true
      }
    })
  }
  return { credentialsShared, connectionShared, uncertain }
}
