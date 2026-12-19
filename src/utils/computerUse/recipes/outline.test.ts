import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { outlineExperienceHint, outlineRecipe } from './outline.js'

const sample = () => JSON.parse(readFileSync(new URL('./examples/preview-size.v1.json', import.meta.url), 'utf8'))

describe('redacted on-demand plan outline', () => {
  test('shows logical branches and waits without exposing names or literal values', () => {
    const plan = sample(); plan.title = 'PRIVATE_TITLE'; plan.root.targets.file.name = 'PRIVATE_NAME'; plan.root.targets.file.automationId = 'trusted_id'
    const branch = outlineRecipe(plan, { nodeId: 'panelOpen', allowedStableIds: ['trusted_id'] })
    expect(branch).toMatchObject({ ok: true, items: [{ id: 'panelOpen', kind: 'branch', whenTrue: 'checkCanvas', whenFalse: 'file' }] })
    const target = outlineRecipe(plan, { nodeId: 'file', allowedStableIds: ['trusted_id'] })
    expect(JSON.stringify(target)).toContain('trusted_id')
    expect(JSON.stringify(target)).not.toContain('PRIVATE_NAME')
    expect(JSON.stringify(target)).not.toContain('PRIVATE_TITLE')
    expect(JSON.stringify(outlineRecipe(plan, { nodeId: 'file' }))).not.toContain('trusted_id')
    expect(JSON.stringify(outlineRecipe(plan, { nodeId: 'wait' }))).toContain('timeoutMs')
  })
  test('bounds page size and marks truncation without leaking arbitrary literal values', () => {
    const plan = sample(); plan.root.nodes.checkScale.condition.equals = { literal: 'PRIVATE_VALUE' }
    const result = outlineRecipe(plan, { limit: 2, maxBytes: 1024 })
    expect(result).toMatchObject({ ok: true, truncated: true })
    if (result.ok) { expect(result.nextOffset).toBe(result.items.length); expect(result.items.length).toBeLessThanOrEqual(2) }
    expect(JSON.stringify(outlineRecipe(plan, { nodeId: 'checkScale' }))).not.toContain('PRIVATE_VALUE')
    expect(outlineRecipe(plan, { nodeId: 'absent' })).toEqual({ ok: false, error: 'plan_or_node_not_found' })
  })
  test('single experience only suggests an existing branch when identity and layout match', () => {
    const plan = sample()
    const experience = { formatVersion: 1, kind: 'experience', id: 'hint', revision: 1, appliesTo: { app: plan.appliesTo.app, treeId: plan.id, treeRevision: plan.revision, nodeId: 'checkMore' }, when: { toolbarLayout: 'collapsed' }, preferExistingBranch: 'more', reason: 'PRIVATE_REASON' }
    expect(outlineExperienceHint(plan, experience, 'collapsed')).toMatchObject({ matches: true, suggestedBranch: 'more', authority: 'hint_only' })
    expect(outlineExperienceHint(plan, experience, 'expanded')).toMatchObject({ matches: false, reason: 'layout_mismatch' })
    expect(outlineExperienceHint(plan, { ...experience, preferExistingBranch: 'notThere' }, 'collapsed')).toMatchObject({ matches: false, reason: 'existing_branch_not_found' })
    expect(JSON.stringify(outlineExperienceHint(plan, experience, 'collapsed'))).not.toContain('PRIVATE_REASON')
  })
  test('last-page UTF-8 byte limit and reserved root identifier are unambiguous', () => {
    const plan = sample()
    for (let i = 0; i < 16; i++) plan.root.inputs[`in${i}_${'x'.repeat(40)}`] = { type: 'string', enum: ['PRIVATE_ENUM'] }
    plan.root.targets.file.automationId = '已授权标识'
    plan.subplans.helper = { inputs: {}, outputs: {}, targets: {}, entry: 'done', nodes: { done: { kind: 'finish', outcome: 'pause', verify: [] } } }
    const result = outlineRecipe(plan, { nodeId: 'file', maxBytes: 16384, allowedStableIds: ['已授权标识'] })
    expect(result.ok).toBe(true)
    const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength
    expect(bytes).toBeGreaterThan(1024)
    expect(outlineRecipe(plan, { nodeId: 'file', maxBytes: bytes, allowedStableIds: ['已授权标识'] }).ok).toBe(true)
    expect(outlineRecipe(plan, { nodeId: 'file', maxBytes: bytes - 1, allowedStableIds: ['已授权标识'] }).ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('PRIVATE_ENUM')
    expect(outlineRecipe(plan, { subplanId: 'helper' })).toMatchObject({ ok: true, planScope: 'subplan', entry: 'done' })
    expect(outlineRecipe(plan)).toMatchObject({ ok: true, planScope: 'root' })
    plan.subplans.root = structuredClone(plan.subplans.helper)
    expect(outlineRecipe(plan, { subplanId: 'root' })).toEqual({ ok: false, error: 'invalid_plan' })
  })
})
