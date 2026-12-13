import type { AgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import type { CuCallToolResult } from '../../vendor/computer-use-mcp/toolCalls.js'
import type { CoordinateMode, UnifiedTeachingCallbacks } from '../../vendor/computer-use-mcp/types.js'
import { summarizeMissingBatchReceipts, UnifiedComputerUseError, type ExecutionPlan, type UnifiedAction } from './unifiedProtocol.js'
import type { createUnifiedCoordinator } from './unifiedCoordinator.js'

type Options = {
  coordinator: ReturnType<typeof createUnifiedCoordinator>
  nativeExecutor: (input: AgentDesktopInput) => Promise<CuCallToolResult>
  legacyDispatcher: (name: string, args: unknown) => Promise<CuCallToolResult>
  coordinateMode: CoordinateMode
  getSelectedDisplayId?: () => number | undefined
  observeScreenshot?: () => Promise<CuCallToolResult>
  hasHeldInput?: () => boolean
  cancel: () => Promise<void>
}
const imageActions = new Set(['left_click', 'double_click', 'triple_click', 'right_click', 'middle_click', 'scroll', 'mouse_move', 'left_click_drag', 'zoom'])
const clicks = { left_click: ['left', 1], double_click: ['left', 2], triple_click: ['left', 3],
  right_click: ['right', 1], middle_click: ['middle', 1] } as const
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function text(value: Record<string, unknown>, key: string): string {
  if (typeof value[key] !== 'string') throw new UnifiedComputerUseError('bad_args', `${key} must be a string`)
  return value[key]
}
function json(value: unknown, isError = false): CuCallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) }
}
function parsed(result: CuCallToolResult): Record<string, unknown> {
  const first = result.content.find(item => item.type === 'text')
  if (first?.type !== 'text') throw new Error('Unified execution returned no structured evidence')
  const value = record(JSON.parse(first.text))
  if (!value) throw new Error('Unified execution returned invalid evidence')
  return value
}

/** Shape projection only: delivery/prefix decisions belong to the coordinator. */
function legacyBatchResult(result: CuCallToolResult, actions: Array<Record<string, unknown>>): CuCallToolResult {
  let execution = parsed(result)
  if (!Array.isArray(execution.receipts)) {
    const delivery = record(execution.error)?.delivery === 'not_sent' ? 'not_sent' : 'unknown'
    execution = { ...execution, ...summarizeMissingBatchReceipts(actions.length, delivery) }
  }
  const receipts = execution.receipts as Array<Record<string, unknown>>
  const completed = receipts.slice(0, typeof execution.completed === 'number' ? execution.completed : 0).map(receipt => ({
    index: receipt.index, action: actions[receipt.index as number]?.action, ok: true,
    output: 'Input sent; application effect is unverified.',
  }))
  const failedIndex = execution.failed_index
  const failedReceipt = typeof failedIndex === 'number' ? receipts.find(receipt => receipt.index === failedIndex) : undefined
  return json({ completed,
    ...(failedReceipt ? { failed: { index: failedIndex, action: actions[failedIndex as number]?.action, ok: false,
      output: record(failedReceipt.error)?.message ?? 'Input delivery is unconfirmed; inspect the target before continuing.' } } : {}),
    ...(execution.remaining !== undefined ? { remaining: execution.remaining } : {}),
    ...(execution.unconfirmed_steps !== undefined ? { unconfirmed_steps: execution.unconfirmed_steps } : {}),
    execution,
  }, result.isError === true || execution.ok === false)
}

/** Called only inside the existing host queue/guard. Undefined preselects the
 *  original dispatcher before input; an executed failure can never fall back. */
export function createUnifiedLegacyAdapter(options: Options) {
  const { coordinator, nativeExecutor, legacyDispatcher } = options
  const planFor = (actions: Array<Record<string, unknown>>): ExecutionPlan | undefined => {
    const observation = options.coordinateMode === 'pixels' && actions.some(action => imageActions.has(String(action.action)))
      ? coordinator.session.getLegacyPointerObservation() : coordinator.session.getCurrentObservation()
    if (options.hasHeldInput?.() || options.coordinateMode !== 'pixels') return undefined
    // Unported actions keep their original semantics as one preselected route.
    if (actions.some(action => !Object.hasOwn(clicks, String(action.action)) && action.action !== 'type' && action.action !== 'key' && action.action !== 'scroll')) return undefined
    const hasPoint = actions.some(action => Object.hasOwn(clicks, String(action.action)) || action.action === 'scroll')
    if (hasPoint && (observation?.kind !== 'screenshot' || record(observation.image?.capture)?.source === 'legacy_windows')) return undefined
    if (actions.length > 100 || actions.reduce((count, action) => count + (action.action === 'key' && typeof action.repeat === 'number' ? action.repeat : 1), 0) > 100) return undefined
    const steps: UnifiedAction[] = actions.map(action => {
      const name = String(action.action)
      if (name === 'type') return { action: 'type', text: text(action, 'text') }
      if (name === 'key') return { action: 'key', keys: text(action, 'text'),
        ...(action.repeat === undefined ? {} : { repeat: action.repeat as number }) }
      const coordinate = action.coordinate
      if (!Array.isArray(coordinate) || coordinate.length !== 2) throw new UnifiedComputerUseError('bad_args', 'coordinate must be an array of length 2')
      const target = { kind: 'point' as const, observation_id: observation!.observation_id,
        x: coordinate[0] as number, y: coordinate[1] as number }
      if (name === 'scroll') return { action: 'scroll', target,
        direction: action.scroll_direction as 'up' | 'down' | 'left' | 'right', amount: action.scroll_amount as number }
      const [button, count] = clicks[name as keyof typeof clicks]
      const modifiers = action.text === undefined ? undefined : text(action, 'text').split('+').map(key => key.trim()).filter(Boolean)
      return { action: 'click', target, button, count, ...(modifiers ? { modifiers } : {}) }
    })
    // Validate the same schema/source now and again after Next at execution.
    return coordinator.session.validatePlan({ ...(hasPoint ? { observation_id: observation!.observation_id } : {}), steps })
  }
  const failure = (error: unknown, actions: Array<Record<string, unknown>>) => {
    const known = error instanceof UnifiedComputerUseError
    return legacyBatchResult(json({ ok: false, error: { code: known ? error.code : 'ACTION_FAILED',
      message: error instanceof Error ? error.message : String(error), delivery: known ? 'not_sent' : 'unknown' } }, true), actions)
  }
  const execute = async (plan: ExecutionPlan, actions: Array<Record<string, unknown>>) => {
    // A previously prepared native route cannot cross newly held legacy input.
    if (options.hasHeldInput?.()) return failure(new UnifiedComputerUseError('unsupported',
      'Legacy keys or mouse buttons became held after planning; release them before starting a native sequence'), actions)
    return legacyBatchResult(await coordinator.execute('computer_batch', plan, nativeExecutor), actions)
  }
  const teaching: UnifiedTeachingCallbacks = {
    async prepare(value, anchor) {
      const actions = structuredClone(value)
      const plan = actions.length ? planFor(actions) : undefined
      const observation = options.coordinateMode === 'pixels' && (anchor || actions.some(action => imageActions.has(String(action.action))))
        ? coordinator.session.getLegacyPointerObservation() : undefined
      const unifiedAnchor = anchor && observation?.kind === 'screenshot'
        ? coordinator.session.resolvePoint({ kind: 'point', observation_id: observation.observation_id, x: anchor[0], y: anchor[1] }) : undefined
      return { ...(unifiedAnchor ? { anchorLogical: unifiedAnchor } : anchor ? { legacyAnchor: true as const } : {}),
        execute: async () => {
          try {
            if (observation) coordinator.session.assertCurrentObservation(observation.observation_id)
            return !actions.length ? json({ completed: [] }) : plan
              ? await execute(plan, actions) : await legacyDispatcher('computer_batch', { actions })
          } catch (error) { return failure(error, actions) }
        },
      }
    },
    observe: async () => {
      if (options.hasHeldInput?.()) return legacyDispatcher('screenshot', {});
      const result = await (options.observeScreenshot?.() ?? coordinator.execute('computer_observe', { kind: 'screenshot' }, nativeExecutor))
      return result.isError ? result : { ...result, screenshot: coordinator.getLegacyScreenshot() }
    },
    cancel: options.cancel,
  }
  return {
    teaching,
    async dispatch(name: string, value: unknown): Promise<CuCallToolResult | undefined> {
      const args = record(value) ?? {}
      const actions = name === 'computer_batch' && Array.isArray(args.actions)
        ? args.actions.map(value => record(value) ?? {}) : [{ ...args, action: name }]
      try {
        if (name === 'computer_batch') {
          if (Object.hasOwn(args, 'actions') && Object.hasOwn(args, 'steps')) throw new UnifiedComputerUseError('bad_args', 'actions and steps are mutually exclusive')
          if (!Object.hasOwn(args, 'actions')) return undefined
          if (!Array.isArray(args.actions) || !args.actions.length) return undefined
        }
        if (name === 'screenshot') return options.hasHeldInput?.() ? undefined : await teaching.observe()
        const plan = planFor(actions)
        if (!plan) return undefined
        const result = await execute(plan, actions)
        if (name === 'computer_batch' || result.isError) return result
        const message = name === 'type'
          ? 'Text input sent; insertion in the application is unverified. Check the field before submitting; do not resend blindly.'
          : name === 'key' ? 'Key input sent; its effect in the application is unverified. Check the target before continuing.'
            : name === 'scroll' ? 'Scrolled.' : 'Mouse click sent; its effect in the application is unverified.'
        return { ...result, content: [{ type: 'text', text: message }, ...result.content] }
      } catch (error) {
        return failure(error, actions)
      }
    },
  }
}
