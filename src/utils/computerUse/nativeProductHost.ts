import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolUseContext } from '../../Tool.js'
import type { AppGrant, CuPermissionResponse } from '../../vendor/computer-use-mcp/types.js'
import { getCwd } from '../cwd.js'
import { getSessionId } from '../../bootstrap/state.js'
import { isInBundledMode } from '../bundledMode.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { createDesktopRuntime } from './desktopRuntime.js'
import { resolveNativeArtifact } from './nativeArtifact.js'
import { isNativeDesktopSupported } from './nativePlatform.js'
import { getChicagoEnabled } from './gates.js'
import { getComputerUseLockOwnerId, tryAcquireComputerUseLock } from './computerUseLock.js'
import { buildPreAuthorizedAppGrants, getComputerUseConfigPath, loadStoredComputerUseConfig, parseStoredComputerUseConfig } from './preauthorizedConfig.js'

type Consent = { hostGeneration: string; sessionId: string; apps: AppGrant[]; flags: CuPermissionResponse['flags'] }
const consents = new WeakMap<ToolUseContext['getAppState'], Consent>()
const turnOwners = new WeakMap<AbortSignal, string>()
export function recordComputerUseTurnOwner(signal: AbortSignal, sessionId: string): void {
  const existing = turnOwners.get(signal)
  if (existing && existing !== sessionId) throw new Error('Computer Use turn cannot move between sessions')
  turnOwners.set(signal, sessionId)
}

/** Records only an actual approval response, never a model-supplied argument. */
export function recordProductDesktopConsent(context: ToolUseContext, response: CuPermissionResponse, expectedGeneration: string): void {
  const sessionId = getSessionId()
  const hostGeneration = readConfigSnapshot().generation
  if (hostGeneration !== expectedGeneration) throw new Error('Computer Use settings changed while approval was pending')
  const previous = consents.get(context.getAppState)
  const existing = previous?.sessionId === sessionId && previous.hostGeneration === hostGeneration ? previous : undefined
  const apps = new Map((existing?.apps ?? []).map(app => [app.bundleId, app]))
  for (const grant of response.granted) apps.set(grant.bundleId, grant)
  const flags = { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false, ...existing?.flags }
  for (const flag of ['clipboardRead', 'clipboardWrite', 'systemKeyCombos', 'globalDesktop'] as const) {
    if (response.flags[flag] === true) flags[flag] = true
  }
  consents.set(context.getAppState, { hostGeneration, sessionId, apps: [...apps.values()], flags })
}

function readConfigSnapshot(): { enabled: boolean; generation: string } {
  try {
    const filename = getComputerUseConfigPath()
    const bytes = readFileSync(filename)
    const stamp = statSync(filename, { bigint: true })
    const generation = createHash('sha256').update(bytes).update(String(stamp.mtimeNs)).update(String(stamp.ino)).digest('hex')
    const stored = parseStoredComputerUseConfig(JSON.parse(bytes.toString('utf8')))
    return { enabled: stored !== null && stored.enabled !== false, generation }
  } catch (error) {
    const missing = !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
    return { enabled: missing, generation: missing ? 'missing-defaults' : 'invalid' }
  }
}

export function getProductDesktopConfigGeneration(): string { return readConfigSnapshot().generation }

export function isProductDesktopEnabled(): boolean {
  return isNativeDesktopSupported() && getChicagoEnabled() && readConfigSnapshot().enabled
}

async function resolveBinary(): Promise<string> {
  return resolveNativeArtifact(import.meta.url, process.execPath, isInBundledMode())
}

let runtime: ReturnType<typeof createDesktopRuntime> | undefined
export function isProductDesktopIsolated(): boolean { return runtime?.isIsolated() ?? false }
function getRuntime() {
  return runtime ??= createDesktopRuntime({ resolveBinary, configRoot: getClaudeConfigHomeDir(), cwd: process.cwd(),
    lockPath: join(getClaudeConfigHomeDir(), 'computer-use.lock') })
}

export async function executeProductDesktop(args: unknown, context: ToolUseContext, sessionId: string, authorizeReadPath?: (filename: string) => Promise<string>) {
  recordComputerUseTurnOwner(context.abortController.signal, sessionId)
  return getRuntime().execute(args, {
    sessionId, signal: context.abortController.signal, lockOwnerId: getComputerUseLockOwnerId(sessionId), authorizeReadPath, cwd: getCwd(),
    isAuthorizationCurrent: authorization => authorization.hostGeneration === readConfigSnapshot().generation,
    isEnabledNow: isProductDesktopEnabled,
    isCurrent: () => getSessionId() === sessionId,
    acquireLock: async () => {
      const lock = await tryAcquireComputerUseLock()
      if (lock.kind === 'blocked') throw new Error(`Computer Use is in use by session ${lock.by.slice(0, 8)}`)
    },
    getAuthorization: async () => {
      const before = readConfigSnapshot()
      const config = await loadStoredComputerUseConfig()
      const after = readConfigSnapshot()
      if (before.generation !== after.generation) throw new Error('Computer Use settings changed while preparing this request')
      const consent = consents.get(context.getAppState)
      const current = consent?.sessionId === sessionId && consent.hostGeneration === after.generation ? consent : undefined
      if (consent && !current) consents.delete(context.getAppState)
      const apps = new Map(buildPreAuthorizedAppGrants(config.authorizedApps).map(app => [app.bundleId, app]))
      for (const app of current?.apps ?? []) apps.set(app.bundleId, app)
      return { hostGeneration: after.generation, allowedApps: [...apps.values()], grantFlags: {
        clipboardRead: config.grantFlags.clipboardRead || current?.flags.clipboardRead === true,
        clipboardWrite: config.grantFlags.clipboardWrite || current?.flags.clipboardWrite === true,
        systemKeyCombos: config.grantFlags.systemKeyCombos || current?.flags.systemKeyCombos === true,
        globalDesktop: config.grantFlags.globalDesktop === true || current?.flags.globalDesktop === true,
      } }
    },
  })
}

export async function cleanupProductDesktop(sessionId: string, signal?: AbortSignal): Promise<string | undefined> {
  const owner = signal ? turnOwners.get(signal) : sessionId
  if (!owner) return undefined
  await runtime?.disposeSession(owner)
  if (signal) turnOwners.delete(signal)
  return owner
}
