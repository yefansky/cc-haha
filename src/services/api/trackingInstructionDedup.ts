import { FILE_CHANGE_TRACKING_INSTRUCTION } from '../../constants/fileChangeTracking.js'

type Schema = { name: string; description?: string; defer_loading?: boolean }
type ToolIdentity = { name: string; isMcp?: boolean; mcpInfo?: unknown }

/** Request-local overlay only; never mutate the per-session schema cache. */
export function deduplicateTrackingInstructions<T extends object>(
  schemas: T[],
  tools: readonly ToolIdentity[],
  options: { enabled: boolean; deferred: ReadonlySet<string>; denied: ReadonlySet<string> },
): T[] {
  if (!options.enabled || schemas.length !== tools.length) return schemas
  const required = ['Bash', 'PowerShell', 'TrackFileChanges'] as const
  for (const name of required) {
    const indexes = tools.flatMap((tool, index) => tool.name === name ? [index] : [])
    if (indexes.length !== 1 || options.deferred.has(name) || options.denied.has(name)) return schemas
    const i = indexes[0]!
    const tool = tools[i]!
    const schema = schemas[i] as Partial<Schema> | undefined
    if (tool.isMcp || tool.mcpInfo || schema?.name !== name || schema.defer_loading === true) return schemas
  }
  const bash = schemas[tools.findIndex(tool => tool.name === 'Bash')] as Schema
  const psIndex = tools.findIndex(tool => tool.name === 'PowerShell')
  const ps = schemas[psIndex] as Schema
  const instruction = FILE_CHANGE_TRACKING_INSTRUCTION
  const once = (text: unknown): text is string =>
    typeof text === 'string' && text.split(instruction).length === 2
  if (!once(bash.description) || !once(ps.description)) return schemas

  const result = schemas.slice()
  result[psIndex] = {
    ...schemas[psIndex]!,
    description: ps.description.replace(instruction,
      'For file change tracking, follow the complete shared tracking instructions in the Bash tool description. They also apply to PowerShell.'),
  } as T
  return result
}
