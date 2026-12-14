import type { CuCallToolResult } from '../../vendor/computer-use-mcp/toolCalls.js'
import type { ScreenshotResult } from '../../vendor/computer-use-mcp/executor.js'
import { parseAgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import { isAgentDesktopHelp } from './desktopArguments.js'
import type { AgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import {
  normalizeNativeActionReceipt, parseUnifiedToolInput, summarizeBatchPrefix, summarizeMissingBatchReceipts, UnifiedComputerUseError,
  type ActionReceipt, type NativeCommandProgress, type NativeBatchProgress, type NativeObservationBinding, type ExecutionPlan, type UnifiedAction, type UnifiedToolName,
} from './unifiedProtocol.js'
import { createUnifiedSession } from './unifiedSession.js'

export type NativeExecutor = (input: AgentDesktopInput, observation?: NativeObservationBinding) => Promise<CuCallToolResult>
type NativeStep = { command: string; args: Record<string, unknown>; originalIndex: number; route: ActionReceipt['route'] }
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function envelope(result: CuCallToolResult): Record<string, unknown> {
  const text = result.content.find(item => item.type === 'text')
  if (text?.type !== 'text') throw new Error('Native desktop returned no structured result')
  const value = record(JSON.parse(text.text))
  if (!value || typeof value.ok !== 'boolean') throw new Error('Native desktop returned an invalid envelope')
  return value
}
function json(value: unknown, images: CuCallToolResult['content'] = []): CuCallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }, ...images], ...(record(value)?.ok === false ? { isError: true } : {}) }
}
/** Already called inside the host queue/request guard. Never reacquires that queue. */
export function createUnifiedCoordinator(sessionId: string) {
  const session = createUnifiedSession(sessionId)
  let legacyDisplayAlias: { observation_id: string; display_id: number } | undefined
  let selectedDisplay: { id: string } | undefined
  const nativeObservation = (): NativeObservationBinding | undefined => {
    const current = session.getCurrentObservation()
    if (!current) return undefined
    session.assertCurrentObservation(current.observation_id)
    if (current.image) {
      if ('source' in current.image.capture) throw new UnifiedComputerUseError('unsupported', 'Legacy capture cannot provide a native input guard; take a native observation before choosing native input')
      return { observation_id: current.observation_id, capture: current.image.capture }
    }
    return { observation_id: current.observation_id, snapshot_id: current.controls!.snapshot_id }
  }
  const nativeSteps = (plan: ExecutionPlan): NativeStep[] => {
    const entries: NativeStep[] = []
    const push = (index: number, command: string, args: Record<string, unknown>, route: ActionReceipt['route']) => entries.push({ command, args, originalIndex: index, route })
    for (const [index, step] of plan.steps.entries()) {
      const target = 'target' in step ? step.target : undefined
      if (step.action === 'click') {
        if (step.target.kind === 'point') {
          const point = session.resolvePoint(step.target)
          push(index, 'mouse-click', { xy: `${point.x},${point.y}`, button: step.button ?? 'left', count: step.count ?? 1, modifiers: step.modifiers ?? [] }, 'keyboard_mouse')
        } else {
          if (step.button === 'middle' || (step.modifiers?.length ?? 0) > 0 || (step.button === 'right' && (step.count ?? 1) !== 1)) throw new UnifiedComputerUseError('bad_args', 'This control click combination is unsupported; observe an image point before choosing physical input')
          const command = step.button === 'right' ? 'right-click' : step.count === 2 ? 'double-click' : step.count === 3 ? 'triple-click' : 'click'
          push(index, command, { ref_id: session.resolveRef(step.target) }, command === 'click' ? 'uia' : 'keyboard_mouse')
        }
      } else if (step.action === 'type') {
        if (target?.kind === 'ref') push(index, step.mode === 'replace' ? 'set-value' : 'type', { ref_id: session.resolveRef(target), [step.mode === 'replace' ? 'value' : 'text']: step.text }, step.mode === 'replace' ? 'uia' : 'keyboard_mouse')
        else push(index, 'text-input', { text: step.text, ...(target?.kind === 'window' ? { window_id: target.window_id } : session.getTarget() ? { window_id: session.getTarget()!.window_id } : {}) }, 'keyboard_mouse')
      } else if (step.action === 'key') {
        if (step.hold_ms !== undefined) throw new UnifiedComputerUseError('unsupported', 'Key holds require the preselected compatibility route')
        const windowId = step.window_id ?? session.getTarget()?.window_id
        for (let count = 0; count < (step.repeat ?? 1); count++) push(index, 'press', { combo: step.keys, ...(windowId ? { window_id: windowId } : {}) }, 'keyboard_mouse')
      } else if (step.action === 'move') {
        const point = session.resolvePoint(step.target)
        push(index, 'mouse-move', { xy: `${point.x},${point.y}` }, 'keyboard_mouse')
      } else if (step.action === 'wait') push(index, 'wait', { ms: step.ms }, 'none')
      else if (step.action === 'drag') throw new UnifiedComputerUseError('unsupported', 'Drag requires the preselected compatibility route')
      else if (step.target.kind === 'ref') push(index, 'scroll', { ref_id: session.resolveRef(step.target), direction: step.direction, amount: step.amount }, 'uia')
      else {
        const point = session.resolvePoint(step.target)
        push(index, 'mouse-wheel', { x: point.x, y: point.y, dx: step.direction === 'left' ? -step.amount : step.direction === 'right' ? step.amount : 0, dy: step.direction === 'up' ? step.amount : step.direction === 'down' ? -step.amount : 0 }, 'keyboard_mouse')
      }
    }
    if (entries.length > 100) throw new UnifiedComputerUseError('bad_args', 'Expanded native batch exceeds 100 entries; split the sequence')
    return entries
  }
  const observe = async (value: unknown, execute: NativeExecutor): Promise<CuCallToolResult> => {
    const input = parseUnifiedToolInput('computer_observe', value)
    if (input.scope === 'desktop') session.clearTarget()
    if (input.kind === 'windows' || input.kind === 'displays' || input.kind === 'apps') {
      const result = await execute({ command: input.kind === 'windows' ? 'list-windows' : input.kind === 'apps' ? 'list-apps' : 'list-displays', ...(input.app ? { args: ['--app', input.app] } : {}) })
      const response = envelope(result)
      return response.ok ? json({ ok: true, kind: input.kind, [input.kind]: response.data }) : result
    }
    if (input.kind === 'controls') {
      if (input.display_id) throw new UnifiedComputerUseError('bad_args', 'Controls require a window, not a display target')
      const windowId = input.window_id ?? session.getTarget()?.window_id
      const result = await execute({ command: 'snapshot', args: windowId ? ['--window-id', windowId] : [] })
      const response = envelope(result), data = record(response.data)
      if (!response.ok || !data) return result
      // Native snapshot has id/title only. Do not invent a PID or issue another enumeration.
      const observedWindow = record(data.window)
      if (typeof observedWindow?.id === 'string') session.setTargetWindowId(observedWindow.id)
      const observation = session.recordControls({ snapshot_id: data.snapshot_id })
      return json({ ok: true, observation, snapshot: data })
    }
    const args: string[] = []
    const windowId = input.window_id ?? session.getTarget()?.window_id
    if (input.display_id) args.push('--display-id', input.display_id)
    else if (!windowId && selectedDisplay) args.push('--display-id', selectedDisplay.id)
    if (windowId) args.push('--target-window-id', windowId)
    const result = await execute({ command: 'screenshot', args })
    const response = envelope(result), data = record(response.data)
    if (!response.ok || !data) return result
    const image = result.content.find(item => item.type === 'image')
    const observation = session.recordScreenshot({ width: data.width, height: data.height, capture: data.capture }, image?.type === 'image' ? { data: image.data, mimeType: image.mimeType } : undefined)
    const target = observation.image!.capture.target
    if (input.display_id && (target.kind !== 'display' || target.id !== input.display_id)) {
      session.invalidateObservation('display_changed')
      throw new UnifiedComputerUseError('observation_stale', 'Display selection changed during capture; observe again')
    }
    if (target.kind === 'display') selectedDisplay = { id: target.id }
    return json({ ok: true, observation }, result.content.filter(item => item.type === 'image'))
  }
  const executePlan = async (plan: ExecutionPlan, execute: NativeExecutor): Promise<CuCallToolResult> => {
    session.validatePlan(plan)
    const currentCapture = session.getCurrentObservation()?.image?.capture
    if (currentCapture && 'source' in currentCapture && currentCapture.source === 'legacy_windows' && plan.steps.some(step => 'target' in step && step.target?.kind === 'point')) {
      throw new UnifiedComputerUseError('unsupported', 'This image belongs to a legacy held-input operation. Release held input and take a native observation before using formal image points')
    }
    const entries = nativeSteps(plan)
    const observation = entries.some(entry => entry.route !== 'none') ? nativeObservation() : undefined
    const result = await execute({ command: 'batch', args: [JSON.stringify(entries.map(({ command, args }) => ({ command, args }))), '--stop-on-error'], headed: entries.some(entry => entry.route === 'keyboard_mouse') }, observation)
    const response = envelope(result), data = record(response.data)
    if (!Array.isArray(data?.results)) {
      const aggregate = normalizeNativeActionReceipt({ index: 0, action: 'batch', route: 'none', backend: 'agent_desktop' }, response)
      return json({ ok: false, ...summarizeMissingBatchReceipts(plan.steps.length, aggregate.delivery),
        error: aggregate.error ?? { code: 'NATIVE_CONTRACT', message: 'Batch returned no per-step execution evidence' } })
    }
    const nativeResults = data.results
    const progress = new Map<number, NativeCommandProgress>()
    for (const entry of entries) {
      const current = progress.get(entry.originalIndex) ?? { expected_commands: 0, returned_commands: 0, completed_commands: 0 }
      current.expected_commands++
      progress.set(entry.originalIndex, current)
    }
    const receipts: ActionReceipt[] = []
    for (const [nativeIndex, raw] of nativeResults.entries()) {
      const entry = entries[nativeIndex]
      if (!entry) return json({ ok: false, receipts, error: { code: 'NATIVE_CONTRACT', message: 'Native batch returned more entries than submitted', delivery: 'unknown' } })
      const step = plan.steps[entry.originalIndex]!
      const details = record(record(raw)?.data)
      const mechanisms = Array.isArray(details?.steps) ? details.steps : []
      const route = mechanisms.some(item => record(item)?.mechanism === 'physical_synthetic') ? 'keyboard_mouse' : entry.route
      const receipt = normalizeNativeActionReceipt({ index: entry.originalIndex, action: step.action, ...('target' in step && step.target ? { target: step.target } : {}), route, backend: 'agent_desktop' }, raw)
      // A successful pause reports its completed duration, not SendInput events.
      if (step.action === 'wait' && record(raw)?.ok === true && details?.waited_ms === step.ms) receipt.delivery = 'delivered'
      if (receipt.error?.code === 'observation_stale') session.invalidateObservation('native_observation_stale')
      const currentProgress = progress.get(entry.originalIndex)!
      currentProgress.returned_commands++
      if (record(raw)?.execution === 'completed' || receipt.delivery === 'delivered') currentProgress.completed_commands++
      const previous = receipts.at(-1)
      if (previous?.index === receipt.index) {
        if (previous.delivery !== receipt.delivery) receipt.delivery = 'unknown'
        receipts[receipts.length - 1] = receipt
      } else receipts.push(receipt)
    }
    for (const receipt of receipts) {
      const currentProgress = progress.get(receipt.index)!
      if (currentProgress.expected_commands > 1) receipt.native_progress = { ...currentProgress }
      if (currentProgress.returned_commands < currentProgress.expected_commands && receipt.delivery === 'delivered') {
        receipt.delivery = 'unknown'
        receipt.error = { code: 'BATCH_INCOMPLETE', message: `Only ${currentProgress.returned_commands} of ${currentProgress.expected_commands} native commands returned for this action; do not replay the repeated action` }
      }
    }
    const nativeProgress: NativeBatchProgress = {
      expected_commands: entries.length, returned_commands: nativeResults.length,
      completed_commands: typeof data.completed_entries === 'number' ? data.completed_entries : [...progress.values()].reduce((sum, value) => sum + value.completed_commands, 0),
      ...(typeof data.not_started_entries === 'number' ? { not_started_commands: data.not_started_entries } : {}),
      ...(record(data.stopped) ? { stopped: record(data.stopped)! } : {}),
    }
    const progressEvidence = entries.length !== plan.steps.length || data.stopped ? { native_progress: nativeProgress } : {}
    try {
      const summary = summarizeBatchPrefix(plan.steps.length, receipts)
      return json({ ok: !result.isError && response.ok && summary.failed_index === undefined && summary.remaining === 0, ...summary, ...progressEvidence })
    } catch {
      // Preserve actually returned tail results instead of claiming the native side stopped.
      return json({ ok: false, receipts, remaining: Math.max(0, plan.steps.length - receipts.length), ...progressEvidence, error: { code: 'NATIVE_CONTRACT', message: 'Native batch continued after a failed or uncertain step; inspect the returned receipts before any further action', delivery: 'unknown' } })
    }
  }
  const getLegacyScreenshot = (): ScreenshotResult | undefined => {
    const current = session.getCurrentObservation()
    if (!current?.image || current.invalidated) return undefined
    const { width, height, capture } = current.image
    return { base64: session.getScreenshotAsset()?.data ?? '', width, height,
      displayWidth: capture.bounds.width, displayHeight: capture.bounds.height,
      originX: capture.bounds.x, originY: capture.bounds.y,
      ...(capture.target.kind === 'legacy_display' && capture.target.display_id !== undefined ? { displayId: capture.target.display_id } : legacyDisplayAlias?.observation_id === current.observation_id ? { displayId: legacyDisplayAlias.display_id } : {}) }
  }
  const setLegacyDisplayId = (displayId: number) => {
    const current = session.getCurrentObservation()
    if (!Number.isInteger(displayId) || displayId < 0 || current?.kind !== 'screenshot' || current.invalidated) throw new UnifiedComputerUseError('bad_args', 'Legacy display alias needs a current screenshot and actual display identity')
    legacyDisplayAlias = { observation_id: current.observation_id, display_id: displayId }
  }
  const observeLegacyScreenshot = async (displayId: number | undefined, getDisplay: (id: number) => Promise<{ width: number; height: number; originX: number; originY: number }>, execute: NativeExecutor): Promise<CuCallToolResult> => {
    if (displayId === undefined) return observe({ kind: 'screenshot' }, execute)
    const geometry = await getDisplay(displayId)
    const listed = envelope(await execute({ command: 'list-displays' }))
    if (!listed.ok || !Array.isArray(listed.data)) return json(listed)
    const matches = listed.data.map((value, index) => ({ display: record(value), index })).filter(({ display }) => {
      const bounds = record(display?.bounds)
      return bounds?.x === geometry.originX && bounds.y === geometry.originY && bounds.width === geometry.width && bounds.height === geometry.height
    })
    if (matches.length !== 1) throw new UnifiedComputerUseError('bad_args', 'Legacy selected display cannot be uniquely matched to native physical geometry')
    const result = await executeRaw({ command: 'screenshot', args: ['--screen', String(matches[0]!.index)] }, execute)
    const current = session.getCurrentObservation(), bounds = current?.image?.capture.bounds
    if (bounds?.x !== geometry.originX || bounds.y !== geometry.originY || bounds.width !== geometry.width || bounds.height !== geometry.height) {
      session.invalidateObservation('display_changed')
      return json({ ok: false, error: { code: 'observation_stale', message: 'Display geometry changed during capture', delivery: 'not_sent' } })
    }
    setLegacyDisplayId(displayId)
    return result
  }
  const executeCompatibility = async (name: string, args: unknown, dispatch: (name: string, args: unknown) => Promise<CuCallToolResult>): Promise<CuCallToolResult> => {
    const result = await dispatch(name, args)
    return { ...result, content: [...result.content, { type: 'text', text: JSON.stringify({ computer_use: { route: 'compatibility', backend: 'legacy_windows', delivery: 'unknown' }, ...(result.isError ? { computer_use_error: true } : {}) }) }] }
  }
  const executeRaw = async (value: unknown, execute: NativeExecutor): Promise<CuCallToolResult> => {
    const input = parseAgentDesktopInput(value)
    const guarded = new Set(['click', 'double-click', 'triple-click', 'right-click', 'type', 'text-input', 'set-value', 'clear', 'focus', 'select', 'toggle', 'check', 'uncheck', 'expand', 'collapse', 'scroll', 'scroll-to', 'press', 'hover', 'drag', 'mouse-move', 'mouse-click', 'mouse-wheel'])
    const needsGuard = !isAgentDesktopHelp(input) && (guarded.has(input.command) || (input.command === 'batch' && (input.args ?? []).some(arg => {
      try { const entries: unknown = JSON.parse(arg); return Array.isArray(entries) && entries.some(entry => guarded.has(String(record(entry)?.command))) } catch { return false }
    })))
    const result = await execute(input, needsGuard ? nativeObservation() : undefined)
    if (isAgentDesktopHelp(input)) return result
    const response = envelope(result)
    const images = result.content.filter(item => item.type === 'image')
    let imageIndex = 0
    const receipts: ActionReceipt[] = []
    const changedWindow = new Set(['launch', 'close-app', 'focus-window', 'resize-window', 'move-window', 'minimize', 'maximize', 'restore', 'open-system-surface'])
    const physical = new Set(['type', 'text-input', 'press', 'double-click', 'triple-click', 'right-click', 'hover', 'drag', 'mouse-move', 'mouse-click', 'mouse-wheel', 'key-down', 'key-up', 'mouse-down', 'mouse-up'])
    const semantic = new Set(['click', 'set-value', 'clear', 'focus', 'select', 'toggle', 'check', 'uncheck', 'expand', 'collapse', 'scroll', 'scroll-to'])
    const accept = (entry: Record<string, unknown>, index: number) => {
      const data = record(entry.data), command = String(entry.command)
      const image = entry.ok === true && (data?.image_delivered === true || command === 'screenshot') ? images[imageIndex++] : undefined
      if (entry.ok === true && data) {
        if (command === 'session' && data.ended_at) { session.clear(); selectedDisplay = undefined; legacyDisplayAlias = undefined }
        else if (command === 'screenshot') {
          if (data.capture) {
            const observation = session.recordScreenshot({ width: data.width, height: data.height, capture: data.capture }, image?.type === 'image' ? { data: image.data, mimeType: image.mimeType } : undefined)
            response.observation = observation
            if (observation.image!.capture.target.kind === 'display') selectedDisplay = { id: observation.image!.capture.target.id }
          } else session.noteUnlocatedScreenshot('capture_geometry_unavailable')
        } else if (typeof data.snapshot_id === 'string') {
          const window = record(data.window)
          if (typeof window?.id === 'string') session.setTargetWindowId(window.id)
          response.observation = session.recordControls({ snapshot_id: data.snapshot_id })
        } else if (changedWindow.has(command)) session.invalidateObservation(`window_changed:${command}`)
      }
      if (record(record(entry.error)?.details)?.kind === 'observation_stale') session.invalidateObservation('native_observation_stale')
      if (physical.has(command) || semantic.has(command) || changedWindow.has(command)) {
        const mechanisms = Array.isArray(data?.steps) ? data.steps : []
        const route = physical.has(command) || mechanisms.some(item => record(item)?.mechanism === 'physical_synthetic') ? 'keyboard_mouse' : 'uia'
        receipts.push(normalizeNativeActionReceipt({ index, action: command, route, backend: 'agent_desktop' }, entry))
      }
    }
    if (response.command === 'batch' && Array.isArray(record(response.data)?.results)) {
      for (const [index, item] of (record(response.data)!.results as unknown[]).entries()) { const entry = record(item); if (entry) accept(entry, index) }
    } else accept(response, 0)
    if (response.observation) response.observation = session.getCurrentObservation()
    if (receipts.length) response.computer_use = { receipts }
    return { ...result, content: [{ type: 'text', text: JSON.stringify(response) }, ...result.content.filter(item => item.type !== 'text')] }
  }
  return {
    session, getLegacyScreenshot, executeRaw, observeLegacyScreenshot, setLegacyDisplayId, executeCompatibility,
    recordLegacyScreenshot: session.recordLegacyScreenshot,
    executePlan,
    async execute(name: UnifiedToolName, value: unknown, execute: NativeExecutor): Promise<CuCallToolResult> {
      try {
        if (name === 'computer_observe') return await observe(value, execute)
        if (!['computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_batch'].includes(name)) throw new UnifiedComputerUseError('unsupported', 'This capability requires the formal capability dispatcher')
        const parsed = parseUnifiedToolInput(name, value)
        const plan = name === 'computer_batch' ? parsed as ExecutionPlan : {
          ...('target' in parsed && parsed.target && 'observation_id' in parsed.target ? { observation_id: parsed.target.observation_id } : {}),
          steps: [{ action: name.slice('computer_'.length), ...parsed } as UnifiedAction],
        }
        return await executePlan(plan, execute)
      } catch (error) {
        const known = error instanceof UnifiedComputerUseError
        return json({ ok: false, error: { code: known ? error.code : 'ACTION_FAILED', message: error instanceof Error ? error.message : String(error), delivery: known ? 'not_sent' : 'unknown' } })
      }
    },
    clear() { session.clear(); selectedDisplay = undefined; legacyDisplayAlias = undefined },
  }
}
