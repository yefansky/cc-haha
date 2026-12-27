import type { ProviderModelCatalogEntry } from '../../types/provider.js'
import { GENERIC_MODEL_REASONING_CAPABILITIES } from '../../../shared/modelReasoning.js'
import { ApiError } from '../../middleware/errorHandler.js'

export type SeasunManagerCredentials = { accessToken: string; refreshToken?: string }
type SeasunAuthorization = { apiKey: string; baseUrl?: string; modelCatalog: ProviderModelCatalogEntry[]; identityConnected: true; credentials?: SeasunManagerCredentials }

export const seasunReconnectRequired = () => new ApiError(401, 'Reconnect Seasun to refresh models', 'PROVIDER_RECONNECT_REQUIRED')
export class SeasunManagerAuthError extends ApiError {
  constructor() { super(401, 'Reconnect Seasun to refresh models', 'PROVIDER_RECONNECT_REQUIRED') }
}
const modelRefreshFailed = () => new ApiError(502, 'Seasun model refresh failed; cached models were retained', 'PROVIDER_MODEL_REFRESH_FAILED')

export const SEASUN_GATEWAY = 'https://aihub.seasungame.com/airoute'
export const SEASUN_DIRECT_GATEWAY = 'https://aihub.seasungame.com/aidirect'
export const SEASUN_MANAGER = 'https://aihub.seasungame.com/aimanager'
export const SEASUN_LOGIN = 'https://sso.seasungame.com/seasun-login/#/auth/login?channel=tokenHub&redirect=ccswitch%3A%2F%2Fseasun-sso%2Fcallback'

export function parseSeasunCallback(raw: string) {
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error('invalid_callback')
  const url = new URL(raw)
  if (url.protocol !== 'ccswitch:' || url.hostname !== 'seasun-sso' || url.pathname !== '/callback' || url.username || url.password || url.port || url.hash) throw new Error('invalid_callback')
  for (const key of url.searchParams.keys()) {
    if (!['token', 'verifySign', 'tokenType', 'reqKey', 'sign', 'name'].includes(key) || url.searchParams.getAll(key).length > 1 || /[\u0000-\u001f\u007f]/.test(url.searchParams.get(key)!)) throw new Error('invalid_callback')
  }
  const token = url.searchParams.get('token'), verifySign = url.searchParams.get('verifySign')
  const tokenType = url.searchParams.get('tokenType') ?? '8'
  if (!token || !verifySign || token.length > 16384 || verifySign.length > 16384 || tokenType !== '8') throw new Error('invalid_callback')
  return { token, verifySign, tokenType }
}

export function parseSeasunRoute(raw: unknown): string {
  const value = raw as { base_url?: unknown; is_direct?: unknown } | undefined
  if (value?.is_direct === false && value.base_url === SEASUN_GATEWAY) return SEASUN_GATEWAY
  if (value?.is_direct === true && value.base_url === SEASUN_DIRECT_GATEWAY) return SEASUN_DIRECT_GATEWAY
  throw modelRefreshFailed()
}

export function seasunModelEndpoint(baseUrl: string, apiFormat: string): string {
  if (![SEASUN_GATEWAY, SEASUN_DIRECT_GATEWAY].includes(baseUrl)) throw modelRefreshFailed()
  const suffix = apiFormat === 'openai_responses' ? '/responses' : apiFormat === 'openai_chat' ? '/v1/chat/completions'
    : apiFormat === 'anthropic' ? baseUrl === SEASUN_DIRECT_GATEWAY ? '/v1/messages' : '/anthropic/v1/messages' : undefined
  if (!suffix) throw modelRefreshFailed()
  return baseUrl + suffix
}

export function parseSeasunModels(raw: unknown, baseUrl = SEASUN_GATEWAY): ProviderModelCatalogEntry[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  return raw.flatMap(value => {
    if (!value || typeof value !== 'object' || typeof value.public_model !== 'string' || !value.public_model.trim() || seen.has(value.public_model)) return []
    if (value.enabled !== true || value.available !== true || !['active', 'available'].includes(value.status)) return []
    const clients = Array.isArray(value.clients) ? value.clients : []
    const capabilities = Array.isArray(value.capabilities) ? value.capabilities : []
    // Direct GPT/Codex models advertise Codex but may reject Messages for the
    // account's group. Keep the native Claude route for other model families.
    const directCodexFamily = baseUrl === SEASUN_DIRECT_GATEWAY && /^(?:gpt|codex)-/.test(value.public_model) && clients.includes('codex')
    const apiFormat = directCodexFamily ? 'openai_responses' : clients.includes('claude') ? 'anthropic'
      : capabilities.includes('responses') && clients.includes('codex') ? 'openai_responses'
        : capabilities.includes('chat') && clients.includes('grok') ? 'openai_chat' : undefined
    if (!apiFormat) return []
    seen.add(value.public_model)
    // The current Hub catalog omits this field. If it begins publishing a
    // numeric context_length, preserve it rather than discarding it so the
    // provider's explicit value can override the official fallback.
    const contextWindow = typeof value.context_length === 'number' && Number.isSafeInteger(value.context_length) && value.context_length >= 16_000 && value.context_length <= 10_000_000
      ? value.context_length : undefined
    return [{ id: value.public_model, capabilities: [...GENERIC_MODEL_REASONING_CAPABILITIES], ...(contextWindow !== undefined ? { contextWindow } : {}), transport: {
      apiFormat, endpoint: seasunModelEndpoint(baseUrl, apiFormat),
      ...(apiFormat !== 'anthropic' ? { features: { preserveReasoning: true, strictStream: true } } : {}),
    } } satisfies ProviderModelCatalogEntry]
  })
}

const nonChatDirectModel = /image|video|audio|music|speech|tts|embedding|rerank/i

/** The direct gateway lists only IDs, so only known chat families can be added;
 * manager routing metadata stays authoritative for every model it already lists. */
export function parseSeasunDirectModels(raw: unknown): ProviderModelCatalogEntry[] {
  const data = raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
    ? (raw as { data: unknown[] }).data : []
  const seen = new Set<string>()
  return data.flatMap(value => {
    if (!value || typeof value !== 'object') return []
    const { id } = value as { id?: unknown }
    if (typeof id !== 'string' || !id.trim() || seen.has(id) || nonChatDirectModel.test(id)) return []
    const apiFormat = /^(?:gpt|codex)-/.test(id) ? 'openai_responses'
      : /^(?:deepseek|glm|kimi|mimo|grok)-/.test(id) ? 'anthropic' : undefined
    if (!apiFormat) return []
    seen.add(id)
    return [{ id, capabilities: [...GENERIC_MODEL_REASONING_CAPABILITIES], transport: {
      apiFormat, endpoint: seasunModelEndpoint(SEASUN_DIRECT_GATEWAY, apiFormat),
      ...(apiFormat !== 'anthropic' ? { features: { preserveReasoning: true, strictStream: true } } : {}),
    } } satisfies ProviderModelCatalogEntry]
  })
}

/** Manager order and routes stay authoritative; direct entries only fill gaps. */
export function mergeSeasunModelCatalog(managerCatalog: ProviderModelCatalogEntry[], directCatalog: ProviderModelCatalogEntry[]): ProviderModelCatalogEntry[] {
  const known = new Set(managerCatalog.map(model => model.id))
  return [...managerCatalog, ...directCatalog.filter(model => !known.has(model.id))]
}

/** The fixed direct gateway is the only endpoint allowed to receive the model key. */
export async function fetchSeasunDirectModels(
  apiKey: string,
  request: typeof fetch = fetch,
  callerSignal?: AbortSignal,
): Promise<ProviderModelCatalogEntry[]> {
  if (!validToken(apiKey)) throw modelRefreshFailed()
  const timeout = AbortSignal.timeout(20000)
  const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout
  try {
    const response = await request(`${SEASUN_DIRECT_GATEWAY}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw modelRefreshFailed()
    }
    const payload = await boundedJson(response)
    signal.throwIfAborted()
    return parseSeasunDirectModels(payload)
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw modelRefreshFailed()
  }
}

async function boundedJson(response: Response): Promise<any> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('login_failed')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.length
      if (length > 2_000_000) throw new Error('login_failed')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function exchangeSeasunCallback(raw: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<SeasunAuthorization> {
  const callback = parseSeasunCallback(raw)
  const url = new URL(`${SEASUN_MANAGER}/api/v1/auth/it-sso/callback`)
  for (const [key, value] of Object.entries({ token: callback.token, verifySign: callback.verifySign, sourceChannel: 'tokenHub', sourceTokenType: callback.tokenType, redirect: '/' })) url.searchParams.set(key, value)
  const response = await request(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) })
  const location = response.headers.get('location')
  if (response.status < 300 || response.status >= 400 || !location) throw new Error('login_failed')
  const redirect = new URL(location, SEASUN_MANAGER)
  if (redirect.origin !== new URL(SEASUN_MANAGER).origin || redirect.username || redirect.password) throw new Error('login_failed')
  const fragment = new URLSearchParams(redirect.hash.slice(1))
  const tokens = [...fragment.getAll('access_token'), ...redirect.searchParams.getAll('access_token')]
  const accessToken = tokens.length === 1 ? tokens[0] : undefined
  const refreshTokens = [...fragment.getAll('refresh_token'), ...redirect.searchParams.getAll('refresh_token')]
  const refreshToken = refreshTokens[0]
  if (!validToken(accessToken) || refreshTokens.length > 1 || (refreshToken !== undefined && !validToken(refreshToken))) throw new Error('login_failed')
  const credentials = { accessToken, ...(refreshToken ? { refreshToken } : {}) }
  const result = await fetchSeasunModels(credentials, async updated => Object.assign(credentials, updated), request, signal, true)
  return { ...result, identityConnected: true, credentials }
}

export function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\s\u0000-\u001f\u007f]/.test(value)
}

type SeasunModelResolution = { apiKey: string; baseUrl: string; modelCatalog: ProviderModelCatalogEntry[] }

/** Manager-only resolution; directory refresh validates the saved provider before
 * asking the direct gateway for extra models with the saved model key. */
export async function fetchSeasunManagerModels(
  credentials: SeasunManagerCredentials,
  persist: (credentials: SeasunManagerCredentials) => Promise<void>,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
  allowEmpty = false,
): Promise<SeasunModelResolution> {
  // Bound the complete route/catalog/key resolution, not each lookup separately.
  const deadline = AbortSignal.timeout(20000)
  signal = signal ? AbortSignal.any([deadline, signal]) : deadline
  let current = credentials
  const save = async (updated: SeasunManagerCredentials) => { await persist(updated); current = updated }
  const route = await fetchSeasunManagement(current, save, 'base-url', request, signal)
  const baseUrl = parseSeasunRoute(route.data)
  let payload
  try { payload = await fetchSeasunManagement(current, save, 'api-key', request, signal) }
  catch (error) {
    if (allowEmpty && error instanceof ApiError && error.statusCode === 403) return { apiKey: '', baseUrl, modelCatalog: [] }
    throw error
  }
  if (!payload?.data || (baseUrl === SEASUN_GATEWAY && !validToken(payload.data.apiKey))) throw modelRefreshFailed()
  const raw = payload.data.models
  if (!Array.isArray(raw) || raw.some(value => !value || typeof value.public_model !== 'string' || !value.public_model.trim() ||
    typeof value.enabled !== 'boolean' || typeof value.available !== 'boolean' || typeof value.status !== 'string' ||
    !Array.isArray(value.clients) || !value.clients.every((v: unknown) => typeof v === 'string') ||
    !Array.isArray(value.capabilities) || !value.capabilities.every((v: unknown) => typeof v === 'string'))) throw modelRefreshFailed()
  const modelCatalog = parseSeasunModels(raw, baseUrl)
  if (!modelCatalog.length && !allowEmpty) throw modelRefreshFailed()
  if (!modelCatalog.length) return { apiKey: '', baseUrl, modelCatalog }
  if (baseUrl === SEASUN_DIRECT_GATEWAY) {
    // Query only: ensure can create a key and must never be retried implicitly.
    const direct = await fetchSeasunManagement(current, save, 'direct-key', request, signal)
    if (!validToken(direct.data?.api_key) || direct.data.base_url !== baseUrl || direct.data.key_status !== 'active' || direct.data.lifecycle_status !== 'active' || direct.data.configuration_status !== 'configured') throw seasunReconnectRequired()
    return { apiKey: direct.data.api_key as string, baseUrl, modelCatalog }
  }
  return { apiKey: payload.data.apiKey as string, baseUrl, modelCatalog }
}

/** The manager catalog carries routing metadata but can lag behind the direct
 * gateway. A direct listing failure must not discard that catalog or block login. */
export async function mergeSeasunDirectCatalog(
  managerCatalog: ProviderModelCatalogEntry[],
  apiKey: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<ProviderModelCatalogEntry[]> {
  const directCatalog = await fetchSeasunDirectModels(apiKey, request, signal).catch(error => {
    // Only explicit caller cancellation may abort a manager-backed login or
    // refresh; an internal deadline must not discard the manager catalog.
    if (callerSignal?.aborted) throw error
    return []
  })
  return mergeSeasunModelCatalog(managerCatalog, directCatalog)
}

/** The manager token is distinct from the model key. Never send either to an inferred endpoint. */
export async function fetchSeasunModels(
  credentials: SeasunManagerCredentials,
  persist: (credentials: SeasunManagerCredentials) => Promise<void>,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
  allowEmpty = false,
): Promise<SeasunModelResolution> {
  // Bound the complete route/catalog/key/direct-listing resolution.
  const deadline = AbortSignal.timeout(20000)
  const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline
  const result = await fetchSeasunManagerModels(credentials, persist, request, requestSignal, allowEmpty)
  if (result.baseUrl !== SEASUN_DIRECT_GATEWAY || !result.apiKey) return result
  return { ...result, modelCatalog: await mergeSeasunDirectCatalog(result.modelCatalog, result.apiKey, request, requestSignal, signal) }
}

/** Only fixed manager resources may receive the management identity. */
export async function fetchSeasunManagement(
  credentials: SeasunManagerCredentials,
  persist: (credentials: SeasunManagerCredentials) => Promise<void>,
  resource: 'api-key' | 'quota-usage' | 'base-url' | 'direct-key',
  request: typeof fetch = fetch,
  callerSignal?: AbortSignal,
) {
  // One total deadline covers bodies, renewal and the single retry.
  const timeout = AbortSignal.timeout(20000)
  const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout
  try {
    let current = credentials
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(`${SEASUN_MANAGER}/api/v1/auth/me/${resource}`, {
        headers: { Authorization: `Bearer ${current.accessToken}` }, redirect: 'error', signal,
      })
      const payload = await boundedJson(response).catch(error => {
        if ([401, 403, 404, 405].includes(response.status)) return {}
        throw error
      })
      signal.throwIfAborted()
      if (response.status === 401) {
        if (attempt || payload?.reason === 'IT_SSO_RELOGIN_REQUIRED' || !current.refreshToken) throw new SeasunManagerAuthError()
        const renewal = await request(`${SEASUN_MANAGER}/api/v1/auth/refresh`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: current.refreshToken }), redirect: 'error', signal,
        })
        if (renewal.status === 401 || renewal.status === 403) {
          await renewal.body?.cancel()
          throw new SeasunManagerAuthError()
        }
        const renewed = await boundedJson(renewal)
        signal.throwIfAborted()
        if (!renewal.ok) throw modelRefreshFailed()
        if (renewed?.code !== 0 || !validToken(renewed?.data?.access_token) || !validToken(renewed?.data?.refresh_token)) throw new SeasunManagerAuthError()
        current = { accessToken: renewed.data.access_token, refreshToken: renewed.data.refresh_token }
        // Persist rotation before retrying: the old refresh token may already be invalid.
        signal.throwIfAborted()
        await persist(current)
        continue
      }
      if (response.status === 403) throw new ApiError(403, 'Seasun management permission denied', 'PROVIDER_PERMISSION_DENIED')
      if (resource === 'quota-usage' && (response.status === 404 || response.status === 405)) throw new ApiError(501, 'Seasun does not provide quota information', 'PROVIDER_QUOTA_UNSUPPORTED')
      if (!response.ok || payload?.code !== 0 || !payload?.data) throw modelRefreshFailed()
      return payload
    }
    throw new SeasunManagerAuthError()
  } catch (error) {
    if (error instanceof ApiError) throw error
    // Do not expose remote response text, URLs containing tokens, or parser errors.
    throw modelRefreshFailed()
  }
}
