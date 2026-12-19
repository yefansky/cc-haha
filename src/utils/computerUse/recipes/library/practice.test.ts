import { describe, expect, test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { createPracticeMemory, type PracticePolicy } from './practice.js'
import { outlineRecipe } from '../outline.js'
import { runPlan, type PlanHost } from '../runtime.js'
import type { Recipe } from '../schema.js'
import { readIndex, updateIndex } from './io.js'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'

const plan: Recipe = { formatVersion: 1, id: 'practice', revision: 1, title: 'PRIVATE_TITLE', appliesTo: { app: 'app', page: 'page' }, requires: ['controls.observe', 'controls.click', 'controls.read'], limits: { maxExpandedNodes: 20, maxActions: 4, totalMs: 1000 }, subplans: {}, root: { inputs: {}, outputs: {}, targets: { button: { within: { role: 'window', name: 'PRIVATE_WINDOW' }, role: 'button', name: 'PRIVATE_BUTTON' } }, entry: 'check', nodes: {
  check: { kind: 'branch', condition: { target: 'button', field: 'value', equals: { literal: 'PRIVATE_DONE' } }, whenTrue: 'done', whenFalse: 'click', whenUnknown: 'pause' },
  click: { kind: 'click', target: 'button', effect: { target: 'button', field: 'value', equals: { literal: 'PRIVATE_DONE' } }, next: 'done' },
  done: { kind: 'finish', outcome: 'success', verify: [{ target: 'button', field: 'value', equals: { literal: 'PRIVATE_DONE' } }] },
  pause: { kind: 'finish', outcome: 'pause', verify: [] },
} } }
const scope = { app: 'app', intent: 'preview', version: 'v1', layout: 'layout', planDigest: 'a'.repeat(64) }
const policy = (): PracticePolicy => ({ enabled: true, registered: true, nonTemporary: true, scope, planId: 'practice', nodeIds: ['check', 'click', 'done', 'pause'], parentByTarget: { button: 'logical_parent' }, deadline: performance.now() + 1000, now: () => performance.now(), isCurrent: async () => true })

async function report(protectedMode = false) {
  let value = 'PRIVATE_START'
  const host: PlanHost = { windowId: 'w', signal: new AbortController().signal, now: () => performance.now(), sleep: async () => {},
    observe: async () => ({ kind: 'observed', observation: { observationId: 'o', windowId: 'w', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 1, tree: { role: 'window', name: 'PRIVATE_WINDOW', sensitive: protectedMode, children: [{ role: 'button', name: 'PRIVATE_BUTTON', value, ref_id: '@s:e1', native_id: { kind: 'automation_id', value: 'button' } }] } } } }),
    permitTarget: () => true, assessTarget: async () => 'actionable', canBatch: () => false,
    guardedCall: async () => { value = 'PRIVATE_DONE'; return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }, verifyGoal: async () => true }
  return runPlan(plan, {}, host)
}

describe('private normal-path memory', () => {
  test('records only approved logical IDs, stays separate from plan generation and overlays history', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'practice-test-'))
    try {
      const memory = createPracticeMemory({ root: path.join(root, 'practice') })
      const run = await report(); expect(run.outcome).toBe('success')
      await memory.setEnabled(true, 0)
      expect(await memory.record(plan, run, policy(), 1)).toEqual({ status: 'recorded' })
      expect((await readIndex(path.join(root, 'plan-library'))).generation).toBe(0)
      const reopened = createPracticeMemory({ root: path.join(root, 'practice') })
      const found = await reopened.query(scope)
      expect(found.entries).toHaveLength(1); expect(found.entries[0]?.terminal).toBe('verified')
      expect(found.entries[0]?.events.map(event => event.kind)).toEqual(['branch', 'action'])
      expect(found.entries[0]?.events[1]).toMatchObject({ expectedNextId: 'done', observedNextId: 'done' })
      expect(JSON.stringify(found)).not.toContain('PRIVATE_')
      expect(JSON.stringify(found)).not.toContain(run.runId)
      const overlay = outlineRecipe(plan, { nodeId: 'click', history: { scope, lessons: found.entries } })
      expect(overlay).toMatchObject({ items: [{ id: 'click', history: { current: 'not_checked', verifiedEffects: 1, verifiedRuns: 1 } }] })
      expect((await reopened.query({ ...scope, layout: 'other' })).entries).toHaveLength(0)
      const failed = { ...run, outcome: 'pause' as const, reason: 'delivery_unconfirmed', trace: run.trace.filter(event => event.stack[0] !== 'root:done'), receipts: run.receipts.map(receipt => ({ ...receipt, delivery: 'unknown' as const, effect: 'not_verified' as const })) }
      expect((await reopened.record(plan, failed, policy(), 2)).status).toBe('recorded')
      const last = (await reopened.query(scope)).entries[1]!
      expect(last.terminal).toBe('unconfirmed')
      expect(last.events.at(-1)).toMatchObject({ result: 'unknown', expectedNextId: 'done' })
      expect(last.events.at(-1)?.observedNextId).toBeUndefined()
      expect((await reopened.clear(scope, 3)).removed).toBe(2)
      expect((await reopened.record(plan, run, policy(), 3)).status).toBe('unknown')
      expect((await reopened.query(scope)).entries).toHaveLength(0)
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('verified action in a failed run does not become a successful historical effect', () => {
    const failedLesson = { scope, planId: 'practice', terminal: 'failed' as const, events: [{ nodeId: 'click', kind: 'action' as const, result: 'verified' as const }] }
    const overlay = outlineRecipe(plan, { nodeId: 'click', history: { scope, lessons: [failedLesson] } })
    expect(overlay).toMatchObject({ items: [{ history: { verifiedRuns: 0, verifiedEffects: 0, current: 'not_checked' } }] })
  })
  test('failure observations require separate consent, aggregate only approved IDs, and clear with the scope', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'practice-test-'))
    try {
      const memory = createPracticeMemory({ root })
      await memory.setEnabled(true, 0)
      expect((await memory.recordFailure(plan, 'click', policy(), 1)).status).toBe('not_saved')
      const enabled = () => ({ ...policy(), recordFailures: true })
      expect((await memory.recordFailure(plan, 'check', enabled(), 1)).status).toBe('not_saved')
      expect((await memory.recordFailure(plan, 'click', { ...enabled(), nodeIds: ['done'] }, 1)).status).toBe('not_saved')
      expect((await memory.recordFailure(plan, 'click', { ...enabled(), isCurrent: async () => false }, 1)).status).not.toBe('recorded')
      expect((await memory.recordFailure(plan, 'click', enabled(), 1)).status).toBe('recorded')
      expect((await memory.recordFailure(plan, 'click', enabled(), 2)).status).toBe('recorded')
      const result = await memory.query(scope)
      expect(result.failures).toMatchObject([{ nodeId: 'click', reason: 'target_missing', count: 2 }])
      expect(JSON.stringify(result)).not.toContain('PRIVATE_')
      const overlay = outlineRecipe(plan, { nodeId: 'click', history: { scope, lessons: result.entries, failures: result.failures } })
      expect(overlay).toMatchObject({ items: [{ history: { current: 'not_checked', missingTargetCount: 2, verifiedRuns: 0, verifiedEffects: 0 } }] })
      expect((await memory.query({ ...scope, version: 'v2' })).failures).toHaveLength(0)
      expect((await memory.clear(scope, 3)).failuresRemoved).toBe(1)
      expect((await memory.query(scope)).failures).toHaveLength(0)
      expect((await memory.recordFailure(plan, 'click', enabled(), 3)).status).not.toBe('recorded')
      await memory.setEnabled(false, 4)
      expect((await memory.recordFailure(plan, 'click', enabled(), 5)).status).not.toBe('recorded')
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('hanging authority checks release the lock and late approval cannot commit', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'practice-test-'))
    try {
      for (const hangOn of [1, 2]) {
        const local = path.join(root, `case${hangOn}`), memory = createPracticeMemory({ root: local })
        await memory.setEnabled(true, 0)
        let calls = 0, approve!: (ok: boolean) => void
        const late = new Promise<boolean>(resolve => { approve = resolve })
        const p = { ...policy(), recordFailures: true, deadline: performance.now() + 50, isCurrent: async () => ++calls === hangOn ? late : true }
        expect((await memory.recordFailure(plan, 'click', p, 1)).status).not.toBe('recorded')
        approve(true)
        let closed = false
        for (let n = 0; n < 30 && !closed; n++) {
          try { await memory.setEnabled(false, 1); closed = true } catch { await new Promise(resolve => setTimeout(resolve, 10)) }
        }
        expect(closed).toBe(true)
        expect((await memory.clear(scope, 2)).failuresRemoved).toBe(0)
        expect((await memory.query(scope)).failures).toHaveLength(0)
      }
      const old = path.join(root, 'old'); await (await import('node:fs/promises')).mkdir(old)
      await writeFile(path.join(old, 'index.json'), JSON.stringify({ formatVersion: 1, generation: 0, sources: [], copies: [] }))
      expect((await createPracticeMemory({ root: old }).query(scope)).failures).toEqual([])
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('disabled, truncated, ambiguous and revoked learning never commits', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'practice-test-'))
    try {
      const memory = createPracticeMemory({ root }); const run = await report()
      await memory.setEnabled(true, 0)
      const protectedRun = await report(true)
      expect(protectedRun.outcome).toBe('pause')
      expect((await memory.record(plan, protectedRun, policy(), 1)).status).toBe('not_saved')
      expect((await memory.record(plan, run, { ...policy(), enabled: false }, 1)).status).toBe('not_saved')
      expect((await memory.record(plan, { ...run, traceTruncated: true }, policy(), 1)).status).toBe('not_saved')
      expect((await memory.record(plan, { ...run, revision: 999 }, policy(), 1)).status).toBe('not_saved')
      expect((await memory.record(plan, { ...run, trace: [{ ...run.trace[0]!, stack: ['root:check', 'child:check'] }] }, policy(), 1)).status).toBe('not_saved')
      expect((await memory.record(plan, run, { ...policy(), parentByTarget: {} }, 1)).status).toBe('not_saved')
      expect((await memory.record(plan, run, { ...policy(), isCurrent: async () => false }, 1)).status).toBe('unknown')
      expect((await memory.query(scope)).generation).toBe(1)
      let checks = 0
      expect((await memory.record(plan, run, { ...policy(), isCurrent: async () => ++checks === 1 }, 1)).status).toBe('unknown')
      expect((await memory.query(scope)).generation).toBe(1)
      const hung = { ...policy(), deadline: performance.now() + 30, isCurrent: async () => await new Promise<boolean>(() => {}) }
      expect((await memory.record(plan, run, hung, 1)).status).toBe('unknown')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect((await memory.query(scope)).generation).toBe(1)
      const lesson = { scope, planId: 'practice', terminal: 'unconfirmed' as const, events: [{ nodeId: 'check', kind: 'branch' as const, result: 'true' as const, expectedNextId: 'done' }] }
      await updateIndex(root, 1, async index => ({ next: { ...index, practiceLessons: Array(256).fill(lesson) }, value: undefined }))
      expect((await memory.record(plan, run, policy(), 2)).status).toBe('unknown')
      expect((await memory.query(scope)).generation).toBe(2)
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('fresh CLI processes can enable, query, disable and clear without stale recreation', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'practice-test-'))
    try {
      const config = path.join(root, 'config'), cli = path.resolve('src/utils/computerUse/recipes/library/cli.ts')
      const env = { ...process.env, CLAUDE_CONFIG_DIR: config, TEMP: root, TMP: root, TMPDIR: root }
      const invoke = (...args: string[]) => { const result = spawnSync(process.execPath, ['run', cli, ...args], { encoding: 'utf8', env }); if (result.status !== 0) throw new Error(`CLI failed: ${result.stdout}`); return JSON.parse(result.stdout).result }
      expect(invoke('practice-enable', '0').enabled).toBe(true)
      const memory = createPracticeMemory({ root: path.join(config, 'cc-haha', 'computer-use', 'practice-memory') })
      const run = await report()
      const bytes = Buffer.from(JSON.stringify(plan)), planFile = path.join(root, 'plan.json'); await writeFile(planFile, bytes)
      const actualScope = { ...scope, planDigest: createHash('sha256').update(bytes).digest('hex') }
      expect((await memory.record(plan, run, { ...policy(), scope: actualScope }, 1)).status).toBe('recorded')
      expect(invoke('practice-list', JSON.stringify(actualScope)).entries).toHaveLength(1)
      const outlineCli = path.resolve('src/utils/computerUse/recipes/cli.ts')
      const expanded = spawnSync(process.execPath, ['run', outlineCli, 'outline', '--input', planFile, '--node', 'click', '--history-scope', JSON.stringify(actualScope)], { encoding: 'utf8', env })
      expect(expanded.status).toBe(0)
      expect(JSON.parse(expanded.stdout)).toMatchObject({ items: [{ id: 'click', history: { current: 'not_checked', verifiedEffects: 1 } }] })
      const wrong = spawnSync(process.execPath, ['run', outlineCli, 'outline', '--input', planFile, '--history-scope', JSON.stringify(scope)], { encoding: 'utf8', env })
      expect(wrong.status).toBe(1)
      expect(invoke('practice-disable', '2').enabled).toBe(false)
      expect((await memory.record(plan, run, { ...policy(), scope: actualScope }, 2)).status).toBe('unknown')
      expect(invoke('practice-clear', JSON.stringify(actualScope), '3').removed).toBe(1)
      expect(invoke('practice-clear', JSON.stringify(actualScope), '4').removed).toBe(0)
      expect((await memory.record(plan, run, { ...policy(), scope: actualScope }, 4)).status).toBe('unknown')
      expect(invoke('practice-list', JSON.stringify(actualScope)).entries).toHaveLength(0)
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
})
