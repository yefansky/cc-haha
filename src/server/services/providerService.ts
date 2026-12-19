/**
 * Provider Service — preset-based provider configuration
 *
 * Storage: ~/.claude/cc-haha/providers.json (lightweight index)
 * Active provider env vars written to ~/.claude/cc-haha/settings.json
 * (isolated from the original Claude Code's ~/.claude/settings.json)
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import * as lockfile from '../../utils/lockfile.js'
import { ApiError } from '../middleware/errorHandler.js'
import { readRecoverableJsonFile } from './recoverableJsonFile.js'
import { ManagedSettingsService } from './managedSettingsService.js'
import { anthropicToOpenaiChat } from '../proxy/transform/anthropicToOpenaiChat.js'
import { anthropicToOpenaiResponses } from '../proxy/transform/anthropicToOpenaiResponses.js'
import { openaiChatToAnthropic } from '../proxy/transform/openaiChatToAnthropic.js'
import { openaiResponsesToAnthropic } from '../proxy/transform/openaiResponsesToAnthropic.js'
import type { AnthropicRequest } from '../proxy/transform/types.js'
import {
  OPENAI_OFFICIAL_PROVIDER,
  isOpenAIOfficialProviderId,
} from './openaiOfficialProvider.js'
import { hahaOpenAIOAuthService } from './hahaOpenAIOAuthService.js'
import { hahaOAuthService } from './hahaOAuthService.js'
import {
  GROK_OFFICIAL_PROVIDER,
  isGrokOfficialProviderId,
} from './grokOfficialProvider.js'
import { hahaGrokOAuthService } from './hahaGrokOAuthService.js'
import {
  CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
  ensurePersistentStorageUpgraded,
} from './persistentStorageMigrations.js'
import {
  buildProviderAuthEnv,
  buildProviderManagedEnv,
  getManagedEnvKeys,
  getPresetAuthStrategy,
  getPresetDefaultEnv,
  normalizeImageGeneration,
  normalizeModelMapping,
  normalizeProvidersIndex,
} from './providerRuntimeEnv.js'
import {
  getNetworkProxyFetchOptions,
  loadNetworkSettings,
  type NetworkSettings,
} from './networkSettings.js'
import { normalizeModelStringForAPI } from '../../utils/model/model.js'
import type {
  SavedProvider,
  ProvidersIndex,
  CreateProviderInput,
  UpdateProviderInput,
  TestProviderInput,
  ProviderTestResult,
  ProviderTestStepResult,
  ApiFormat,
  ProviderAuthStrategy,
} from '../types/provider.js'
import {
  BUILT_IN_PROVIDER_IDS,
  CLAUDE_OFFICIAL_PROVIDER_ID,
  SavedProviderSchema,
} from '../types/provider.js'
import { providerIntegrations } from '../providerIntegrations/index.js'
import type { ProviderIntegrationRegistry } from '../providerIntegrations/registry.js'
import type { ProviderAuthorization } from '../providerIntegrations/types.js'

const DEFAULT_INDEX: ProvidersIndex = {
  schemaVersion: CURRENT_PROVIDER_INDEX_SCHEMA_VERSION,
  activeId: null,
  providers: [],
  providerOrder: [...BUILT_IN_PROVIDER_IDS],
}

function isPermutation(candidateIds: string[], expectedIds: string[]): boolean {
  const expectedSet = new Set(expectedIds)
  const candidateSet = new Set(candidateIds)
  return (
    candidateIds.length === expectedIds.length &&
    candidateSet.size === candidateIds.length &&
    expectedIds.every((id) => candidateSet.has(id)) &&
    candidateIds.every((id) => expectedSet.has(id))
  )
}

function savedProviderIds(providers: SavedProvider[]): string[] {
  return providers.map((provider) => provider.id)
}

function fullProviderOrderIds(providers: SavedProvider[]): string[] {
  return [
    ...savedProviderIds(providers),
    ...BUILT_IN_PROVIDER_IDS,
  ]
}

function sortSavedProvidersByOrder(providers: SavedProvider[], providerOrder: string[]): SavedProvider[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  return providerOrder
    .map((id) => byId.get(id))
    .filter((provider): provider is SavedProvider => provider !== undefined)
}

function mergeSavedOrderIntoDisplayOrder(providerOrder: string[], savedOrder: string[]): string[] {
  const savedSet = new Set(savedOrder)
  const queue = [...savedOrder]
  return providerOrder.map((id) => {
    if (!savedSet.has(id)) return id
    return queue.shift() ?? id
  })
}

function buildSavedProvider(input: CreateProviderInput): SavedProvider {
  const imageGeneration = normalizeImageGeneration(input.imageGeneration)
  return {
    id: crypto.randomUUID(),
    presetId: input.presetId,
    name: input.name,
    apiKey: input.apiKey,
    ...(input.authStrategy !== undefined && { authStrategy: input.authStrategy }),
    baseUrl: input.baseUrl,
    apiFormat: input.apiFormat ?? 'anthropic',
    runtimeKind: input.runtimeKind ?? 'anthropic_compatible',
    models: normalizeModelMapping(input.models),
    ...(input.modelCatalog !== undefined && { modelCatalog: input.modelCatalog }),
    ...(input.model1mSupport !== undefined && { model1mSupport: input.model1mSupport }),
    ...(input.autoCompactWindow !== undefined && { autoCompactWindow: input.autoCompactWindow }),
    ...(input.modelContextWindows !== undefined && { modelContextWindows: input.modelContextWindows }),
    toolSearchEnabled: input.toolSearchEnabled ?? true,
    ...(input.disableExperimentalBetas === true && { disableExperimentalBetas: true }),
    ...(imageGeneration !== undefined && { imageGeneration }),
    ...(input.notes !== undefined && { notes: input.notes }),
  }
}

function appendNewProviderToOrder(providerOrder: string[], providerId: string, existingProviders: SavedProvider[]): string[] {
  const existingProviderIds = new Set(existingProviders.map((provider) => provider.id))
  const lastSavedIndex = providerOrder.reduce(
    (latest, id, index) => existingProviderIds.has(id) ? index : latest,
    -1,
  )
  if (lastSavedIndex !== -1) {
    return [
      ...providerOrder.slice(0, lastSavedIndex + 1),
      providerId,
      ...providerOrder.slice(lastSavedIndex + 1),
    ]
  }

  const firstBuiltInIndex = providerOrder.findIndex((id) => BUILT_IN_PROVIDER_IDS.includes(id as typeof BUILT_IN_PROVIDER_IDS[number]))
  if (firstBuiltInIndex === -1) return [...providerOrder, providerId]
  return [
    ...providerOrder.slice(0, firstBuiltInIndex),
    providerId,
    ...providerOrder.slice(firstBuiltInIndex),
  ]
}

export class ProviderService {
  private static catalogRefreshes = new Map<string, Promise<SavedProvider>>()
  private static indexWrites = new Map<string, Promise<unknown>>()
  private static serverPort = 3456
  private managedSettingsService = new ManagedSettingsService()

  constructor(private readonly integrations: ProviderIntegrationRegistry = providerIntegrations) {}

  // Serialize the short read/modify/write transaction, never the upstream request.
  private mutateIndex<T>(operation: () => Promise<T>): Promise<T> {
    const key = this.getIndexPath()
    const previous = ProviderService.indexWrites.get(key) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(key), { recursive: true })
      let compromised = false
      const release = await lockfile.lock(key, { realpath: false, stale: 60_000, update: 5_000,
        retries: { retries: 100, minTimeout: 100, maxTimeout: 100, factor: 1 },
        onCompromised: () => { compromised = true },
      })
      try {
        const result = await operation()
        if (compromised) throw ApiError.conflict('Provider storage changed; try again')
        return result
      } finally { await release().catch(() => {}) }
    })
    ProviderService.indexWrites.set(key, pending)
    void pending.finally(() => {
      if (ProviderService.indexWrites.get(key) === pending) ProviderService.indexWrites.delete(key)
    }).catch(() => {})
    return pending
  }

  modelRefreshProviderIds(providers: SavedProvider[]): string[] {
    return providers.filter(provider => this.integrations.forPreset(provider.presetId)?.fetchModelCatalog).map(provider => provider.id)
  }

  refreshModelCatalog(id: string): Promise<SavedProvider> {
    const key = `${this.getIndexPath()}:${id}`
    const existing = ProviderService.catalogRefreshes.get(key)
    if (existing) return existing
    const pending = this.fetchAndSaveModelCatalog(id)
    ProviderService.catalogRefreshes.set(key, pending)
    void pending.finally(() => {
      if (ProviderService.catalogRefreshes.get(key) === pending) ProviderService.catalogRefreshes.delete(key)
    }).catch(() => {})
    return pending
  }

  private async fetchAndSaveModelCatalog(id: string): Promise<SavedProvider> {
    const before = await this.getProvider(id)
    const fetchCatalog = this.integrations.forPreset(before.presetId)?.fetchModelCatalog
    if (!fetchCatalog) throw ApiError.badRequest('Provider does not support model refresh')
    const modelCatalog = await fetchCatalog(before)
    if (!modelCatalog.length) throw ApiError.badRequest('Provider returned no available models')
    return this.mutateIndex(async () => {
      const index = await this.readIndex()
      const position = index.providers.findIndex(provider => provider.id === id)
      const current = index.providers[position]
      if (!current) throw ApiError.notFound('Provider was removed during model refresh')
      if (current.presetId !== before.presetId || current.apiKey !== before.apiKey || current.baseUrl !== before.baseUrl) {
        throw ApiError.badRequest('Provider credentials changed during model refresh; retry')
      }
      const ids = new Set(modelCatalog.map(model => model.id))
      const models = { ...current.models }
      // Seasun catalog availability does not establish model access for this identity.
      // Keep explicit selections intact, and let the UI guide reselection when absent.
      if (current.presetId !== 'seasun') {
        const fallback = ids.has(current.models.main) ? current.models.main : modelCatalog[0]!.id
        for (const slot of Object.keys(models) as Array<keyof typeof models>) {
          if (models[slot] && !ids.has(models[slot]!)) models[slot] = fallback
        }
        if (!models.main) models.main = fallback
      }
      const updated = { ...current, modelCatalog, models }
      SavedProviderSchema.parse(updated)
      index.providers[position] = updated
      await this.writeIndex(index)
      // Settings affect future launches only; no runtime/session switch is sent.
      if (index.activeId === id) await this.syncToSettings(updated)
      return updated
    })
  }

  static setServerPort(port: number): void {
    ProviderService.serverPort = port
  }

  static getServerPort(): number {
    return ProviderService.serverPort
  }
  private getConfigDir(): string {
    return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  }

  private getCcHahaDir(): string {
    return path.join(this.getConfigDir(), 'cc-haha')
  }

  private getIndexPath(): string {
    return path.join(this.getCcHahaDir(), 'providers.json')
  }

  private async readIndex(): Promise<ProvidersIndex> {
    await ensurePersistentStorageUpgraded()
    return readRecoverableJsonFile({
      filePath: this.getIndexPath(),
      label: 'providers index',
      defaultValue: DEFAULT_INDEX,
      normalize: normalizeProvidersIndex,
    })
  }

  private async readIndexSnapshot(): Promise<ProvidersIndex> {
    try {
      const index = normalizeProvidersIndex(JSON.parse(await fs.readFile(this.getIndexPath(), 'utf8')))
      if (!index) throw ApiError.badRequest('Invalid provider index')
      return index
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_INDEX, providers: [], providerOrder: [] }
      throw ApiError.badRequest('Provider index cannot be read')
    }
  }

  private async writeIndex(index: ProvidersIndex): Promise<void> {
    const filePath = this.getIndexPath()
    const dir = path.dirname(filePath)
    await fs.mkdir(dir, { recursive: true })

    const tmpFile = `${filePath}.tmp.${Date.now()}`
    try {
      await fs.writeFile(tmpFile, JSON.stringify(index, null, 2) + '\n', 'utf-8')
      await fs.rename(tmpFile, filePath)
    } catch (err) {
      await fs.unlink(tmpFile).catch(() => {})
      throw ApiError.internal(`Failed to write providers index: ${err}`)
    }
  }

  private async readSettings(): Promise<Record<string, unknown>> {
    return this.managedSettingsService.readSettings()
  }

  async getManagedSettings(): Promise<Record<string, unknown>> {
    return this.readSettings()
  }

  async updateManagedSettings(settings: Record<string, unknown>): Promise<void> {
    await this.managedSettingsService.updateSettings((current) => ({
      settings: Object.assign({}, current, settings),
      result: undefined,
    }))
  }

  // --- CRUD ---

  /** Check this identity without activating it or sending a paid model probe. */
  async hasProviderCredentials(provider: SavedProvider): Promise<boolean> {
    const oauth = provider.id === CLAUDE_OFFICIAL_PROVIDER_ID ? hahaOAuthService
      : provider.runtimeKind === 'openai_oauth' ? hahaOpenAIOAuthService
      : provider.runtimeKind === 'grok_oauth' ? hahaGrokOAuthService : undefined
    if (oauth) {
      const tokens = await oauth.loadTokens().catch(() => null)
      return Boolean(tokens?.accessToken && (tokens.expiresAt == null || tokens.expiresAt > Date.now() || tokens.refreshToken))
    }
    // The proxy's placeholder key is not evidence of an upstream login.
    const auth = buildProviderAuthEnv(provider, getPresetDefaultEnv(provider.presetId), false)
    return Object.values(auth).some(value => Boolean(value.trim()))
  }

  async listProviders(options?: { readOnly?: boolean }): Promise<{ providers: SavedProvider[]; activeId: string | null; providerOrder: string[] }> {
    const index = options?.readOnly ? await this.readIndexSnapshot() : await this.readIndex()
    return {
      providers: index.providers,
      activeId: index.activeId,
      providerOrder: index.providerOrder,
    }
  }

  async getProvider(id: string): Promise<SavedProvider> {
    if (isOpenAIOfficialProviderId(id)) {
      return OPENAI_OFFICIAL_PROVIDER
    }
    if (isGrokOfficialProviderId(id)) {
      return GROK_OFFICIAL_PROVIDER
    }

    const index = await this.readIndex()
    const provider = index.providers.find((p) => p.id === id)
    if (!provider) throw ApiError.notFound(`Provider not found: ${id}`)
    return provider
  }

  addProvider(input: CreateProviderInput): Promise<SavedProvider> {
    return this.mutateIndex(() => this.addProviderInTransaction(input))
  }

  private async addProviderInTransaction(input: CreateProviderInput): Promise<SavedProvider> {
    const index = await this.readIndex()

    const provider = buildSavedProvider(input)

    index.providerOrder = appendNewProviderToOrder(index.providerOrder, provider.id, index.providers)
    index.providers.push(provider)
    await this.writeIndex(index)
    return provider
  }

  /**
   * Append several providers in one pass.
   *
   * Bulk imports (cc-switch) read the index once and write it once so a partial
   * failure cannot leave half the batch behind. The persisted shape is identical
   * to addProvider, so no storage migration is involved.
   */
  importProviders(inputs: CreateProviderInput[]): Promise<SavedProvider[]> {
    return this.mutateIndex(() => this.importProvidersInTransaction(inputs))
  }

  private async importProvidersInTransaction(inputs: CreateProviderInput[]): Promise<SavedProvider[]> {
    if (inputs.length === 0) return []

    const index = await this.readIndex()

    const imported: SavedProvider[] = []
    for (const input of inputs) {
      const provider = buildSavedProvider(input)
      index.providerOrder = appendNewProviderToOrder(index.providerOrder, provider.id, index.providers)
      index.providers.push(provider)
      imported.push(provider)
    }

    await this.writeIndex(index)
    return imported
  }

  upsertIntegratedProvider(integrationId: string, authorization: ProviderAuthorization, options?: { activate?: boolean; signal?: AbortSignal }): Promise<SavedProvider> {
    return this.mutateIndex(() => this.upsertIntegratedProviderInTransaction(integrationId, authorization, options))
  }

  private async upsertIntegratedProviderInTransaction(integrationId: string, authorization: ProviderAuthorization, options?: { activate?: boolean; signal?: AbortSignal }): Promise<SavedProvider> {
    options?.signal?.throwIfAborted()
    const integration = this.integrations.get(integrationId)
    if (!integration?.buildAuthorizedProvider) throw ApiError.badRequest('Provider integration does not accept authorization')
    const index = options?.activate === false ? await this.readIndexSnapshot() : await this.readIndex()
    const existingIndex = index.providers.findIndex(provider => provider.presetId === integration.presetId)
    const existing = existingIndex === -1 ? undefined : index.providers[existingIndex]
    const provider: SavedProvider = {
      ...integration.buildAuthorizedProvider(authorization, existing),
      id: existing?.id ?? crypto.randomUUID(),
      presetId: integration.presetId,
    }
    SavedProviderSchema.parse(provider)
    if (existingIndex === -1) {
      index.providerOrder = appendNewProviderToOrder(index.providerOrder, provider.id, index.providers)
      index.providers.push(provider)
    } else {
      index.providers[existingIndex] = provider
    }
    if (options?.activate !== false && integration.activateOnAuthorization) index.activeId = provider.id
    options?.signal?.throwIfAborted()
    await this.writeIndex(index)
    if (options?.activate !== false && index.activeId === provider.id && !integration.saveOnlyOnAuthorization) await this.syncToSettings(provider)
    return provider
  }

  updateProvider(id: string, input: UpdateProviderInput): Promise<SavedProvider> {
    return this.mutateIndex(() => this.updateProviderInTransaction(id, input))
  }

  private async updateProviderInTransaction(id: string, input: UpdateProviderInput): Promise<SavedProvider> {
    const index = await this.readIndex()
    const idx = index.providers.findIndex((p) => p.id === id)
    if (idx === -1) throw ApiError.notFound(`Provider not found: ${id}`)

    const existing = index.providers[idx]
    const imageGeneration = input.imageGeneration
      ? normalizeImageGeneration(input.imageGeneration)
      : input.imageGeneration
    const updated: SavedProvider = {
      ...existing,
      ...(input.name !== undefined && { name: input.name }),
      ...(input.apiKey !== undefined && { apiKey: input.apiKey }),
      ...(input.authStrategy !== undefined && { authStrategy: input.authStrategy }),
      ...(input.baseUrl !== undefined && { baseUrl: input.baseUrl }),
      ...(input.apiFormat !== undefined && { apiFormat: input.apiFormat }),
      ...(input.runtimeKind !== undefined && { runtimeKind: input.runtimeKind }),
      ...(input.models !== undefined && { models: normalizeModelMapping(input.models) }),
      ...(input.modelCatalog !== undefined && input.modelCatalog !== null && { modelCatalog: input.modelCatalog }),
      ...(input.model1mSupport !== undefined && input.model1mSupport !== null && { model1mSupport: input.model1mSupport }),
      ...(typeof input.autoCompactWindow === 'number' && { autoCompactWindow: input.autoCompactWindow }),
      ...(input.modelContextWindows !== undefined && input.modelContextWindows !== null && { modelContextWindows: input.modelContextWindows }),
      ...(input.toolSearchEnabled !== undefined && { toolSearchEnabled: input.toolSearchEnabled }),
      ...(input.disableExperimentalBetas === true && { disableExperimentalBetas: true }),
      ...(imageGeneration !== undefined && imageGeneration !== null && { imageGeneration }),
      ...(input.notes !== undefined && { notes: input.notes }),
    }
    if (input.model1mSupport === null) {
      delete updated.model1mSupport
    }
    if (input.modelCatalog === null) {
      delete updated.modelCatalog
    }
    if (input.autoCompactWindow === null) {
      delete updated.autoCompactWindow
    }
    if (input.modelContextWindows === null) {
      delete updated.modelContextWindows
    }
    if (input.disableExperimentalBetas === false) {
      delete updated.disableExperimentalBetas
    }
    if (imageGeneration === null) {
      delete updated.imageGeneration
    }

    index.providers[idx] = updated
    await this.writeIndex(index)

    if (index.activeId === id) {
      await this.syncToSettings(updated)
    }

    return updated
  }

  deleteProvider(id: string): Promise<void> {
    return this.mutateIndex(() => this.deleteProviderInTransaction(id))
  }

  private async deleteProviderInTransaction(id: string): Promise<void> {
    const index = await this.readIndex()
    const idx = index.providers.findIndex((p) => p.id === id)
    if (idx === -1) throw ApiError.notFound(`Provider not found: ${id}`)

    if (index.activeId === id) {
      throw ApiError.conflict('Cannot delete the active provider. Switch to another provider first.')
    }

    index.providers.splice(idx, 1)
    index.providerOrder = index.providerOrder.filter((providerId) => providerId !== id)
    await this.writeIndex(index)
  }

  /**
   * Reorder providers to match the given display id order.
   *
   * New clients send a full display-order permutation including the built-in
   * official providers. Legacy clients may still send only saved provider ids;
   * in that case the saved providers are reordered inside the current display
   * order without moving the built-in official rows.
   */
  reorderProviders(orderedIds: string[]): Promise<{ providers: SavedProvider[]; providerOrder: string[] }> {
    return this.mutateIndex(() => this.reorderProvidersInTransaction(orderedIds))
  }

  private async reorderProvidersInTransaction(orderedIds: string[]): Promise<{ providers: SavedProvider[]; providerOrder: string[] }> {
    const index = await this.readIndex()

    const currentSavedIds = savedProviderIds(index.providers)
    const isFullDisplayPermutation = isPermutation(orderedIds, fullProviderOrderIds(index.providers))
    const isLegacySavedPermutation = isPermutation(orderedIds, currentSavedIds)

    if (!isFullDisplayPermutation && !isLegacySavedPermutation) {
      throw ApiError.badRequest('orderedIds must be a permutation of existing provider ids and built-in provider ids')
    }

    index.providerOrder = isFullDisplayPermutation
      ? orderedIds
      : mergeSavedOrderIntoDisplayOrder(index.providerOrder, orderedIds)
    index.providers = sortSavedProvidersByOrder(index.providers, index.providerOrder)
    await this.writeIndex(index)

    return {
      providers: index.providers,
      providerOrder: index.providerOrder,
    }
  }

  // --- Activation ---

  activateProvider(id: string): Promise<void> {
    return this.mutateIndex(() => this.activateProviderInTransaction(id))
  }

  private async activateProviderInTransaction(id: string): Promise<void> {
    const index = await this.readIndex()
    const provider = isOpenAIOfficialProviderId(id)
      ? OPENAI_OFFICIAL_PROVIDER
      : isGrokOfficialProviderId(id)
        ? GROK_OFFICIAL_PROVIDER
        : index.providers.find((p) => p.id === id)
    if (!provider) throw ApiError.notFound(`Provider not found: ${id}`)
    if (provider.presetId === 'seasun' && !provider.models.main.trim()) {
      throw ApiError.badRequest('Select a default model before activating this provider')
    }

    index.activeId = id
    await this.writeIndex(index)

    if (provider.runtimeKind === 'openai_oauth' || provider.runtimeKind === 'grok_oauth') {
      await this.syncToSettings(provider)
    } else if (provider.presetId === 'official') {
      await this.clearProviderFromSettings()
    } else {
      await this.syncToSettings(provider)
    }
  }

  activateOfficial(): Promise<void> {
    return this.mutateIndex(() => this.activateOfficialInTransaction())
  }

  private async activateOfficialInTransaction(): Promise<void> {
    const index = await this.readIndex()
    index.activeId = null
    await this.writeIndex(index)
    await this.clearProviderFromSettings()
  }

  // --- Settings sync ---

  private buildManagedEnv(
    provider: SavedProvider,
    options?: { proxyPath?: string },
  ): Record<string, string> {
    return buildProviderManagedEnv(provider, {
      proxyPath: options?.proxyPath,
      serverPort: ProviderService.serverPort,
    })
  }

  async getProviderRuntimeEnv(id: string, resolvedProvider?: SavedProvider): Promise<Record<string, string>> {
    const provider = resolvedProvider ?? await this.getProvider(id)
    return this.buildManagedEnv(provider, {
      proxyPath: `/proxy/providers/${provider.id}`,
    })
  }

  private async syncToSettings(provider: SavedProvider): Promise<void> {
    await this.managedSettingsService.updateSettings((settings) => {
      const existingEnv = (settings.env as Record<string, string>) || {}
      const cleanedEnv = { ...existingEnv }

      for (const key of getManagedEnvKeys()) {
        delete cleanedEnv[key]
      }

      return {
        settings: {
          ...settings,
          env: {
            ...cleanedEnv,
            ...this.buildManagedEnv(provider),
          },
        },
        result: undefined,
      }
    })
  }

  private async clearProviderFromSettings(): Promise<void> {
    await this.managedSettingsService.updateSettings((settings) => {
      const env = { ...((settings.env as Record<string, string>) || {}) }

      for (const key of getManagedEnvKeys()) {
        delete env[key]
      }

      const nextSettings: Record<string, unknown> = {
        ...settings,
      }

      if (Object.keys(env).length === 0) {
        delete nextSettings.env
      } else {
        nextSettings.env = env
      }

      return {
        settings: nextSettings,
        result: undefined,
      }
    })
  }

  // --- Auth status ---

  /**
   * Check whether any usable auth exists:
   *  1. The active cc-haha provider or built-in OAuth provider has auth
   *  2. Claude Official has a desktop-managed OAuth token
   *  3. process.env already has ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN
   *  4. Original ~/.claude/settings.json contains one of those auth variables
   *  5. None of the above → needs setup
   */
  async checkAuthStatus(): Promise<{
    hasAuth: boolean
    source: 'cc-haha-provider' | 'claude-oauth' | 'openai-oauth' | 'grok-oauth' | 'original-settings' | 'env' | 'none'
    activeProvider?: string
  }> {
    // 1–2. Check the selected provider, including Claude Official (activeId=null).
    const index = await this.readIndex()
    if (index.activeId) {
      if (isOpenAIOfficialProviderId(index.activeId)) {
        const tokens = await hahaOpenAIOAuthService.ensureFreshTokens()
        if (tokens?.accessToken && tokens.refreshToken) {
          return {
            hasAuth: true,
            source: 'openai-oauth',
            activeProvider: OPENAI_OFFICIAL_PROVIDER.name,
          }
        }
        return {
          hasAuth: false,
          source: 'none',
          activeProvider: OPENAI_OFFICIAL_PROVIDER.name,
        }
      }
      if (isGrokOfficialProviderId(index.activeId)) {
        const tokens = await hahaGrokOAuthService.ensureFreshTokens()
        if (tokens?.accessToken && tokens.refreshToken) {
          return {
            hasAuth: true,
            source: 'grok-oauth',
            activeProvider: GROK_OFFICIAL_PROVIDER.name,
          }
        }
        return {
          hasAuth: false,
          source: 'none',
          activeProvider: GROK_OFFICIAL_PROVIDER.name,
        }
      }

      const provider = index.providers.find(p => p.id === index.activeId)
      if (provider) {
        const presetDefaultEnv = getPresetDefaultEnv(provider.presetId)
        const needsProxy = provider.apiFormat != null && provider.apiFormat !== 'anthropic'
        const authEnv = buildProviderAuthEnv(provider, presetDefaultEnv, needsProxy)
        if (Object.values(authEnv).some(value => value.length > 0)) {
          return { hasAuth: true, source: 'cc-haha-provider', activeProvider: provider.name }
        }
      }
    } else {
      const tokens = await hahaOAuthService.ensureFreshTokens()
      if (tokens?.accessToken) {
        return {
          hasAuth: true,
          source: 'claude-oauth',
          activeProvider: 'Claude Official',
        }
      }
    }

    // 3. Check process.env (covers .env file + inherited env)
    if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
      return { hasAuth: true, source: 'env' }
    }

    // 4. Check original ~/.claude/settings.json
    try {
      const originalPath = path.join(this.getConfigDir(), 'settings.json')
      const raw = await fs.readFile(originalPath, 'utf-8')
      const settings = JSON.parse(raw) as { env?: Record<string, string> }
      const env = settings.env ?? {}
      if (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY) {
        return { hasAuth: true, source: 'original-settings' }
      }
    } catch {
      // File doesn't exist or invalid
    }

    return { hasAuth: false, source: 'none' }
  }

  // --- Proxy support ---

  async getProviderForProxy(providerId?: string): Promise<{
    id: string
    name: string
    baseUrl: string
    apiKey: string
    apiFormat: ApiFormat
    modelCatalog?: SavedProvider['modelCatalog']
    presetId?: string
  } | null> {
    const id = providerId || (await this.readIndex()).activeId
    if (!id || isOpenAIOfficialProviderId(id) || isGrokOfficialProviderId(id)) return null
    // A missing explicit route is an error. A stale default can be unconfigured.
    const provider = providerId ? await this.getProvider(id) : await this.getProvider(id).catch(() => null)
    if (!provider) return null
    return {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      apiFormat: provider.apiFormat ?? 'anthropic',
      ...(provider.modelCatalog?.some(entry => entry.transport) ? { modelCatalog: provider.modelCatalog, presetId: provider.presetId } : {}),
    }
  }

  async getActiveProviderForProxy(): Promise<{
    baseUrl: string
    apiKey: string
    apiFormat: ApiFormat
  } | null> {
    return this.getProviderForProxy()
  }

  // --- Test ---

  async testProvider(
    id: string,
    overrides?: { modelId?: string },
  ): Promise<ProviderTestResult> {
    const provider = await this.getProvider(id)
    const baseUrl = provider.baseUrl
    const modelId = (overrides?.modelId || provider.models.main).trim()
    if (!modelId) return { connectivity: { success: false, latencyMs: 0, error: 'MODEL_SELECTION_REQUIRED' } }
    const apiFormat = provider.apiFormat ?? 'anthropic'
    const authStrategy = provider.authStrategy ?? getPresetAuthStrategy(provider.presetId)
    const presetDefaultEnv = getPresetDefaultEnv(provider.presetId)
    const apiKey = provider.apiKey
      || presetDefaultEnv.ANTHROPIC_AUTH_TOKEN
      || presetDefaultEnv.ANTHROPIC_API_KEY
      || (authStrategy === 'dual_dummy' ? 'dummy' : '')

    if (!baseUrl || !apiKey) {
      return { connectivity: { success: false, latencyMs: 0, error: 'Missing baseUrl or apiKey' } }
    }
    if (provider.modelCatalog?.some(entry => entry.transport)) {
      const started = Date.now()
      const { providerRuntimeSnapshots } = await import('../proxy/runtimeSnapshots.js')
      const scope = providerRuntimeSnapshots.create(provider)
      try {
        const { handleProxyRequest } = await import('../proxy/handler.js')
        const url = new URL(`http://localhost/proxy/scopes/${scope}/v1/messages`)
        const response = await handleProxyRequest(new Request(url, { method: 'POST', body: JSON.stringify({ model: modelId, max_tokens: 64, messages: [{ role: 'user', content: 'Say ok.' }] }) }), url)
        const body = await response.json().catch(() => null)
        const content = Array.isArray(body?.content) ? body.content : []
        const hasText = content.some((part: { type?: string; text?: string }) => part.type === 'text' && !!part.text)
        // A short connectivity completion can exhaust its budget while reasoning.
        // A valid, terminated model response still proves the request succeeded.
        const hasReasoning = body?.type === 'message' && body.role === 'assistant'
          && (body.stop_reason === 'max_tokens' || body.stop_reason === 'end_turn')
          && content.some((part: { type?: string; thinking?: unknown }) =>
            part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim().length > 0)
        const success = response.ok && (hasText || hasReasoning)
        let error = 'Provider returned no completed text response'
        if (!response.ok) {
          // Only expose the status and explicitly recognised codes, never arbitrary upstream text.
          error = `Provider returned HTTP ${response.status}`
          const message = body?.error?.message
          if (typeof message === 'string') {
            const prefix = `Upstream returned HTTP ${response.status}: `
            if (message.startsWith(prefix)) {
              try {
                const upstream = JSON.parse(message.slice(prefix.length))
                if (upstream?.error?.code === 'no_available_channel') error += ' (no_available_channel)'
              } catch { /* An unparseable response still reports its HTTP status. */ }
            }
          }
        }
        return { connectivity: { success, latencyMs: Date.now() - started, modelUsed: modelId, httpStatus: response.status, ...(!success ? { error } : {}) } }
      } catch {
        return { connectivity: { success: false, latencyMs: Date.now() - started, error: 'Provider connectivity check failed', modelUsed: modelId } }
      } finally { providerRuntimeSnapshots.release(scope) }
    }
    const integration = this.integrations.forPreset(provider.presetId)
    if (integration?.testConnectivity) {
      try {
        const result = await integration.testConnectivity({ baseUrl, apiKey, modelId: normalizeModelStringForAPI(modelId) })
        return {
          connectivity: {
            success: result.success,
            latencyMs: result.latencyMs,
            modelUsed: result.modelUsed,
            httpStatus: result.httpStatus,
            error: result.error?.replaceAll(apiKey, '[redacted]').replaceAll(encodeURIComponent(apiKey), '[redacted]'),
          },
        }
      } catch {
        return { connectivity: { success: false, latencyMs: 0, error: 'Provider connectivity check failed' } }
      }
    }
    return this.testProviderConfig({
      baseUrl,
      apiKey,
      modelId,
      authStrategy,
      apiFormat,
    })
  }

  async testProviderConfig(input: TestProviderInput): Promise<ProviderTestResult> {
    const format: ApiFormat = input.apiFormat ?? 'anthropic'
    const authStrategy = input.authStrategy ?? 'api_key'
    const base = input.baseUrl.replace(/\/+$/, '')
    const modelId = normalizeModelStringForAPI(input.modelId)
    const networkSettings = await loadNetworkSettings()

    // ── Step 1: Basic connectivity ───────────────────────────
    // Directly call the upstream API to verify URL, key, and model.
    const step1 = await this.testConnectivity(base, input.apiKey, modelId, format, authStrategy, networkSettings)

    // If connectivity failed, no point running step 2
    if (!step1.success) {
      return { connectivity: step1 }
    }

    // For native Anthropic format, no proxy pipeline to test
    if (format === 'anthropic') {
      return { connectivity: step1 }
    }

    // ── Step 2: Full proxy pipeline ──────────────────────────
    // Anthropic request → transform → upstream → transform back → validate
    const step2 = await this.testProxyPipeline(base, input.apiKey, modelId, format, networkSettings)

    return { connectivity: step1, proxy: step2 }
  }

  /** Step 1: Direct upstream call to verify connectivity, auth, and model. */
  private async testConnectivity(
    base: string,
    apiKey: string,
    modelId: string,
    format: ApiFormat,
    authStrategy: ProviderAuthStrategy,
    networkSettings: NetworkSettings,
  ): Promise<ProviderTestStepResult> {
    const start = Date.now()
    try {
      const { url, headers, body } = buildDirectTestRequest(base, apiKey, modelId, format, authStrategy)
      const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(networkSettings.aiRequestTimeoutMs),
        ...proxyOptions,
      })

      const latencyMs = Date.now() - start
      const resBody = await response.json().catch(() => null) as Record<string, unknown> | null

      if (!response.ok) {
        let error = `HTTP ${response.status}`
        if (resBody?.error && typeof resBody.error === 'object') {
          error = ((resBody.error as Record<string, unknown>).message as string) || error
        }
        return { success: false, latencyMs, error, modelUsed: modelId, httpStatus: response.status }
      }

      // Validate response structure
      const valid = validateResponseBody(resBody, format)
      if (!valid.ok) {
        return { success: false, latencyMs, error: valid.error, modelUsed: modelId, httpStatus: response.status }
      }

      return { success: true, latencyMs, modelUsed: valid.model || modelId, httpStatus: response.status }
    } catch (err: unknown) {
      const latencyMs = Date.now() - start
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        return { success: false, latencyMs, error: `Request timed out (${Math.round(networkSettings.aiRequestTimeoutMs / 1000)}s)`, modelUsed: modelId }
      }
      return { success: false, latencyMs, error: err instanceof Error ? err.message : String(err), modelUsed: modelId }
    }
  }

  /** Step 2: Full proxy pipeline — Anthropic → transform → upstream → transform back → validate. */
  private async testProxyPipeline(
    base: string,
    apiKey: string,
    modelId: string,
    format: 'openai_chat' | 'openai_responses',
    networkSettings: NetworkSettings,
  ): Promise<ProviderTestStepResult> {
    const start = Date.now()
    try {
      // Build an Anthropic Messages API request (same shape as what CLI sends)
      const anthropicReq: AnthropicRequest = {
        model: modelId,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Say "ok" and nothing else.' }],
      }

      // Transform to OpenAI format
      let upstreamUrl: string
      let transformedBody: unknown
      if (format === 'openai_chat') {
        transformedBody = anthropicToOpenaiChat(anthropicReq)
        upstreamUrl = `${base}/v1/chat/completions`
      } else {
        transformedBody = anthropicToOpenaiResponses(anthropicReq)
        upstreamUrl = `${base}/v1/responses`
      }
      const proxyOptions = getNetworkProxyFetchOptions(networkSettings, upstreamUrl)

      // Call upstream with transformed request
      const response = await fetch(upstreamUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(transformedBody),
        signal: AbortSignal.timeout(networkSettings.aiRequestTimeoutMs),
        ...proxyOptions,
      })

      if (!response.ok) {
        const latencyMs = Date.now() - start
        const errText = await response.text().catch(() => '')
        return { success: false, latencyMs, modelUsed: modelId, httpStatus: response.status,
          error: `Upstream HTTP ${response.status}: ${errText.slice(0, 200)}` }
      }

      // Transform response back to Anthropic format
      const responseBody = await response.json()
      const anthropicRes = format === 'openai_chat'
        ? openaiChatToAnthropic(responseBody, modelId)
        : openaiResponsesToAnthropic(responseBody, modelId)

      const latencyMs = Date.now() - start

      // Validate the final Anthropic response
      if (anthropicRes.type !== 'message' || !Array.isArray(anthropicRes.content)) {
        return { success: false, latencyMs, modelUsed: modelId,
          error: 'Proxy transform produced invalid Anthropic response' }
      }

      return { success: true, latencyMs, modelUsed: anthropicRes.model || modelId, httpStatus: response.status }
    } catch (err: unknown) {
      const latencyMs = Date.now() - start
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        return { success: false, latencyMs, error: `Proxy pipeline timed out (${Math.round(networkSettings.aiRequestTimeoutMs / 1000)}s)`, modelUsed: modelId }
      }
      return { success: false, latencyMs, error: err instanceof Error ? err.message : String(err), modelUsed: modelId }
    }
  }
}

// ─── Helpers ───────────────────────────────────────────────

function buildDirectTestRequest(
  base: string,
  apiKey: string,
  modelId: string,
  format: ApiFormat,
  authStrategy: ProviderAuthStrategy,
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const prompt = 'Say "ok" and nothing else.'

  if (format === 'openai_chat') {
    return {
      url: `${base}/v1/chat/completions`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: { model: modelId, max_tokens: 16, stream: false, messages: [{ role: 'user', content: prompt }] },
    }
  }
  if (format === 'openai_responses') {
    return {
      url: `${base}/v1/responses`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: { model: modelId, max_output_tokens: 16, input: [{ type: 'message', role: 'user', content: prompt }] },
    }
  }
  // anthropic
  return {
    url: `${base}/v1/messages`,
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...buildAnthropicAuthHeaders(apiKey, authStrategy),
    },
    body: { model: modelId, max_tokens: 16, messages: [{ role: 'user', content: prompt }] },
  }
}

function buildAnthropicAuthHeaders(apiKey: string, authStrategy: ProviderAuthStrategy): Record<string, string> {
  switch (authStrategy) {
    case 'api_key':
      return { 'x-api-key': apiKey }
    case 'auth_token':
    case 'auth_token_empty_api_key':
      return { Authorization: `Bearer ${apiKey}` }
    case 'dual_same_token':
      return { 'x-api-key': apiKey, Authorization: `Bearer ${apiKey}` }
    case 'dual_dummy':
      return { 'x-api-key': 'dummy', Authorization: 'Bearer dummy' }
  }
}

function validateResponseBody(
  body: Record<string, unknown> | null,
  format: ApiFormat,
): { ok: true; model?: string } | { ok: false; error: string } {
  if (!body) return { ok: false, error: 'Empty response — not a valid API endpoint' }
  if (body.error && typeof body.error === 'object') {
    return { ok: false, error: ((body.error as Record<string, unknown>).message as string) || 'Error in response body' }
  }

  if (format === 'openai_chat') {
    if (!Array.isArray(body.choices) || body.choices.length === 0) {
      return { ok: false, error: 'Response missing choices — not a valid Chat Completions endpoint' }
    }
    return { ok: true, model: (body.model as string) || undefined }
  }
  if (format === 'openai_responses') {
    if (!Array.isArray(body.output)) {
      return { ok: false, error: 'Response missing output — not a valid Responses API endpoint' }
    }
    return { ok: true, model: (body.model as string) || undefined }
  }
  // anthropic
  if (body.type !== 'message' || !Array.isArray(body.content)) {
    return { ok: false, error: 'Not a valid Anthropic Messages endpoint' }
  }
  return { ok: true, model: (body.model as string) || undefined }
}
