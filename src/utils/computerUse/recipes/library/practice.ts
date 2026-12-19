import path from 'node:path'
import type { Recipe } from '../schema.js'
import type { RunReport } from '../runtime.js'
import { validateRecipe } from '../validate.js'
import { practiceFailureSchema, practiceLessonSchema, practiceScopeSchema, type PracticeLesson, type PracticeScope } from './schema.js'
import { readIndex, updateIndex } from './io.js'

/** This policy is issued by the trusted host after checking user consent and registration. */
export type PracticePolicy = { enabled: boolean; recordFailures?: boolean; registered: boolean; nonTemporary: boolean; scope: PracticeScope; planId: string; nodeIds: readonly string[]; parentByTarget: Readonly<Record<string, string>>; deadline: number; now(): number; isCurrent(signal: AbortSignal): Promise<boolean> }
type Event = PracticeLesson['events'][number]
function waitForCurrent(policy: PracticePolicy, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    let done = false
    const finish = (value: boolean) => { if (done) return; done = true; signal.removeEventListener('abort', abort); resolve(value) }
    const abort = () => finish(false)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { abort(); return }
    Promise.resolve().then(() => signal.aborted ? false : policy.isCurrent(signal)).then(value => finish(value === true), () => finish(false))
  })
}

export function createPracticeMemory(options: { root: string }) {
  const root = path.resolve(options.root)
  async function query(scopeInput: PracticeScope, offset = 0, limit = 20) {
    const scope = practiceScopeSchema.parse(scopeInput)
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('Invalid pagination')
    const index = await readIndex(root)
    const matches = index.practiceLessons.filter(item => JSON.stringify(item.scope) === JSON.stringify(scope))
    const entries = matches.slice(offset, offset + limit)
    const failures = index.practiceFailures.filter(item => JSON.stringify(item.scope) === JSON.stringify(scope))
    return { generation: index.generation, enabled: index.practiceEnabled, entries, failures, truncated: offset + entries.length < matches.length, nextOffset: offset + entries.length < matches.length ? offset + entries.length : null }
  }
  async function prepareAndRecord(recipeInput: Recipe, report: RunReport, policy: PracticePolicy, expectedGeneration: number, signal: AbortSignal, clockValid: () => boolean) {
    if (!policy.enabled || !policy.registered || !policy.nonTemporary) return { recorded: false as const, reason: 'learning_disabled_or_ineligible' }
    if (signal?.aborted) return { recorded: false as const, reason: 'cancelled' }
    const checked = validateRecipe(recipeInput), scope = practiceScopeSchema.safeParse(policy.scope)
    if (!checked.ok || !scope.success || policy.planId !== checked.recipe.id || report.planId !== checked.recipe.id || report.revision !== checked.recipe.revision || policy.nodeIds.length > 1024 || Object.keys(policy.parentByTarget).length > 256 || report.traceTruncated || report.trace.length > 1024 || report.receipts.length > 256) return { recorded: false as const, reason: 'evidence_incomplete' }
    const allowed = new Set(policy.nodeIds), plan = checked.recipe.root, events: Event[] = []
    const nextEntries: Array<string | undefined> = []; let nextEntry: string | undefined
    for (let i = report.trace.length - 1; i >= 0; i--) {
      const trace = report.trace[i]!
      if (trace.stack.length !== 1 || !trace.stack[0]?.startsWith('root:')) return { recorded: false as const, reason: 'ambiguous_subplan' }
      nextEntries[i] = nextEntry
      if (trace.event === 'enter') nextEntry = trace.stack[0].slice(5)
    }
    let receiptIndex = 0
    for (const [index, trace] of report.trace.entries()) {
      const nodeId = trace.stack[0].slice(5), node = Object.hasOwn(plan.nodes, nodeId) ? plan.nodes[nodeId] : undefined
      if ((trace.event === 'true' || trace.event === 'false') && node?.kind === 'branch') {
        const expectedNextId = trace.event === 'true' ? node.whenTrue : node.whenFalse
        if (!allowed.has(nodeId) || !allowed.has(expectedNextId) || !Object.hasOwn(policy.parentByTarget, node.condition.target)) return { recorded: false as const, reason: 'unapproved_identifier' }
        events.push({ nodeId, targetId: node.condition.target, parentId: policy.parentByTarget[node.condition.target], expectedNextId, ...(nextEntries[index] === expectedNextId ? { observedNextId: expectedNextId } : {}), kind: 'branch', result: trace.event })
      }
      if (trace.event !== 'enter' || !node || (node.kind !== 'click' && node.kind !== 'independentGroup')) continue
      while (report.receipts[receiptIndex]?.nodeId === nodeId) {
        const receipt = report.receipts[receiptIndex++]!
        if (!['not_sent', 'delivered', 'unknown'].includes(receipt.delivery) || !['verified', 'not_verified', 'contradicted'].includes(receipt.effect)) return { recorded: false as const, reason: 'evidence_incomplete' }
        if (!allowed.has(nodeId) || !allowed.has(node.next)) return { recorded: false as const, reason: 'unapproved_identifier' }
        const action = node.kind === 'click' ? receipt.actionIndex === 0 ? node : undefined : node.actions[receipt.actionIndex]
        if (!action || !Object.hasOwn(policy.parentByTarget, action.target)) return { recorded: false as const, reason: 'unapproved_identifier' }
        const parentId = policy.parentByTarget[action.target]!
        const result: Event['result'] = receipt.delivery === 'not_sent' ? 'not_sent' : receipt.delivery === 'unknown' ? 'unknown' : receipt.effect === 'verified' ? 'verified' : receipt.effect === 'contradicted' ? 'contradicted' : 'unverified'
        events.push({ nodeId, targetId: action.target, parentId, expectedNextId: node.next, ...(nextEntries[index] === node.next ? { observedNextId: node.next } : {}), kind: 'action', result })
      }
    }
    if (receiptIndex !== report.receipts.length || !events.length || events.length > 128) return { recorded: false as const, reason: 'evidence_incomplete' }
    const terminal = report.outcome === 'success' && report.reason === 'verified' ? 'verified' : report.outcome === 'failure' ? 'failed' : 'unconfirmed'
    const lesson = practiceLessonSchema.safeParse({ scope: scope.data, planId: checked.recipe.id, terminal, events })
    if (!lesson.success) return { recorded: false as const, reason: 'unapproved_identifier' }
    const current = () => waitForCurrent(policy, signal)
    return updateIndex<{ recorded: true } | { recorded: false; reason: string }>(root, expectedGeneration, async index => {
      if (!index.practiceEnabled) return { next: index, value: { recorded: false as const, reason: 'learning_disabled' } }
      if (signal.aborted || !clockValid() || await current() !== true || signal.aborted || !clockValid()) throw new Error('Learning authority changed')
      return { next: { ...index, practiceLessons: [...index.practiceLessons, lesson.data] }, value: { recorded: true as const } }
    }, signal, async () => {
      return !signal.aborted && clockValid() && await current() === true && !signal.aborted && clockValid()
    })
  }
  /** Unknown means the OS commit may have been in flight; never retry automatically. */
  async function boundedRecord(policy: PracticePolicy, signal: AbortSignal | undefined, execute: (signal: AbortSignal, clockValid: () => boolean) => Promise<{ recorded: true } | { recorded: false; reason: string }>): Promise<{ status: 'recorded' | 'not_saved' | 'unknown'; reason?: string }> {
    if (!policy.enabled || !policy.registered || !policy.nonTemporary || signal?.aborted) return { status: 'not_saved', reason: 'disabled_or_cancelled' }
    const started = policy.now(), remaining = policy.deadline - started
    if (!Number.isFinite(started) || !Number.isFinite(remaining) || remaining <= 0) return { status: 'not_saved', reason: 'budget' }
    let last = started
    const clockValid = () => { const now = policy.now(); if (!Number.isFinite(now) || now < last || now >= policy.deadline) return false; last = now; return true }
    return new Promise(resolve => {
      let done = false; const controller = new AbortController()
      const finish = (result: { status: 'recorded' | 'not_saved' | 'unknown'; reason?: string }) => { if (done) return; done = true; if (result.status !== 'recorded') controller.abort(); clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(result) }
      const abort = () => finish({ status: 'unknown', reason: 'cancelled_or_timeout' })
      const timer = setTimeout(abort, remaining)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { abort(); return }
      Promise.resolve().then(() => {
        if (done || signal?.aborted || !clockValid()) throw new Error('Learning expired')
        return execute(controller.signal, clockValid)
      }).then(value => {
        if (signal?.aborted || !clockValid()) finish({ status: 'unknown', reason: 'commit_state_unknown' })
        else finish(value.recorded === true ? { status: 'recorded' } : { status: 'not_saved', reason: value.reason })
      }, () => finish({ status: 'unknown', reason: 'write_unconfirmed' }))
    })
  }
  async function record(recipe: Recipe, report: RunReport, policy: PracticePolicy, expectedGeneration: number, signal?: AbortSignal) {
    return boundedRecord(policy, signal, (inner, clockValid) => prepareAndRecord(recipe, report, policy, expectedGeneration, inner, clockValid))
  }
  /** Trusted host must independently prove a fresh, complete, non-sensitive missing target and no dispatch. */
  async function recordFailure(recipe: Recipe, nodeId: string, policy: PracticePolicy, expectedGeneration: number, signal?: AbortSignal) {
    if (policy.recordFailures !== true) return { status: 'not_saved' as const, reason: 'failure_learning_disabled' }
    const checked = validateRecipe(recipe), scope = practiceScopeSchema.safeParse(policy.scope)
    const node = checked.ok && Object.hasOwn(checked.recipe.root.nodes, nodeId) ? checked.recipe.root.nodes[nodeId] : undefined
    if (!checked.ok || !scope.success || policy.planId !== checked.recipe.id || !policy.nodeIds.includes(nodeId) || node?.kind !== 'click' || !Object.hasOwn(policy.parentByTarget, node.target)) return { status: 'not_saved' as const, reason: 'unapproved_identifier' }
    const failure = practiceFailureSchema.safeParse({ scope: scope.data, planId: checked.recipe.id, nodeId, reason: 'target_missing', count: 1 })
    if (!failure.success) return { status: 'not_saved' as const, reason: 'unapproved_identifier' }
    return boundedRecord(policy, signal, async (inner, clockValid) => {
      const current = async () => !inner.aborted && clockValid() && await waitForCurrent(policy, inner) && !inner.aborted && clockValid()
      return updateIndex<{ recorded: true } | { recorded: false; reason: string }>(root, expectedGeneration, async index => {
        if (!index.practiceEnabled) return { next: index, value: { recorded: false as const, reason: 'learning_disabled' } }
        if (!await current()) throw new Error('Learning authority changed')
        const failures = [...index.practiceFailures]
        const i = failures.findIndex(item => JSON.stringify(item.scope) === JSON.stringify(scope.data) && item.planId === checked.recipe.id && item.nodeId === nodeId && item.reason === 'target_missing')
        if (i >= 0) failures[i] = { ...failures[i]!, count: Math.min(1000000, failures[i]!.count + 1) }
        else if (failures.length < 256) failures.push(failure.data)
        else return { next: index, value: { recorded: false as const, reason: 'capacity' } }
        return { next: { ...index, practiceFailures: failures }, value: { recorded: true as const } }
      }, inner, current)
    })
  }
  async function clear(scopeInput: PracticeScope, expectedGeneration: number, signal?: AbortSignal) {
    const scope = practiceScopeSchema.parse(scopeInput)
    return updateIndex(root, expectedGeneration, async index => {
      const keep = index.practiceLessons.filter(item => JSON.stringify(item.scope) !== JSON.stringify(scope))
      const failures = index.practiceFailures.filter(item => JSON.stringify(item.scope) !== JSON.stringify(scope))
      return { next: { ...index, practiceLessons: keep, practiceFailures: failures }, value: { removed: index.practiceLessons.length - keep.length, failuresRemoved: index.practiceFailures.length - failures.length } }
    }, signal)
  }
  async function setEnabled(enabled: boolean, expectedGeneration: number, signal?: AbortSignal) {
    return updateIndex(root, expectedGeneration, async index => ({ next: { ...index, practiceEnabled: enabled }, value: { enabled } }), signal)
  }
  return { query, record, recordFailure, clear, setEnabled }
}
