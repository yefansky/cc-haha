import type { ProviderIntegration } from '../types.js'
import { SEASUN_GATEWAY, SEASUN_DIRECT_GATEWAY, seasunModelEndpoint } from './protocol.js'

export const seasunIntegration: ProviderIntegration = {
  id: 'seasun', presetId: 'seasun', activateOnAuthorization: false, saveOnlyOnAuthorization: true,
  fetchModelCatalog: async (provider, options) => (await import('./credentials.js')).refreshSeasunModelCatalog(provider, options),
  validateTransport(transport) {
    if (![SEASUN_GATEWAY, SEASUN_DIRECT_GATEWAY].some(baseUrl => transport.endpoint === seasunModelEndpoint(baseUrl, transport.apiFormat))) throw new Error('Invalid Seasun model endpoint')
  },
  auth: {
    requiresDesktopCapability: true,
    start: async () => (await import('./auth.js')).seasunAuthService.start(),
    status: async () => (await import('./auth.js')).seasunAuthService.status(),
    complete: async input => (await import('./auth.js')).seasunAuthService.complete(input),
    cancel: async input => (await import('./auth.js')).seasunAuthService.cancel(input),
  },
  buildAuthorizedProvider(authorization, existing) {
    const catalog = authorization.modelCatalog ?? []
    const baseUrl = authorization.baseUrl || SEASUN_GATEWAY
    // A directory entry does not prove this identity can call that model.
    // Keep an explicit existing choice, including one that may need reselection.
    const models = existing?.models ?? { main: '', haiku: '', sonnet: '', opus: '' }
    if (![SEASUN_GATEWAY, SEASUN_DIRECT_GATEWAY].includes(baseUrl)) throw new Error('Invalid Seasun provider endpoint')
    if (catalog.some(model => model.transport && model.transport.endpoint !== seasunModelEndpoint(baseUrl, model.transport.apiFormat))) throw new Error('Seasun model route does not match provider authorization')
    return { ...existing, name: 'Seasun Token Hub', apiKey: authorization.apiKey, baseUrl,
      authStrategy: 'api_key', apiFormat: 'openai_responses', runtimeKind: 'anthropic_compatible',
      models, modelCatalog: catalog,
    }
  },
}
