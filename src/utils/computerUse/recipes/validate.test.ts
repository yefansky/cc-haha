import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { validateRecipe } from './validate.js'
import type { RecipeNode, RecipePlan } from './schema.js'

const example = JSON.parse(readFileSync(new URL('./examples/preview-size.v1.json', import.meta.url), 'utf8'))
const copy = () => structuredClone(example)
const goodFinish: RecipeNode = { kind: 'finish', outcome: 'success', verify: [{ target: 'item', field: 'exists', equals: { literal: true } }] }
const child = (): RecipePlan => ({
  inputs: {}, outputs: {},
  targets: { item: { within: { role: 'window', name: 'Example' }, role: 'button', name: 'Open' } },
  entry: 'done', nodes: { done: structuredClone(goodFinish) },
})
const call = (plan: string, next: string) => ({ kind: 'call', plan, args: {}, outputs: {}, next })

describe('semantic checks for portable plans', () => {
  test('rejects inherited names as undeclared nodes, inputs and subplans without throwing', () => {
    const a = copy(); a.root.nodes.start.next = 'toString'
    const b = copy(); b.root.nodes.start = call('valueOf', 'panelOpen')
    const c = copy(); c.root.nodes.checkScale.condition.equals = { input: 'toString' }
    const d = copy(); d.root.targets.scaleOption.name = { input: 'valueOf' }
    for (const input of [a, b, c, d]) expect(validateRecipe(input).ok).toBe(false)
    const result = validateRecipe(b)
    expect(result.ok).toBe(false)
    if (result.ok === false) expect(result.issues).toContainEqual({ path: 'root.nodes.start', message: 'Unknown subplan' })
  })
  test('checks referenced capabilities, including subplans', () => {
    const a = copy(); a.requires = a.requires.filter((x: string) => x !== 'condition.wait')
    const b = copy(); b.root.nodes.wait = { kind: 'observe', next: 'info' }
    b.subplans.helper = child(); b.subplans.helper.nodes.done.verify = []; b.subplans.helper.nodes.done.outcome = 'pause'
    b.subplans.helper.nodes.start = { kind: 'wait', all: [{ target: 'item', field: 'exists', equals: { literal: true } }], timeoutMs: 50, onReady: 'done', onTimeout: 'done', onUnknown: 'done' }
    b.subplans.helper.entry = 'start'
    expect(validateRecipe(b).ok).toBe(true)
    b.requires = b.requires.filter((x: string) => x !== 'condition.wait')
    expect(validateRecipe(a).ok).toBe(false)
    const result = validateRecipe(b)
    expect(result.ok).toBe(false)
    if (result.ok === false) expect(result.issues).toContainEqual({ path: 'requires', message: 'Missing capability condition.wait' })
  })
  test('rejects unknown, cyclic or unreachable control flow and undefined output paths', () => {
    const a = copy(); a.root.nodes.file.next = 'start'
    const b = copy(); b.root.nodes.start.next = 'missing'
    const c = copy(); c.root.nodes.orphan = { kind: 'finish', outcome: 'pause', verify: [] }
    const d = copy(); d.root.nodes.checkScale.whenTrue = 'done'
    for (const input of [a, b, c, d]) expect(validateRecipe(input).ok).toBe(false)
  })
  test('validates subplan mappings, enums and recursion', () => {
    const a = copy(); const nested = child(); nested.inputs = { choice: { type: 'string', enum: ['a'] } }
    a.subplans.helper = nested; a.root.inputs.choice = { type: 'string', enum: ['a', 'b'] }
    a.root.nodes.start = { ...call('helper', 'panelOpen'), args: { choice: { input: 'choice' } } }
    expect(validateRecipe(a).ok).toBe(false)
    a.root.inputs.choice.enum = ['a']; expect(validateRecipe(a).ok).toBe(true)
    a.subplans.helper.nodes.done = call('helper', 'finish'); a.subplans.helper.nodes.finish = { kind: 'finish', outcome: 'pause', verify: [] }
    a.subplans.helper.nodes.done.args = { choice: { input: 'choice' } }
    expect(validateRecipe(a).ok).toBe(false)
  })
  test('counts each child call and every branch against budgets', () => {
    const a = copy(); a.subplans.helper = child()
    a.root.nodes.start = call('helper', 'second'); a.root.nodes.second = call('helper', 'panelOpen')
    const valid = validateRecipe(a); expect(valid.ok).toBe(true)
    if (!valid.ok) return
    a.limits.maxExpandedNodes = valid.cost.nodes - 1
    expect(validateRecipe(a).ok).toBe(false)
    const b = copy(); b.limits.maxActions = 10
    const cost = validateRecipe(b)
    expect(cost.ok).toBe(false)
    if (cost.ok === false) expect(cost.issues).toContainEqual({ path: 'limits.maxActions', message: 'Expanded action budget exceeded' })
  })
  test('independent group is data, not an authority to batch', () => {
    const a = copy(); const click = a.root.nodes.file
    a.root.nodes.file = { kind: 'independentGroup', actions: [{ target: click.target, effect: structuredClone(click.effect) }, { target: 'preview', effect: { target: 'panel', field: 'exists', equals: { literal: true } } }], verify: [structuredClone(click.effect)], next: click.next }
    const result = validateRecipe(a); expect(result.ok).toBe(true)
    if (result.ok) expect(result.cost.actions).toBe(13)
    a.root.nodes.file.actions[1].target = 'file'
    expect(validateRecipe(a).ok).toBe(false)
  })
  test('rejects changed-since references without a dominating action', () => {
    const a = copy(); a.root.nodes.checkScale.condition = { target: 'previewStatus', field: 'value', changedSince: 'preview' }
    expect(validateRecipe(a).ok).toBe(false)
  })
  test('rejects an earliest check beyond its wait or overall budget', () => {
    const a = copy(); a.root.nodes.wait.earliest = { from: 'wait_start', delayMs: a.root.nodes.wait.timeoutMs + 1 }
    expect(validateRecipe(a).ok).toBe(false)
    const b = copy(); b.root.nodes.wait.earliest = { from: 'plan_start', delayMs: b.limits.totalMs + 1 }
    expect(validateRecipe(b).ok).toBe(false)
    const old = copy(); delete old.root.nodes.wait.earliest
    expect(validateRecipe(old).ok).toBe(true)
  })
  test('UTF-8 byte limit and sparse arrays are enforced', () => {
    const a = copy(); a.title = '图'.repeat(100000)
    const b = copy(); b.requires = new Array(2); b.requires[1] = 'controls.read'
    expect(validateRecipe(a).ok).toBe(false); expect(validateRecipe(b).ok).toBe(false)
  })
  test('input changes the locator itself and the postcondition', () => {
    expect(example.root.targets.scaleOption.name).toEqual({ input: 'scale' })
    expect(example.root.nodes.scaleOption.effect.equals).toEqual({ input: 'scale' })
    expect(example.root.inputs.scale.enum).toEqual(['2 倍', '3 倍'])
  })
})
