import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  buildUnifiedComputerUseTools,
  isUnifiedToolName,
  parseUnifiedToolInput,
  type UnifiedToolName,
} from '../../utils/computerUse/unifiedProtocol.js'
import { COMPUTER_USE_SKILL_PROMPT } from './computerUseContent.js'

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

test('the product rules teach all published tools using examples accepted by the actual schema', () => {
  const tools = buildUnifiedComputerUseTools()
  expect(tools).toHaveLength(11)
  for (const tool of tools) expect(COMPUTER_USE_SKILL_PROMPT).toContain(tool.name)

  const examples = [...COMPUTER_USE_SKILL_PROMPT.matchAll(/```json\s*([\s\S]*?)```/g)]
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
