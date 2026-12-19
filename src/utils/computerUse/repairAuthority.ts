import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parsePlanJson } from './recipes/parse.js'
import { readSourceFile } from './recipes/library/io.js'
import type { Recipe } from './recipes/schema.js'

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
const locator = z.object({ role: z.string().min(1).max(64), automationId: z.string().min(1).max(256) }).strict()
const target = locator.extend({ within: locator }).strict()
const evidence = z.object({ target, field: z.enum(['exists', 'expanded']), equals: z.literal(true) }).strict()
const authoritySchema = z.object({
  formatVersion: z.literal(1),
  learning: z.boolean().default(false),
  contracts: z.array(z.object({ id, app: id, intent: id, layout: id, version: id, kind: z.literal('reversible_navigation'),
    context: z.object({ app: target, layout: target, version: target }).strict(), target, effect: evidence, exit: evidence,
  }).strict()).max(64),
}).strict().superRefine((value, ctx) => {
  const keys = value.contracts.map(item => item.id)
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate contract' })
  const targets = value.contracts.map(item => JSON.stringify([item.app, item.intent, item.layout, item.version, item.target]))
  if (new Set(targets).size !== targets.length) ctx.addIssue({ code: 'custom', message: 'A target cannot have conflicting or repeated semantics in one context' })
})
export type RepairAuthority = z.infer<typeof authoritySchema>

/** A fixed host-supplied root only; neither a model nor a recipe chooses this path. */
export async function readRepairAuthority(root: string, signal: AbortSignal): Promise<{ authority: RepairAuthority; digest: string } | undefined> {
  if (signal.aborted) return undefined
  try {
    const bytes = await readSourceFile(root, 'repair-contracts.json')
    if (signal.aborted) return undefined
    return { authority: authoritySchema.parse(parsePlanJson(bytes)), digest: createHash('sha256').update(bytes).digest('hex') }
  } catch { return undefined }
}

export function validateRepairAuthority(value: unknown) { return authoritySchema.safeParse(value) }

/** Session-owned budget. Reserve immediately before actual dispatch, never after. */
export function createRepairLedger(input: { startedAt: number; deadline: number; actions: number; now: () => number; signal: AbortSignal }) {
  if (!Number.isFinite(input.startedAt) || !Number.isFinite(input.deadline) || input.deadline <= input.startedAt || !Number.isSafeInteger(input.actions) || input.actions < 0) throw new Error('Invalid shared budget')
  let remaining = input.actions, last = input.startedAt, clockInvalid = false
  const active = () => {
    const now = input.now()
    if (clockInvalid || !Number.isFinite(now) || now < last) { clockInvalid = true; return false }
    last = now
    return !input.signal.aborted && now < input.deadline
  }
  return {
    startedAt: input.startedAt, deadline: input.deadline,
    active,
    remaining: () => remaining,
    reserve(count: number, signal: AbortSignal) {
      if (!Number.isSafeInteger(count) || count < 1 || signal.aborted || !active() || count > remaining) return false
      remaining -= count
      return true
    },
  }
}

export type VerifiedExit = { sessionId: string; generation: string; windowId: string; observationId: string; scopeId: string; contractDigest: string; exitId: string }
type BoundPermit = { fact: VerifiedExit; entry: string; recipe: string; inputs: string }

/** Tokens never leave trusted host code and are consumed before asynchronous revalidation. */
export function createExitPermits(ledger: ReturnType<typeof createRepairLedger>) {
  const pending = new Map<string, { fact: VerifiedExit; bound?: BoundPermit }>()
  return {
    issue(fact: VerifiedExit): string | undefined {
      const required: Array<keyof VerifiedExit> = ['sessionId', 'generation', 'windowId', 'observationId', 'scopeId', 'contractDigest', 'exitId']
      if (!ledger.active() || required.some(key => typeof fact[key] !== 'string' || !fact[key] || fact[key].length > 256)) return undefined
      const token = randomUUID(); pending.set(token, { fact: { ...fact } }); return token
    },
    bind(token: string, entry: string, recipe: Recipe, inputs: Readonly<Record<string, unknown>>): boolean {
      const item = pending.get(token)
      if (!item || item.bound || !ledger.active() || !Object.hasOwn(recipe.root.nodes, entry)) return false
      item.bound = { fact: item.fact, entry, recipe: JSON.stringify(recipe), inputs: JSON.stringify(inputs) }
      return true
    },
    async consume(token: string, recipe: Recipe, inputs: Readonly<Record<string, unknown>>, signal: AbortSignal, revalidate: (fact: VerifiedExit, signal: AbortSignal) => Promise<boolean>) {
      const item = pending.get(token); pending.delete(token)
      if (!item?.bound || signal.aborted || !ledger.active() || item.bound.recipe !== JSON.stringify(recipe) || item.bound.inputs !== JSON.stringify(inputs)) return undefined
      if (!await revalidate(item.bound.fact, signal) || signal.aborted || !ledger.active()) return undefined
      return { entry: item.bound.entry, startedAt: ledger.startedAt, deadline: ledger.deadline }
    },
    clear() { pending.clear() },
  }
}
