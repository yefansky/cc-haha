import { describe, expect, test } from 'bun:test'
import { FILE_CHANGE_TRACKING_INSTRUCTION as instruction } from '../../constants/fileChangeTracking.js'
import { deduplicateTrackingInstructions } from './trackingInstructionDedup.js'

const initial = () => [
  { name: 'Bash', description: `bash\n${instruction}\nend`, input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } },
  { name: 'PowerShell', description: `ps\n${instruction}\nend`, input_schema: { type: 'object' }, strict: true },
  { name: 'TrackFileChanges', description: 'tracking', input_schema: { type: 'object' } },
]
const identity = () => [{ name: 'Bash' }, { name: 'PowerShell' }, { name: 'TrackFileChanges' }]
const settings = () => ({ enabled: true, deferred: new Set<string>(), denied: new Set<string>() })

describe('experimental tracking schema deduplication', () => {
  test('off preserves object identity and exact serialized bytes', () => {
    const schemas = initial(), tools = identity(), before = JSON.stringify(schemas)
    const after = deduplicateTrackingInstructions(schemas, tools, { ...settings(), enabled: false })
    expect(after).toBe(schemas)
    expect(JSON.stringify(after)).toBe(before)
  })

  test('on copies only PowerShell while preserving complete Bash and all schema fields', () => {
    const schemas = initial(), before = JSON.stringify(schemas), result = deduplicateTrackingInstructions(schemas, identity(), settings())
    expect(result).not.toBe(schemas)
    expect(result[0]).toBe(schemas[0]); expect(result[2]).toBe(schemas[2]); expect(result[1]).not.toBe(schemas[1])
    expect(result[0]!.description).toContain(instruction)
    expect(result[1]!.description).not.toContain(instruction)
    expect(result[1]!.description).toContain('Bash tool description')
    expect(result[1]!.input_schema).toBe(schemas[1]!.input_schema)
    expect(result[1]!.strict).toBe(true)
    expect(JSON.stringify(schemas)).toBe(before)
    expect(JSON.stringify(result).length).toBeLessThan(before.length)
  })

  for (const missing of ['Bash', 'PowerShell', 'TrackFileChanges']) {
    test(`missing ${missing} falls back unchanged`, () => {
      const tools = identity().filter(t => t.name !== missing), schemas = initial().filter(s => s.name !== missing)
      expect(deduplicateTrackingInstructions(schemas, tools, settings())).toBe(schemas)
    })
    for (const reason of ['deferred', 'denied'] as const) {
      test(`${reason} ${missing} falls back unchanged`, () => {
        const schemas = initial(), opts = settings(); opts[reason].add(missing)
        expect(deduplicateTrackingInstructions(schemas, identity(), opts)).toBe(schemas)
      })
    }
  }

  test('fallback for schema mismatch, deferred flag, changed descriptions, and MCP impostors', () => {
    for (const mutate of [
      (schemas: any[], tools: any[]) => { schemas[0].name = 'Other' },
      (schemas: any[], tools: any[]) => { schemas[0].defer_loading = true },
      (schemas: any[], tools: any[]) => { schemas[1].defer_loading = true },
      (schemas: any[], tools: any[]) => { schemas[2].defer_loading = true },
      (schemas: any[], tools: any[]) => { schemas[0].description = 'different' },
      (schemas: any[], tools: any[]) => { schemas[1].description += instruction },
      (schemas: any[], tools: any[]) => { tools[0].isMcp = true },
      (schemas: any[], tools: any[]) => { tools[1].mcpInfo = {} },
      (schemas: any[], tools: any[]) => { tools.push({ name: 'Bash' }); schemas.push({ name: 'Bash' }) },
      (schemas: any[], tools: any[]) => { tools.pop() },
    ]) {
      const schemas = initial(), tools = identity(); mutate(schemas, tools)
      const before = JSON.stringify(schemas)
      expect(deduplicateTrackingInstructions(schemas, tools, settings())).toBe(schemas)
      expect(JSON.stringify(schemas)).toBe(before)
    }
  })

  test('alternating requests never leak changes through shared schema references', () => {
    const shared = initial(), bytes = JSON.stringify(shared)
    const first = deduplicateTrackingInstructions(shared, identity(), settings())
    const next = deduplicateTrackingInstructions(shared, identity(), { ...settings(), denied: new Set(['Bash']) })
    const off = deduplicateTrackingInstructions(shared, identity(), { ...settings(), enabled: false })
    expect(first[1]!.description).not.toContain(instruction)
    expect(next).toBe(shared); expect(off).toBe(shared); expect(JSON.stringify(shared)).toBe(bytes)
  })
})

 test('uses real tool schema prompts without mutating cached schema objects', async () => {
  const { getEmptyToolPermissionContext } = await import('../../Tool.js')
  const { toolToAPISchema } = await import('../../utils/api.js')
  const { BashTool } = await import('../../tools/BashTool/BashTool.js')
  const { PowerShellTool } = await import('../../tools/PowerShellTool/PowerShellTool.js')
  const { TrackFileChangesTool } = await import('../../tools/TrackFileChangesTool/TrackFileChangesTool.js')
  const tools = [BashTool, PowerShellTool, TrackFileChangesTool]
  const schemas = await Promise.all(tools.map(tool => toolToAPISchema(tool, {
    getToolPermissionContext: async () => getEmptyToolPermissionContext(), tools, agents: [],
    cacheControl: { type: 'ephemeral' },
  })))
  const original = JSON.stringify(schemas)
  const off = deduplicateTrackingInstructions(schemas, tools, { ...settings(), enabled: false })
  expect(off).toBe(schemas); expect(JSON.stringify(off)).toBe(original)
  const on = deduplicateTrackingInstructions(schemas, tools, settings())
  expect(on).not.toBe(schemas)
  expect(JSON.stringify(schemas)).toBe(original)
  const bash = on.find(s => 'name' in s && s.name === 'Bash') as { description?: string }
  const powershell = on.find(s => 'name' in s && s.name === 'PowerShell') as { description?: string, cache_control?: unknown }
  expect(bash.description).toContain(instruction)
  expect(powershell.description).not.toContain(instruction)
  expect(powershell.cache_control).toEqual({ type: 'ephemeral' })
  expect(JSON.stringify(on).length).toBeLessThan(original.length)
 }, 30000)

test('fresh permission rules are resolved for every request and deny reverts to full schema', async () => {
  const { getEmptyToolPermissionContext } = await import('../../Tool.js')
  const { getDenyRuleForTool } = await import('../../utils/permissions/permissions.js')
  const schemas = initial(), tools = identity()
  let permission = getEmptyToolPermissionContext()
  const denied = () => new Set(tools.filter(tool => getDenyRuleForTool(permission, tool)).map(tool => tool.name))
  expect(deduplicateTrackingInstructions(schemas, tools, { ...settings(), denied: denied() })).not.toBe(schemas)
  permission = { ...permission, alwaysDenyRules: { session: ['Bash'] } }
  expect(denied().has('Bash')).toBe(true)
  expect(deduplicateTrackingInstructions(schemas, tools, { ...settings(), denied: denied() })).toBe(schemas)
})
