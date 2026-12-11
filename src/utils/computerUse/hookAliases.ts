import { parseAgentDesktopInput, type AgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import { desktopBatchPosition, isAgentDesktopHelp } from './desktopArguments.js'

const prefix = 'mcp__computer-use__'
const legacyCommands: Readonly<Record<string, string>> = {
  screenshot: 'screenshot', click: 'left_click', 'double-click': 'double_click',
  'triple-click': 'triple_click', 'right-click': 'right_click', type: 'type',
  scroll: 'scroll', press: 'key', hover: 'mouse_move', 'mouse-move': 'mouse_move',
  drag: 'left_click_drag', 'mouse-wheel': 'scroll', launch: 'open_application',
  'clipboard-get': 'read_clipboard', 'clipboard-set': 'write_clipboard',
  'clipboard-clear': 'write_clipboard', wait: 'wait',
}

function clickAlias(button: unknown = 'left', count: unknown = 1): string[] {
  if (button === 'right') return ['right_click']
  if (button === 'middle') return ['middle_click']
  if (button !== 'left') return []
  return [Number(count) === 2 ? 'double_click' : Number(count) === 3 ? 'triple_click' : 'left_click']
}

function cliOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break
    if (args[i] === flag) return args[i + 1]
    if (args[i]?.startsWith(flag + '=')) return args[i]!.slice(flag.length + 1)
  }
  return undefined
}

function aliasesForCommand(command: string, nativeArgs?: Record<string, unknown>): string[] {
  if (command === 'mouse-click') return clickAlias(nativeArgs?.button, nativeArgs?.count)
  const alias = legacyCommands[command]
  return alias ? [alias] : []
}

/** Hook selection only: never use these names to grant tool permissions or rewrite payloads. */
export function computerUseHookAliases(toolName: string, value: unknown): string[] {
  if (toolName !== prefix + 'desktop') return []
  let input: AgentDesktopInput
  try { input = parseAgentDesktopInput(value) } catch { return [] }
  if (isAgentDesktopHelp(input)) return []
  const args = input.args ?? []
  if (input.command !== 'batch') {
    return (input.command === 'mouse-click'
      ? clickAlias(cliOption(args, '--button'), cliOption(args, '--count'))
      : aliasesForCommand(input.command)).map(name => prefix + name)
  }
  // Inspect the same bounded native batch representation used by the runtime.
  // Hooks see the original batch once, not a fabricated per-step tool invocation.
  try {
    const entries: unknown = JSON.parse(args[desktopBatchPosition(args)] ?? '')
    if (!Array.isArray(entries) || entries.length > 100) return []
    const names = new Set<string>(['computer_batch'])
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string' || entry.command === 'batch') return []
      for (const name of aliasesForCommand(entry.command, entry.args)) names.add(name)
    }
    return [...names].map(name => prefix + name)
  } catch { return [] }
}
