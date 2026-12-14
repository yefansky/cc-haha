import { z } from 'zod'

const id = z.string().min(1)
const rectSchema = z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive().finite(), height: z.number().positive().finite() }).strict()
const windowIdentitySchema = z.object({ window_id: id, pid: z.number().int().nonnegative(), process_instance: id.optional(), bounds: rectSchema.optional() }).strict()
const nativeWindowSchema = z.object({ id, pid: z.number().int().nonnegative(), process_instance: id.optional(), bounds: rectSchema.nullish() }).passthrough()
export const nativeCaptureSchema = z.object({
  coordinate_space: z.literal('screen_physical_pixels'), bounds: rectSchema,
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('display'), index: z.number().int().nonnegative(), id }).strict(),
    z.object({ kind: z.literal('window'), window_id: id }).strict(),
  ]),
  window: nativeWindowSchema.optional(),
  surfaces: z.array(z.object({ kind: z.literal('menu'), window_id: id, bounds: rectSchema }).strict()).optional(),
  displays: z.array(z.object({ id, bounds: rectSchema, scale: z.number().positive().finite(), is_primary: z.boolean() }).strict()),
}).strict()
export const legacyCaptureSchema = z.object({
  source: z.literal('legacy_windows'), coordinate_space: z.literal('screen_physical_pixels'), bounds: rectSchema,
  target: z.object({ kind: z.literal('legacy_display'), display_id: z.number().int().nonnegative().optional() }).strict(),
}).strict()
export const legacyScreenshotSchema = z.object({
  base64: z.string().min(1), width: z.number().int().positive(), height: z.number().int().positive(),
  displayWidth: z.number().positive().finite(), displayHeight: z.number().positive().finite(),
  originX: z.number().finite(), originY: z.number().finite(), displayId: z.number().int().nonnegative().optional(),
}).strict()
export type LegacyCapture = z.infer<typeof legacyCaptureSchema>
export type ImageCapture = NativeCapture | LegacyCapture
const pointTargetSchema = z.object({ kind: z.literal('point'), observation_id: id, x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() }).strict()
const refTargetSchema = z.object({ kind: z.literal('ref'), observation_id: id, ref: z.string().regex(/^@[^:\s]+:e\d+$/) }).strict()
const windowTargetSchema = z.object({ kind: z.literal('window'), window_id: id }).strict()
const targetSchema = z.discriminatedUnion('kind', [pointTargetSchema, refTargetSchema])
const clickFields = { target: targetSchema, button: z.enum(['left', 'right', 'middle']).optional(), count: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), modifiers: z.array(id).optional() }
const typeFields = { text: z.string(), target: z.discriminatedUnion('kind', [refTargetSchema, windowTargetSchema]).optional(), mode: z.enum(['insert', 'replace']).optional() }
const keyFields = { keys: id, repeat: z.number().int().min(1).max(100).optional(), window_id: id.optional(), hold_ms: z.number().int().min(0).max(100000).optional() }
const validKey = (input: { hold_ms?: number; repeat?: number; window_id?: string }) => input.hold_ms === undefined || (input.repeat === undefined && input.window_id === undefined)
const scrollFields = { target: targetSchema, direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().int().min(0).max(100) }
const replacementNeedsRef = (input: { mode?: string; target?: { kind: string } }) => input.mode !== 'replace' || input.target?.kind === 'ref'
const replaceError = { message: 'replace requires a control ref target' }
const observeInputSchema = z.object({ kind: z.enum(['screenshot', 'controls', 'windows', 'displays', 'apps']), window_id: id.optional(), display_id: id.optional(), app: id.optional(), scope: z.literal('desktop').optional() }).strict()
  .refine(input => !(input.window_id && input.display_id), { message: 'window_id and display_id are mutually exclusive' })
  .refine(input => !input.scope || (input.kind === 'screenshot' && !input.window_id), { message: 'desktop scope is a screenshot without a window target' })
  .refine(input => !input.app || input.kind === 'windows' || input.kind === 'apps', { message: 'app filters window/application inventory only' })
const clickInputSchema = z.object(clickFields).strict()
const typeInputSchema = z.object(typeFields).strict().refine(replacementNeedsRef, replaceError)
const keyInputSchema = z.object(keyFields).strict().refine(validKey, { message: 'hold_ms cannot be combined with repeat or window_id' })
const scrollInputSchema = z.object(scrollFields).strict()
const moveFields = { target: pointTargetSchema }
const dragFields = { to: pointTargetSchema, from: pointTargetSchema.optional() }
const mouseInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('move'), ...moveFields }).strict(), z.object({ action: z.literal('drag'), ...dragFields }).strict(),
  z.object({ action: z.enum(['down', 'up', 'position']) }).strict(),
])
const windowInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['activate', 'restore']), window_id: id }).strict(), z.object({ action: z.literal('open'), app: id }).strict(),
])
const waitInputSchema = z.object({ ms: z.number().int().min(0).max(100000).optional(), window: id.optional(), text: id.optional(), target: refTargetSchema.optional(), app: id.optional(), timeout_ms: z.number().int().min(0).max(100000).optional() }).strict()
  .refine(input => [input.ms, input.window, input.text, input.target].filter(value => value !== undefined).length === 1, { message: 'choose exactly one wait mode: ms, window, text or target' })
  .refine(input => input.ms === undefined || (input.app === undefined && input.timeout_ms === undefined), { message: 'ms is a pause, not a condition timeout' })
const zoomInputSchema = z.object({ observation_id: id, region: z.tuple([z.number().finite().nonnegative(), z.number().finite().nonnegative(), z.number().finite().nonnegative(), z.number().finite().nonnegative()]) }).strict().refine(input => input.region[2] > input.region[0] && input.region[3] > input.region[1], { message: 'zoom region must have positive dimensions' })
const clipboardInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['read', 'clear']) }).strict(), z.object({ action: z.literal('write'), text: z.string() }).strict(),
])
const unifiedActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), ...clickFields }).strict(),
  z.object({ action: z.literal('type'), ...typeFields }).strict().refine(replacementNeedsRef, replaceError),
  z.object({ action: z.literal('key'), ...keyFields }).strict().refine(validKey, { message: 'hold_ms cannot be combined with repeat or window_id' }),
  z.object({ action: z.literal('scroll'), ...scrollFields }).strict(),
  z.object({ action: z.literal('move'), ...moveFields }).strict(),
  z.object({ action: z.literal('drag'), ...dragFields }).strict(),
  z.object({ action: z.literal('wait'), ms: z.number().int().min(0).max(100000) }).strict(),
])
const batchInputSchema = z.object({ observation_id: id.optional(), steps: z.array(unifiedActionSchema).min(1).max(100) }).strict()

/** Model discovery and execution validation share these schema objects. */
export const unifiedToolSchemas = {
  computer_observe: observeInputSchema, computer_click: clickInputSchema,
  computer_type: typeInputSchema, computer_key: keyInputSchema,
  computer_scroll: scrollInputSchema, computer_batch: batchInputSchema,
  computer_window: windowInputSchema, computer_wait: waitInputSchema, computer_mouse: mouseInputSchema,
  computer_zoom: zoomInputSchema, computer_clipboard: clipboardInputSchema,
} as const
export type UnifiedToolName = keyof typeof unifiedToolSchemas
export function isUnifiedToolName(name: string): name is UnifiedToolName { return Object.hasOwn(unifiedToolSchemas, name) }
export type UnifiedToolInput<Name extends UnifiedToolName> = z.infer<(typeof unifiedToolSchemas)[Name]>
export type Rect = z.infer<typeof rectSchema>
export type WindowIdentity = z.infer<typeof windowIdentitySchema>
export type NativeCapture = z.infer<typeof nativeCaptureSchema>
/** Host-only source. Never accepted as a model tool argument. */
export type NativeObservationBinding = { observation_id: string; capture?: NativeCapture; snapshot_id?: string }
export type PointTarget = z.infer<typeof pointTargetSchema>
export type RefTarget = z.infer<typeof refTargetSchema>
export type Target = PointTarget | RefTarget
export type ObserveInput = UnifiedToolInput<'computer_observe'>
export type ClickInput = UnifiedToolInput<'computer_click'>
export type TypeInput = UnifiedToolInput<'computer_type'>
export type KeyInput = UnifiedToolInput<'computer_key'>
export type ScrollInput = UnifiedToolInput<'computer_scroll'>
export type UnifiedAction = z.infer<typeof unifiedActionSchema>
export type ExecutionPlan = UnifiedToolInput<'computer_batch'>
export type BatchInput = ExecutionPlan
export type Observation = {
  observation_id: string; session_id: string; kind: 'screenshot' | 'controls'
  window?: WindowIdentity; invalidated?: { reason: string }
  image?: { width: number; height: number; capture: ImageCapture }
  controls?: { snapshot_id: string }
}
export type NativeCommandProgress = { expected_commands: number; returned_commands: number; completed_commands: number }
export type NativeBatchProgress = NativeCommandProgress & { not_started_commands?: number; stopped?: Record<string, unknown> }
export type ActionReceipt = {
  index: number; action: string; target?: Target | z.infer<typeof windowTargetSchema>
  route: 'uia' | 'keyboard_mouse' | 'compatibility' | 'none'
  backend: 'agent_desktop' | 'legacy_windows' | 'none'
  delivery: 'not_sent' | 'delivered' | 'unknown'
  effect: 'verified' | 'not_verified' | 'contradicted'
  verification?: {
    verification_scope?: string; verification_reason?: string; postcondition_satisfied?: boolean
    application_commit?: string; post_state?: Record<string, unknown>
  }
  error?: { code: string; message: string }
  native_progress?: NativeCommandProgress
}
export type ExecutionResult = { receipts: ActionReceipt[]; completed: number; failed_index?: number; remaining: number; native_progress?: NativeBatchProgress }
export type MissingBatchReceipts =
  | { receipts: []; delivery: 'not_sent'; remaining: number }
  | { receipts: []; delivery: 'unknown'; remaining: null; unconfirmed_steps: number }
export type BatchExecutionEvidence = ExecutionResult | MissingBatchReceipts
export function summarizeMissingBatchReceipts(total: number, delivery: ActionReceipt['delivery']): MissingBatchReceipts {
  if (!Number.isSafeInteger(total) || total < 0) throw new UnifiedComputerUseError('bad_args', 'Invalid batch step count')
  return delivery === 'not_sent' ? { receipts: [], delivery: 'not_sent', remaining: total }
    : { receipts: [], delivery: 'unknown', remaining: null, unconfirmed_steps: total }
}
export class UnifiedComputerUseError extends Error {
  readonly delivery = 'not_sent' as const
  constructor(readonly code: 'bad_args' | 'observation_stale' | 'unsupported', message: string) {
    super(`${code}: ${message}`)
    this.name = 'UnifiedComputerUseError'
  }
}
export function parseUnifiedToolInput<Name extends UnifiedToolName>(name: Name, value: unknown): UnifiedToolInput<Name> {
  const parsed = unifiedToolSchemas[name].safeParse(value)
  if (!parsed.success) throw new UnifiedComputerUseError('bad_args', parsed.error.message)
  return parsed.data as UnifiedToolInput<Name>
}
export const screenshotObservationInputSchema = z.object({ width: z.number().int().positive(), height: z.number().int().positive(), capture: nativeCaptureSchema }).strict()
export const controlsObservationInputSchema = z.object({ snapshot_id: id.regex(/^[^:\s]+$/), window: windowIdentitySchema.optional() }).strict()

const descriptions: Record<UnifiedToolName, string> = {
  computer_observe: 'Observe controls, a screenshot, windows or displays. Screenshot points use the returned complete image pixels and observation_id; control refs belong to their snapshot and observation.',
  computer_click: 'Click a control ref or a point from the current observation. Do not rescale screenshot coordinates. Refresh observations when the target changes.',
  computer_type: 'Insert text at a control, target window or current focus. Replace requires a control that supports set-value. Receipts describe execution/delivery, not application/task completion. Reuse scoped control-value evidence or observe before a submit that depends on unverified text.',
  computer_key: 'Press a key combination, optionally repeated, on the target window or current focus. Unknown delivery must not be repeated automatically.',
  computer_scroll: 'Scroll a control or a panel at an observed image point by explicit control units or wheel steps. Delivery alone does not confirm movement or the end of a list.',
  computer_batch: 'Execute predictable steps in order against one observation. ok/completed describe execution/delivery, not application/task completion. Stop on failure or unknown delivery. End before a submit that depends on unverified text or UI effects; reuse existing scoped evidence or observe once at that decision boundary.',
  computer_window: 'Activate or restore one identified window once, or open an application. Observe again after a window change. Stop competing if the user switches away again.',
  computer_wait: 'Pause for ms, or wait once for a window title, text or observed control. Condition timeout defaults to 10000 ms; do not add another retry or wait budget.',
  computer_mouse: 'Move or drag using complete-image points from one observation; down/up hold or release the left button at the current cursor. Position returns current cursor coordinates.',
  computer_zoom: 'Inspect a region of the current complete image. Returned transform maps detail pixels back to the original observation; zoom does not replace that observation.',
  computer_clipboard: 'Read, write or clear clipboard text using the existing independent read/write permissions.',
}
export function buildUnifiedComputerUseTools() {
  return (Object.keys(unifiedToolSchemas) as UnifiedToolName[]).map(name => ({
    name, description: descriptions[name], inputSchema: { ...z.toJSONSchema(unifiedToolSchemas[name]), type: 'object' as const },
    annotations: { readOnlyHint: name === 'computer_observe', destructiveHint: name !== 'computer_observe', openWorldHint: true },
  }))
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
/** Counts describe input acceptance, not application state or semantic completion. */
function countDelivery(value: unknown): ActionReceipt['delivery'] | undefined {
  const input = record(value)
  if (!input) return undefined
  const requested = input.requested_events, accepted = input.accepted_events
  if (typeof requested !== 'number' || typeof accepted !== 'number' || !Number.isSafeInteger(requested) || !Number.isSafeInteger(accepted) || requested < 0 || accepted < 0 || accepted > requested) return 'unknown'
  return accepted === 0 ? 'not_sent' : accepted === requested ? 'delivered' : 'unknown'
}
/** Project facts already returned by native; never read, poll or infer a business commit. */
function nativeVerification(data: Record<string, unknown> | undefined, error: Record<string, unknown> | undefined) {
  const errorDetails = record(error?.details), after = record(errorDetails?.after_action)
  const details = { ...record(after?.details), ...record(data?.details), ...errorDetails }
  const verification: NonNullable<ActionReceipt['verification']> = {}
  for (const key of ['verification_scope', 'verification_reason', 'application_commit'] as const) {
    if (typeof details[key] === 'string') verification[key] = details[key]
  }
  if (typeof details.postcondition_satisfied === 'boolean') verification.postcondition_satisfied = details.postcondition_satisfied
  const state = record(errorDetails?.post_state) ?? record(data?.post_state) ?? record(after?.post_state)
  if (state) verification.post_state = structuredClone(state)
  return { verification, details, after }
}
export function normalizeNativeActionReceipt(
  meta: Omit<ActionReceipt, 'delivery' | 'effect' | 'error'>,
  value: unknown,
  evidence?: { dispatch?: 'not_started' | 'started'; effectEvidence?: { state: NonNullable<ActionReceipt['effect']>; source: 'controls' | 'screenshot' | 'target_state' } },
): ActionReceipt {
  const envelope = record(value), data = record(envelope?.data), error = record(envelope?.error)
  const counts = countDelivery(record(error?.details)?.input) ?? countDelivery(record(data?.details)?.input)
  const disposition = record(error?.disposition) ?? record(data?.disposition) ?? record(envelope?.disposition)
  const native = disposition?.delivery
  const delivery = native === 'delivery_uncertain' ? 'unknown' : counts ?? (native === 'not_delivered' ? 'not_sent'
    : native === 'delivered_unverified' || native === 'delivered_verified' ? 'delivered'
      : evidence?.dispatch === 'not_started' ? 'not_sent' : 'unknown')
  const { verification, details, after } = nativeVerification(data, error)
  const scoped = verification.verification_scope === 'element_value' || verification.verification_scope === 'element_state'
  // This existing core error shape is produced only by a failed semantic write postcondition.
  // Physical text mismatch remains a soft native result: normalization/partial input is not injection failure.
  const semanticMismatch = meta.route === 'uia' && error?.code === 'ACTION_FAILED' && (
    (scoped && verification.postcondition_satisfied === false) ||
    (details.kind === 'post_action_verification' && verification.post_state && (after?.action === 'set-value' || after?.action === 'clear'))
  )
  const effect = evidence?.effectEvidence?.state ?? (semanticMismatch ? 'contradicted'
    : !error && envelope?.ok !== false && native === 'delivered_verified' && scoped ? 'verified' : 'not_verified')
  return {
    ...structuredClone(meta), delivery, effect,
    ...(Object.keys(verification).length ? { verification } : {}),
    ...(error || envelope?.ok === false ? { error: { code: record(error?.details)?.kind === 'observation_stale' ? 'observation_stale' : typeof error?.code === 'string' ? error.code : 'ACTION_FAILED', message: typeof error?.message === 'string' ? error.message : 'Native action failed' } } : {}),
  }
}

/** Validate an executor's observed prefix; never infer successful missing steps. */
export function summarizeBatchPrefix(total: number, receipts: readonly ActionReceipt[]): ExecutionResult {
  if (!Number.isSafeInteger(total) || total < 0 || receipts.length > total) throw new UnifiedComputerUseError('bad_args', 'Invalid batch receipt count')
  let failed: number | undefined
  for (const [index, receipt] of receipts.entries()) {
    if (receipt.index !== index || failed !== undefined) throw new UnifiedComputerUseError('bad_args', 'Batch results must be an ordered prefix ending at its first failure or unknown delivery')
    if (receipt.delivery !== 'delivered' || receipt.error || receipt.effect === 'contradicted') failed = index
  }
  return { receipts: structuredClone([...receipts]), completed: failed ?? receipts.length,
    ...(failed === undefined ? {} : { failed_index: failed }), remaining: total - receipts.length }
}
