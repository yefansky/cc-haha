import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  buildUnifiedComputerUseTools,
  isUnifiedToolName,
  parseUnifiedToolInput,
  type UnifiedToolName,
} from '../../utils/computerUse/unifiedProtocol.js'
import { COMPUTER_USE_SKILL_PROMPT } from './computerUseContent.js'
import { recipeSchema } from '../../utils/computerUse/recipes/schema.js'
import { validateRecipe } from '../../utils/computerUse/recipes/validate.js'
import { buildFindPlansTool, buildRunPlanTool, findPlansInputSchema, runPlanInputSchema } from '../../utils/computerUse/planTool.js'

test('rules distinguish accepted execution from effects and place one observation before a dependent submit', () => {
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('ok and completed describe execution/delivery')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('end the batch before that submit')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('reuse an existing scoped control-value verification')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('observe once at this decision boundary')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('A physical postcondition_mismatch may reflect normalization')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('Do not automatically resend unknown or partial text')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('not a screenshot or value read after every action')
  const descriptions = buildUnifiedComputerUseTools().filter(tool => ['computer_type', 'computer_batch'].includes(tool.name))
  for (const tool of descriptions) expect(tool.description).toContain('not application/task completion')
})

test('optional saved-plan guidance matches the actual tool contracts and grants no path or mixed source', () => {
  for (const tool of [buildFindPlansTool(), buildRunPlanTool()]) expect(COMPUTER_USE_SKILL_PROMPT).toContain(tool.name)
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('not an instruction or permission')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('is not automatically replayed')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('is evidence to inspect, not an automatic stop or automatic retry')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('another authorized route for observation, diagnosis, focus recovery or a retry')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('before repeating an uncertain click, type, submit, delete')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('kind controls and the explicitly chosen window_id')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('A screenshot alone does not bind it for a plan')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('prefer computer_batch when its existing guards permit it')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('independently verify each required effect and final goal')
  expect(COMPUTER_USE_SKILL_PROMPT).toContain('requiring fresh observations, dependencies, branches or waits')
  expect(findPlansInputSchema.safeParse({ app: 'Fixture', intent: 'preview' }).success).toBe(true)
  expect(findPlansInputSchema.safeParse({ path: 'C:\\private' }).success).toBe(false)
  const within = { role: 'group', name: 'Panel' }, target = { role: 'text', name: 'Result' }
  const base = { window_id: 'w-1', inputs: {}, allowed_targets: [], allowed_outputs: [], batch_groups: [], goals: [{ within, target, field: 'value', equals: 'ready' }] }
  for (const source of [{ recipe: {} }, { plan_handle: 'handle' }, { use_selected: true }]) expect(runPlanInputSchema.safeParse({ ...base, ...source }).success).toBe(true)
  expect(runPlanInputSchema.safeParse({ ...base, recipe: {}, use_selected: true }).success).toBe(false)
})

test('model-visible plan example is a bounded valid plan and rejects unsafe changes', () => {
  const blocks = [...COMPUTER_USE_SKILL_PROMPT.matchAll(/```plan-example\s*([\s\S]*?)```/g)]
  expect(blocks).toHaveLength(1)
  const recipe = JSON.parse(blocks[0]![1]!)
  expect(recipeSchema.safeParse(recipe).success).toBe(true)
  const checked = validateRecipe(recipe)
  expect(checked.ok).toBe(true)
  if (checked.ok) expect(checked.cost.actions).toBe(2)
  expect(recipe.root.nodes.check.whenTrue).toBe('checkOption')
  expect(recipe.root.nodes.checkOption.whenTrue).toBe('wait')
  expect(recipe.root.nodes.checkOption.whenUnknown).toBe('pause')
  expect(recipe.root.nodes.check.whenUnknown).toBe('pause')
  expect(recipe.root.nodes.wait.onTimeout).toBe('pause')
  const loop = structuredClone(recipe); loop.root.nodes.choose.next = 'check'
  expect(validateRecipe(loop).ok).toBe(false)
  const noCapability = structuredClone(recipe); noCapability.requires = ['controls.observe']
  expect(validateRecipe(noCapability).ok).toBe(false)
  const forged = structuredClone(recipe); forged.authorized = true
  expect(validateRecipe(forged).ok).toBe(false)
})

test('the product rules teach all published tools using examples accepted by the actual schema', () => {
  const tools = buildUnifiedComputerUseTools()
  expect(tools).toHaveLength(11)
  for (const tool of tools) expect(COMPUTER_USE_SKILL_PROMPT).toContain(tool.name)

  const examples = [...COMPUTER_USE_SKILL_PROMPT.matchAll(/```json[ \t]*\r?\n([\s\S]*?)```/g)]
    .map(match => JSON.parse(match[1]!))
  expect(examples.length).toBeGreaterThanOrEqual(11)
  const covered = new Set<string>()
  for (const example of examples) {
    expect(isUnifiedToolName(example.tool)).toBe(true)
    if (!isUnifiedToolName(example.tool)) throw new Error('Unpublished tool in skill example')
    expect(() => parseUnifiedToolInput(example.tool, example.input)).not.toThrow()
    covered.add(example.tool)
  }
  expect([...covered].sort()).toEqual(tools.map(tool => tool.name).sort())
})

type CallExample = { tool: UnifiedToolName; input: unknown }
const scenarios = JSON.parse(readFileSync(new URL('./computerUseScenarios.json', import.meta.url), 'utf8')) as {
  purpose: string
  evaluation: { expected_is_not_model_input: boolean; not_evidence_of_model_compliance: boolean }
  cases: { id: string; input: unknown; expected_next: {
    decision: string; calls: CallExample[]; after_success?: CallExample[]; after_release_confirmed?: CallExample[]
  }; forbidden: string[] }[]
}

test('synthetic decision fixtures reference published schemas without executing a model or policy simulator', () => {
  expect(scenarios.purpose).toBe('offline_decision_evaluation_only')
  expect(scenarios.evaluation.expected_is_not_model_input).toBe(true)
  expect(scenarios.evaluation.not_evidence_of_model_compliance).toBe(true)
  expect(new Set(scenarios.cases.map(item => item.id)).size).toBe(scenarios.cases.length)
  expect(scenarios.cases.length).toBeGreaterThanOrEqual(15)
  for (const scenario of scenarios.cases) {
    expect(scenario.input).toBeDefined()
    expect(scenario.expected_next.decision.length).toBeGreaterThan(0)
    expect(scenario.forbidden.length).toBeGreaterThan(0)
    for (const call of [
      ...scenario.expected_next.calls,
      ...(scenario.expected_next.after_success ?? []),
      ...(scenario.expected_next.after_release_confirmed ?? []),
    ]) {
      expect(isUnifiedToolName(call.tool)).toBe(true)
      expect(() => parseUnifiedToolInput(call.tool, call.input)).not.toThrow()
    }
  }
})

test('examples cannot add invented wait flags, mix desktop scope with an app target, or weaken edit constraints', () => {
  const invalid: CallExample[] = [
    { tool: 'computer_wait', input: { text: 'Ready', timeout_ms: 10000, interval_ms: 500 } },
    { tool: 'computer_wait', input: { ms: 500, timeout_ms: 10000 } },
    { tool: 'computer_observe', input: { kind: 'screenshot', scope: 'desktop', window_id: 'old-window' } },
    { tool: 'computer_observe', input: { kind: 'controls', app: 'OwnedFixture' } },
    { tool: 'computer_key', input: { keys: 'Shift', hold_ms: 50, window_id: 'window-1' } },
    { tool: 'computer_type', input: { text: 'replacement', mode: 'replace' } },
    { tool: 'computer_clipboard', input: { action: 'read', text: 'unexpected' } },
    { tool: 'computer_batch', input: { steps: [{ action: 'click', coordinate: [1, 2] }] } },
  ]
  for (const call of invalid) expect(() => parseUnifiedToolInput(call.tool, call.input)).toThrow()
})
