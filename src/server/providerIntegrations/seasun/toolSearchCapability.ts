import type { SavedProvider } from '../../types/provider.js'
import { HOST_TOOL_SEARCH_MODEL } from '../../../utils/managedEnvConstants.js'
import { SEASUN_DIRECT_GATEWAY, seasunModelEndpoint } from './protocol.js'

type ToolSearchProvider = Pick<SavedProvider, 'presetId' | 'baseUrl' | 'apiFormat' | 'modelCatalog' | 'toolSearchEnabled' | 'disableExperimentalBetas'>

// A declared Anthropic transport alone does not establish tool-search support.
export function isSeasunToolSearchCapable(provider: ToolSearchProvider, model: string): boolean {
  if (provider.presetId !== 'seasun' || provider.baseUrl !== SEASUN_DIRECT_GATEWAY || provider.apiFormat !== 'openai_responses' ||
      provider.toolSearchEnabled === false || provider.disableExperimentalBetas === true ||
      model !== HOST_TOOL_SEARCH_MODEL) return false
  const transport = provider.modelCatalog?.find(entry => entry.id === model)?.transport
  return transport?.apiFormat === 'anthropic' && transport.endpoint === seasunModelEndpoint(SEASUN_DIRECT_GATEWAY, 'anthropic')
}
