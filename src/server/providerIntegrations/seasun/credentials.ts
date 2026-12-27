import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import type { SavedProvider } from '../../types/provider.js'
import { fetchSeasunDirectModels, fetchSeasunManagement, fetchSeasunManagerModels, fetchSeasunModels, mergeSeasunDirectCatalog, mergeSeasunModelCatalog, SEASUN_DIRECT_GATEWAY, SeasunManagerAuthError, seasunReconnectRequired, validToken, type SeasunManagerCredentials } from './protocol.js'
import * as lockfile from '../../../utils/lockfile.js'
import { ApiError } from '../../middleware/errorHandler.js'

type CredentialsFile = SeasunManagerCredentials & { version: 1; providerId: string; apiKeyHash: string }
const operations = new Map<string, Promise<unknown>>()
const fingerprint = (apiKey: string) => createHash('sha256').update(apiKey).digest('hex')
function credentialsPath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'cc-haha', 'provider-integrations', 'seasun-credentials.json')
}
function withCredentials<T>(operation: (file: string) => Promise<T>): Promise<T> {
  const file = credentialsPath()
  const pending = (operations.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    let compromised = false
    let release: (() => Promise<void>) | undefined
    try {
      release = await lockfile.lock(file, { realpath: false, stale: 60_000, update: 5_000,
        retries: { retries: 100, minTimeout: 100, maxTimeout: 100, factor: 1 },
        onCompromised: () => { compromised = true },
      })
      const result = await operation(file)
      if (compromised) throw new Error('lock_compromised')
      return result
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(503, 'Seasun credentials are busy or unavailable; try again', 'PROVIDER_CREDENTIALS_UNAVAILABLE')
    } finally { await release?.().catch(() => {}) }
  })
  operations.set(file, pending)
  void pending.finally(() => { if (operations.get(file) === pending) operations.delete(file) }).catch(() => {})
  return pending
}
async function writeCredentials(file: string, value: CredentialsFile) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await fs.rename(temporary, file)
  } finally { await fs.rm(temporary, { force: true }) }
}

/** Backend-only file, separate from the public login status and saved provider. */
export function saveSeasunCredentials(providerId: string, apiKey: string, credentials: SeasunManagerCredentials) {
  return withCredentials(file => writeCredentials(file, { ...credentials, version: 1, providerId, apiKeyHash: fingerprint(apiKey) }))
}

export function clearSeasunCredentials() {
  return withCredentials(file => fs.rm(file, { force: true }))
}

function withSavedCredentials<T>(provider: SavedProvider, operation: (saved: CredentialsFile, persist: (credentials: SeasunManagerCredentials) => Promise<void>) => Promise<T>, signal?: AbortSignal) {
  return withCredentials(async file => {
    signal?.throwIfAborted()
    const saved: CredentialsFile | undefined = await fs.readFile(file, 'utf8').then(text => JSON.parse(text)).catch(() => undefined)
    // Old installations have no manager credentials. Keep their provider intact;
    // one explicit reconnect upgrades them without guessing an identity/token.
    if (!saved || saved.version !== 1 || saved.providerId !== provider.id || saved.apiKeyHash !== fingerprint(provider.apiKey) ||
      !validToken(saved.accessToken) || (saved.refreshToken !== undefined && !validToken(saved.refreshToken))) throw seasunReconnectRequired()
    return operation(saved, credentials => {
      signal?.throwIfAborted()
      return writeCredentials(file, { ...saved, ...credentials })
    })
  })
}

async function refreshDirectSeasunCatalog(provider: SavedProvider, signal?: AbortSignal) {
  const directCatalog = await fetchSeasunDirectModels(provider.apiKey, fetch, signal)
  if (!directCatalog.length) throw new Error('empty direct catalog')
  return mergeSeasunModelCatalog(provider.modelCatalog ?? [], directCatalog)
}

export function refreshSeasunModelCatalog(provider: SavedProvider, options?: { signal?: AbortSignal }) {
  return withSavedCredentials(provider, async (saved, persist) => {
    // Manager and direct listing share one deadline so the credential lock is
    // never held while a second full timeout runs.
    const deadline = AbortSignal.timeout(20000)
    const signal = options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline
    let result: Awaited<ReturnType<typeof fetchSeasunManagerModels>>
    try {
      result = await fetchSeasunManagerModels(saved, persist, fetch, signal)
    } catch (error) {
      // An expired manager login must not hide models the saved direct key can
      // still list. Route or key changes after a successful manager reply are
      // checked below and still require an explicit reconnect.
      if (provider.baseUrl !== SEASUN_DIRECT_GATEWAY || !(error instanceof SeasunManagerAuthError) || signal.aborted) throw error
      try {
        return await refreshDirectSeasunCatalog(provider, signal)
      } catch {
        throw error
      }
    }
    if (result.apiKey !== provider.apiKey || result.baseUrl !== provider.baseUrl) throw seasunReconnectRequired()
    if (result.baseUrl !== SEASUN_DIRECT_GATEWAY) return result.modelCatalog
    // The saved model key is the only credential sent to the direct listing.
    return mergeSeasunDirectCatalog(result.modelCatalog, provider.apiKey, fetch, signal, options?.signal)
  }, options?.signal)
}

/** Internal credential-bearing result for an explicit, atomic authorization migration.
 * Never serialize it; normal directory refresh must not combine new routes with old keys.
 */
export function resolveSeasunProviderAuthorization(provider: SavedProvider, options?: { signal?: AbortSignal }) {
  return withSavedCredentials(provider, (saved, persist) => fetchSeasunModels(saved, persist, fetch, options?.signal), options?.signal)
}

/** Explicit reconnect with the saved management identity. The callback commits the
 * matching provider route/key together; the credential binding follows that commit.
 */
export function reconnectSeasunProvider(
  provider: SavedProvider,
  saveAuthorization: (authorization: Awaited<ReturnType<typeof fetchSeasunModels>>) => Promise<void>,
  options?: { signal?: AbortSignal },
) {
  return withSavedCredentials(provider, async (saved, persist) => {
    const result = await fetchSeasunModels(saved, async updated => { await persist(updated); Object.assign(saved, updated) }, fetch, options?.signal)
    options?.signal?.throwIfAborted()
    await saveAuthorization(result)
    await writeCredentials(credentialsPath(), { ...saved, apiKeyHash: fingerprint(result.apiKey) })
  }, options?.signal)
}

/** Internal raw payload: callers must project only documented quota fields. */
export function fetchSeasunQuota(provider: SavedProvider, options?: { signal?: AbortSignal }): Promise<unknown> {
  return withSavedCredentials(provider, (saved, persist) => fetchSeasunManagement(saved, persist, 'quota-usage', fetch, options?.signal), options?.signal)
}
