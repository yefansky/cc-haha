import { z } from 'zod'
import { runPlanInputSchema, type RunPlanInput } from './planTool.js'
const id = z.string().min(1).max(256)
const text = z.string().min(1).max(256)
const source = z.object({ digest: z.string().min(1).max(256), summary: z.string().min(1).max(512) }).strict()
export const computerUsePlanRequestSchema = z.object({ requestId: id, recipe: z.unknown(), inputs: z.record(z.string(), z.union([z.string().max(256), z.number().finite(), z.boolean()])), intent: text, app: text, version: text, allowed_targets: z.array(z.unknown()).max(64), source, expiresAt: z.number().int().safe().positive(), cancelId: id }).strict()
export type ComputerUsePlanRequest = z.infer<typeof computerUsePlanRequestSchema>
export type ComputerUsePlanEnvelope = Readonly<Pick<ComputerUsePlanRequest, 'requestId' | 'recipe' | 'inputs' | 'intent' | 'app' | 'version' | 'allowed_targets' | 'source' | 'expiresAt' | 'cancelId'>>
export type PlanRequestState = 'queued' | 'delivered' | 'executing' | 'terminal'
export type PlanRequestTerminalReason = 'verified' | 'unknown' | 'cancelled' | 'not_sent' | 'expired' | 'user_took_over'
export type PlanRequestResult = { ok: true; requestId: string; sessionId: string; state: PlanRequestState } | { ok: false; requestId?: string; reason: string }
type Entry = { request: ComputerUsePlanRequest & { sessionId: string; expiresAt: number }; plan: RunPlanInput; state: PlanRequestState; terminalReason?: PlanRequestTerminalReason; historyExpiresAt?: number }
const MAX_PENDING_TTL_MS = 5_000
const MAX_PLAN_REQUEST_BYTES = 256 * 1024
const MAX_PLAN_NODES = 20_000
const MAX_PLAN_STRING_BYTES = 256 * 1024
const HISTORY_TTL_MS = 60_000
const MAX_HISTORY = 256
const FORBIDDEN_KEYS = new Set(['context', 'canusetool', 'parentmessage', 'permission', 'permissions', 'grantflags', 'allowedapps', 'allowed_apps', 'window_id', 'pid', 'process_id', 'hwnd', 'root_hwnd', 'coordinate', 'coordinates', 'start_coordinate', 'end_coordinate', 'native_handle', 'native_id'])
function containsForbidden(value: unknown, depth = 0, rejectXY = true): boolean {
  if (depth > 32 || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(item => containsForbidden(item, depth + 1, rejectXY))
  return Object.entries(value as Record<string, unknown>).some(([key, item]) => {
    const normalized = key.toLowerCase()
    return FORBIDDEN_KEYS.has(normalized) || rejectXY && (normalized === 'x' || normalized === 'y') || containsForbidden(item, depth + 1, rejectXY)
  })
}
type CloneState = { count: number; bytes: number }
function cloneFrozen<T>(value: T, state: CloneState = { count: 0, bytes: 0 }, depth = 0, allowForbidden = false): T {
  if (++state.count > MAX_PLAN_NODES || depth > 32) throw new Error('oversized_plan')
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') { state.bytes += Buffer.byteLength(value); if (state.bytes > MAX_PLAN_STRING_BYTES) throw new Error('oversized_plan') }
    return value
  }
  if (Array.isArray(value)) {
    const copy = value.map(item => cloneFrozen(item, state, depth + 1, allowForbidden))
    return Object.freeze(copy) as T
  }
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    state.bytes += Buffer.byteLength(key)
    const normalized = key.toLowerCase()
    if (state.bytes > MAX_PLAN_STRING_BYTES || (!allowForbidden && FORBIDDEN_KEYS.has(normalized))) throw new Error('unsafe_plan')
    copy[key] = cloneFrozen(item, state, depth + 1, allowForbidden)
  }
  return Object.freeze(copy) as T
}
function validatePendingPlan(request: ComputerUsePlanRequest): RunPlanInput | undefined { const recipe = request.recipe && typeof request.recipe === 'object' ? request.recipe as Record<string, unknown> : undefined; const clone = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value)); const candidate = { window_id: '__pending_current_observation_only__', recipe: request.recipe, inputs: request.inputs, allowed_targets: request.allowed_targets, allowed_outputs: Array.isArray(recipe?.allowed_outputs) ? clone(recipe.allowed_outputs) : [], batch_groups: Array.isArray(recipe?.batch_groups) ? clone(recipe.batch_groups) : [], goals: Array.isArray(recipe?.goals) ? clone(recipe.goals) : [], ...(recipe?.object_scope ? { object_scope: clone(recipe.object_scope) } : {}), ...(recipe?.repair_context ? { repair_context: clone(recipe.repair_context) } : {}) }; const parsed = runPlanInputSchema.safeParse(candidate); return parsed.success ? parsed.data : undefined }
export class ComputerUsePlanRequestQueue {
  private readonly active = new Map<string, Entry>(); private readonly history = new Map<string, Entry>(); private readonly now: () => number; private readonly maxPendingTtlMs: number
  constructor(now: () => number = Date.now, maxPendingTtlMs = MAX_PENDING_TTL_MS) { if (!Number.isFinite(maxPendingTtlMs) || maxPendingTtlMs <= 0) throw new Error('maxPendingTtlMs must be finite and positive'); this.now = now; this.maxPendingTtlMs = Math.min(maxPendingTtlMs, MAX_PENDING_TTL_MS) }
  private prune(): void { const now = this.now(); for (const [sessionId, entry] of this.active) if (entry.request.expiresAt <= now) { entry.state = 'terminal'; entry.terminalReason = 'expired'; entry.historyExpiresAt = now + HISTORY_TTL_MS; this.active.delete(sessionId) } for (const [id, entry] of this.history) if (entry.historyExpiresAt !== undefined && entry.historyExpiresAt <= now) this.history.delete(id); while (this.history.size > MAX_HISTORY) { const removable = [...this.history.entries()].find(([, entry]) => entry.state === 'terminal'); if (!removable) break; this.history.delete(removable[0]) } }
  enqueue(raw: unknown, expectedSessionId: string): PlanRequestResult {
    this.prune(); if (typeof expectedSessionId !== 'string' || expectedSessionId.length === 0 || expectedSessionId.length > 256) return { ok: false, reason: 'session_scope_invalid' }
    let rawBytes: number
    try { rawBytes = Buffer.byteLength(JSON.stringify(raw)) } catch { return { ok: false, reason: 'invalid_request' } }
    if (rawBytes > MAX_PLAN_REQUEST_BYTES) return { ok: false, reason: 'oversized_request' }
    const parsed = computerUsePlanRequestSchema.safeParse(raw); if (!parsed.success) return { ok: false, reason: "invalid_request" }; if (containsForbidden(parsed.data.recipe) || containsForbidden(parsed.data.allowed_targets) || containsForbidden(parsed.data.inputs, 0, false)) return { ok: false, requestId: parsed.data.requestId, reason: "forbidden_execution_field" }; let request: ComputerUsePlanRequest; try { request = cloneFrozen(parsed.data) } catch { return { ok: false, requestId: parsed.data.requestId, reason: "invalid_plan" } }
    const now = this.now(); const expiresAt = Math.min(request.expiresAt, now + this.maxPendingTtlMs); if (expiresAt <= now) return { ok: false, requestId: request.requestId, reason: 'expired' }
    if (this.active.has(expectedSessionId)) return { ok: false, requestId: request.requestId, reason: 'pending_exists' }; if (this.history.has(request.requestId)) return { ok: false, requestId: request.requestId, reason: 'request_replayed' }
    let plan: RunPlanInput | undefined
    try { plan = validatePendingPlan(request); if (plan) plan = cloneFrozen(plan, { count: 0, bytes: 0 }, 0, true) } catch { return { ok: false, requestId: request.requestId, reason: 'invalid_plan' } }
    if (!plan) return { ok: false, requestId: request.requestId, reason: 'invalid_plan' }
    const entry: Entry = { request: { ...request, sessionId: expectedSessionId, expiresAt }, plan, state: 'queued' }; this.active.set(expectedSessionId, entry); this.history.set(request.requestId, entry); return { ok: true, requestId: request.requestId, sessionId: expectedSessionId, state: 'queued' }
  }
  getEnvelope(sessionId: string, requestId: string): ComputerUsePlanEnvelope | undefined {
    const entry = this.get(sessionId, requestId)
    if (!entry) return undefined
    return Object.freeze({
      requestId: entry.request.requestId,
      recipe: entry.request.recipe,
      inputs: entry.request.inputs,
      intent: entry.request.intent,
      app: entry.request.app,
      version: entry.request.version,
      allowed_targets: entry.request.allowed_targets,
      source: entry.request.source,
      expiresAt: entry.request.expiresAt,
      cancelId: entry.request.cancelId,
    })
  }
  get(sessionId: string, requestId: string): Entry | undefined { this.prune(); const entry = this.active.get(sessionId); return entry?.request.requestId === requestId ? entry : undefined }
  deliver(sessionId: string, requestId: string): PlanRequestResult { return this.transition(sessionId, requestId, 'queued', 'delivered') }
  begin(sessionId: string, requestId: string): PlanRequestResult { const entry = this.get(sessionId, requestId); if (!entry) return { ok: false, requestId, reason: 'not_found' }; if (entry.request.expiresAt <= this.now()) return this.terminal(sessionId, requestId, 'expired'); return this.transition(sessionId, requestId, 'delivered', 'executing') }
  finish(sessionId: string, requestId: string, reason: Exclude<PlanRequestTerminalReason, 'expired' | 'user_took_over'>): PlanRequestResult { return this.terminal(sessionId, requestId, reason) }
  cancel(sessionId: string, requestId: string, reason: Extract<PlanRequestTerminalReason, 'cancelled' | 'user_took_over'> = 'cancelled'): PlanRequestResult { return this.terminal(sessionId, requestId, reason) }
  cancelWithToken(sessionId: string, requestId: string, cancelId: string, reason: Extract<PlanRequestTerminalReason, 'cancelled' | 'user_took_over'> = 'cancelled'): PlanRequestResult {
    const entry = this.get(sessionId, requestId)
    if (!entry) return { ok: false, requestId, reason: 'not_found' }
    if (entry.request.cancelId !== cancelId) return { ok: false, requestId, reason: 'cancel_token_mismatch' }
    return this.terminal(sessionId, requestId, reason)
  }
  cancelSession(sessionId: string, reason: Extract<PlanRequestTerminalReason, 'cancelled' | 'user_took_over'> = 'cancelled'): PlanRequestResult | undefined { const entry = this.active.get(sessionId); return entry ? this.terminal(sessionId, entry.request.requestId, reason) : undefined }
  private transition(sessionId: string, requestId: string, from: PlanRequestState, to: PlanRequestState): PlanRequestResult { const entry = this.get(sessionId, requestId); if (!entry) return { ok: false, requestId, reason: 'not_found' }; if (entry.state !== from) return { ok: false, requestId, reason: `invalid_state_${entry.state}` }; entry.state = to; return { ok: true, requestId, sessionId, state: to } }
  private terminal(sessionId: string, requestId: string, reason: PlanRequestTerminalReason): PlanRequestResult { const entry = this.get(sessionId, requestId); if (!entry) return { ok: false, requestId, reason: 'not_found' }; if (entry.state === 'terminal') return { ok: false, requestId, reason: 'terminal' }; entry.state = 'terminal'; entry.terminalReason = reason; entry.historyExpiresAt = this.now() + HISTORY_TTL_MS; this.active.delete(sessionId); this.prune(); return { ok: true, requestId, sessionId, state: 'terminal' } }
}
