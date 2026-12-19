import { buildUnifiedComputerUseTools } from './unifiedProtocol.js'
import { buildFindPlansTool, buildRunPlanTool } from './planTool.js'
import {
  buildComputerUseTools,
  createComputerUseMcpServer,
} from '../../vendor/computer-use-mcp/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { homedir } from 'os'

import { shutdownDatadog } from '../../services/analytics/datadog.js'
import { shutdown1PEventLogging } from '../../services/analytics/firstPartyEventLogger.js'
import { initializeAnalyticsSink } from '../../services/analytics/sink.js'
import { enableConfigs } from '../config.js'
import { logForDebugging } from '../debug.js'
import { filterAppsForDescription } from './appNames.js'
import { getChicagoCoordinateMode } from './gates.js'
import { getComputerUseHostAdapter } from './hostAdapter.js'

import { AGENT_DESKTOP_COMMANDS } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import { isProductDesktopEnabled } from './nativeProductHost.js'

const APP_ENUM_TIMEOUT_MS = 1000

/**
 * Enumerate installed apps, timed. Fails soft — if Spotlight is slow or
 * claude-swift throws, the tool description just omits the list. Resolution
 * happens at call time regardless; the model just doesn't get hints.
 */
async function tryGetInstalledAppNames(): Promise<string[] | undefined> {
  const adapter = getComputerUseHostAdapter()
  const enumP = adapter.executor.listInstalledApps()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutP = new Promise<undefined>(resolve => {
    timer = setTimeout(resolve, APP_ENUM_TIMEOUT_MS, undefined)
  })
  const installed = await Promise.race([enumP, timeoutP])
    .catch(() => undefined)
    .finally(() => clearTimeout(timer))
  if (!installed) {
    // The enumeration continues in the background — swallow late rejections.
    void enumP.catch(() => {})
    logForDebugging(
      `[Computer Use MCP] app enumeration exceeded ${APP_ENUM_TIMEOUT_MS}ms or failed; tool description omits list`,
    )
    return undefined
  }
  return filterAppsForDescription(installed, homedir())
}

/**
 * Construct the in-process server. Delegates to the package's
 * `createComputerUseMcpServer` for the Server object + stub CallTool handler,
 * then REPLACES the ListTools handler with one that includes installed-app
 * names in the `request_access` description (the package's factory doesn't
 * take `installedAppNames`, and Cowork builds its own tool array in
 * serverDef.ts for the same reason).
 *
 * Async so the 1s app-enumeration timeout doesn't block startup — called from
 * an `await import()` in `client.ts` on first CU connection, not `main.tsx`.
 *
 * Real dispatch still goes through `wrapper.tsx`'s `.call()` override; this
 * server exists only to answer ListTools.
 */
export async function createComputerUseMcpServerForCli(): Promise<
  ReturnType<typeof createComputerUseMcpServer>
> {
  const adapter = getComputerUseHostAdapter()
  const coordinateMode = getChicagoCoordinateMode()
  const server = createComputerUseMcpServer(adapter, coordinateMode)

  const installedAppNames = adapter.executor.capabilities.platform === 'win32' ? undefined : await tryGetInstalledAppNames()
  const tools = buildComputerUseTools(
    adapter.executor.capabilities,
    coordinateMode,
    installedAppNames,
  )
  server.setRequestHandler(ListToolsRequestSchema, async () =>
    adapter.isDisabled() ? { tools: [] } : { tools: [
      ...tools.filter(tool => !isProductDesktopEnabled() || tool.name !== 'computer_batch'),
      ...(isProductDesktopEnabled() ? [...buildUnifiedComputerUseTools(), buildRunPlanTool(), buildFindPlansTool()] : []),
      ...(isProductDesktopEnabled() ? [{
        name: 'desktop',
        description: 'Windows native desktop automation. When computer control is enabled, keyboard, mouse and screenshots operate on the current desktop without per-application grants. For predictable sequences use batch in one call; request another observation only when needed to choose the next action. Physical input commands select headed mode by default. Direct clipboard read/write retain their explicit flags. args are native CLI argument strings; use command with --help to inspect exact syntax. Commands: ' + AGENT_DESKTOP_COMMANDS.join(', '),
        inputSchema: { type: 'object' as const, properties: {
          command: { type: 'string', enum: [...AGENT_DESKTOP_COMMANDS] },
          args: { type: 'array', items: { type: 'string' } },
          headed: { type: 'boolean', description: 'Permit physical delivery and focus/cursor side effects. Windows keyboard/mouse commands default to true; other commands use semantic delivery unless explicitly enabled. cursor-overlay controls visual feedback separately.' },
        }, required: ['command'], additionalProperties: false },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      }] : []),
    ] },
  )

  return server
}

/**
 * Subprocess entrypoint for `--computer-use-mcp`. Mirror of
 * `runClaudeInChromeMcpServer` — stdio transport, exit on stdin close,
 * flush analytics before exit.
 */
export async function runComputerUseMcpServer(): Promise<void> {
  enableConfigs()
  initializeAnalyticsSink()

  const server = await createComputerUseMcpServerForCli()
  const transport = new StdioServerTransport()

  let exiting = false
  const shutdownAndExit = async (): Promise<void> => {
    if (exiting) return
    exiting = true
    await Promise.all([shutdown1PEventLogging(), shutdownDatadog()])
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(0)
  }
  process.stdin.on('end', () => void shutdownAndExit())
  process.stdin.on('error', () => void shutdownAndExit())

  logForDebugging('[Computer Use MCP] Starting MCP server')
  await server.connect(transport)
  logForDebugging('[Computer Use MCP] MCP server started')
}
