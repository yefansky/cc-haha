import type { CuCallToolResult } from '../../vendor/computer-use-mcp/toolCalls.js'
import type { createUnifiedCoordinator, NativeExecutor } from './unifiedCoordinator.js'
import { parseUnifiedToolInput, UnifiedComputerUseError, type ExecutionPlan, type PointTarget, type UnifiedAction, type UnifiedToolName } from './unifiedProtocol.js'

type Options = {
  coordinator: ReturnType<typeof createUnifiedCoordinator>
  nativeExecutor: NativeExecutor
  legacyDispatcher: (name: string, args: unknown) => Promise<CuCallToolResult>
  hasHeldInput: () => boolean
}
function structured(result: CuCallToolResult): Record<string, unknown> | undefined {
  const text = result.content.find(item => item.type === 'text')
  if (text?.type !== 'text') return undefined
  try { const value: unknown = JSON.parse(text.text); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined } catch { return undefined }
}
function json(value: unknown, result?: CuCallToolResult): CuCallToolResult {
  return { ...result, content: [{ type: 'text', text: JSON.stringify(value) }, ...(result?.content.filter(item => item.type !== 'text') ?? [])] }
}
/** Legacy zoom emits JPEG; PNG is also accepted for native/fixture images.
 * Read encoded dimensions so the transform never guesses a resize ratio. */
function imageDimensions(base64: string): { width: number; height: number } {
  if (base64.length > 24 * 1024 * 1024) throw new Error('Zoom image exceeds the image limit')
  const bytes = Buffer.from(base64, 'base64')
  const checked = (width: number, height: number) => {
    if (width <= 0 || height <= 0) throw new Error('Zoom image dimensions must be positive')
    return { width, height }
  }
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString('ascii', 12, 16) === 'IHDR') return checked(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset < bytes.length) {
      if (bytes[offset++] !== 0xff) break
      while (bytes[offset] === 0xff) offset++
      const marker = bytes[offset++]
      if (marker === undefined || marker === 0xda || marker === 0xd9) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) break
      const length = bytes.readUInt16BE(offset)
      if (length < 2 || offset + length > bytes.length) break
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7) return checked(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))
      offset += length
    }
  }
  throw new Error('Zoom returned no supported image dimensions')
}

/** Parameter projection inside the existing wrapper queue/guard. All state,
 *  coordinates and native receipt decisions remain with the coordinator. */
export function createUnifiedCapabilities(options: Options) {
  const { coordinator, nativeExecutor } = options
  const compatibility = async (name: string, args: unknown, extra?: Record<string, unknown>) => {
    const result = await coordinator.executeCompatibility(name, args, options.legacyDispatcher)
    return json({ ok: !result.isError, data: structured(result) ?? result.content.filter(item => item.type === 'text'),
      computer_use: { route: 'compatibility', backend: 'legacy_windows', delivery: 'unknown' }, ...extra }, result)
  }
  const assertNative = () => {
    if (options.hasHeldInput()) throw new UnifiedComputerUseError('unsupported', 'Release legacy held input before choosing a native capability')
  }
  const legacyPoint = (target: PointTarget): [number, number] => {
    coordinator.session.resolvePoint(target) // Sole authority validates origin and current source.
    return [target.x, target.y] // Binder converts this image projection exactly once.
  }
  const legacyAction = (step: UnifiedAction): Record<string, unknown> => {
    if (step.action === 'wait') return { action: 'wait', duration: step.ms / 1000 }
    if (step.action === 'key') {
      if (step.window_id) throw new UnifiedComputerUseError('unsupported', 'A compatibility sequence cannot constrain a keyboard action to a window')
      return step.hold_ms !== undefined ? { action: 'hold_key', text: step.keys, duration: step.hold_ms / 1000 }
        : { action: 'key', text: step.keys, ...(step.repeat === undefined ? {} : { repeat: step.repeat }) }
    }
    if (step.action === 'type') {
      if (step.target || step.mode === 'replace') throw new UnifiedComputerUseError('unsupported', 'Control/window text targets cannot be projected into a compatibility sequence')
      return { action: 'type', text: step.text }
    }
    if (step.action === 'drag') return { action: 'left_click_drag', coordinate: legacyPoint(step.to), ...(step.from ? { start_coordinate: legacyPoint(step.from) } : {}) }
    if (step.target.kind !== 'point') throw new UnifiedComputerUseError('unsupported', 'A compatibility sequence cannot use control refs')
    const coordinate = legacyPoint(step.target)
    if (step.action === 'move') return { action: 'mouse_move', coordinate }
    if (step.action === 'scroll') return { action: 'scroll', coordinate, scroll_direction: step.direction, scroll_amount: step.amount }
    const button = step.button ?? 'left', count = step.count ?? 1
    if (button !== 'left' && count !== 1) throw new UnifiedComputerUseError('unsupported', 'Compatibility non-left repeated clicks are unavailable')
    return { action: button === 'left' ? count === 3 ? 'triple_click' : count === 2 ? 'double_click' : 'left_click' : button === 'right' ? 'right_click' : 'middle_click', coordinate,
      ...(step.modifiers?.length ? { text: step.modifiers.join('+') } : {}) }
  }
  const compatPlan = async (plan: ExecutionPlan) => {
    coordinator.session.validatePlan(plan)
    const actions = plan.steps.map(legacyAction) // All route/shape failures precede input.
    return compatibility('computer_batch', { actions })
  }
  const nativeAction = (step: UnifiedAction, observationId?: string) => coordinator.execute('computer_batch', { ...(observationId ? { observation_id: observationId } : {}), steps: [step] }, nativeExecutor)
  return {
    async dispatch(name: UnifiedToolName, value: unknown): Promise<CuCallToolResult | undefined> {
      try {
        if (name === 'computer_batch') {
          const plan = parseUnifiedToolInput(name, value)
          if (options.hasHeldInput() || plan.steps.some(step => step.action === 'drag' || (step.action === 'key' && step.hold_ms !== undefined))) return await compatPlan(plan)
          return undefined
        }
        if (name === 'computer_observe') {
          const input = parseUnifiedToolInput(name, value)
          if (!options.hasHeldInput()) return undefined
          if (input.kind !== 'screenshot' || input.window_id || input.display_id) throw new UnifiedComputerUseError('unsupported', 'Only the current legacy display screenshot is available while input is held')
          if (input.scope === 'desktop') coordinator.session.clearTarget()
          const result = await compatibility('screenshot', {})
          const observation = coordinator.session.getCurrentObservation()
          return json({ ...structured(result), ...(result.isError ? {} : { observation }) }, result)
        }
        if (name === 'computer_window') {
          assertNative()
          const input = parseUnifiedToolInput(name, value)
          if (input.action === 'open') {
            const result = await compatibility('open_application', { app: input.app })
            coordinator.session.invalidateObservation('window_changed:open_application')
            return result
          }
          return await coordinator.executeRaw({ command: input.action === 'activate' ? 'focus-window' : 'restore', args: ['--window-id', input.window_id] }, nativeExecutor)
        }
        if (name === 'computer_wait') {
          const input = parseUnifiedToolInput(name, value)
          if (input.ms !== undefined) return options.hasHeldInput() ? await compatibility('wait', { duration: input.ms / 1000 }) : await coordinator.executeRaw({ command: 'wait', args: [String(input.ms)] }, nativeExecutor)
          assertNative()
          const args = input.target ? ['--element', coordinator.session.resolveRef(input.target)] : input.window !== undefined ? ['--window', input.window] : ['--text', input.text!]
          args.push('--timeout', String(input.timeout_ms ?? 10000))
          if (input.app) args.push('--app', input.app)
          return await coordinator.executeRaw({ command: 'wait', args }, nativeExecutor)
        }
        if (name === 'computer_mouse') {
          const input = parseUnifiedToolInput(name, value)
          if (input.action === 'move') return options.hasHeldInput() ? await compatibility('mouse_move', { coordinate: legacyPoint(input.target) }) : await nativeAction({ action: 'move', target: input.target }, input.target.observation_id)
          if (input.action === 'drag') return await compatPlan({ observation_id: input.to.observation_id, steps: [{ action: 'drag', to: input.to, ...(input.from ? { from: input.from } : {}) }] })
          return await compatibility(input.action === 'position' ? 'cursor_position' : input.action === 'down' ? 'left_mouse_down' : 'left_mouse_up', {})
        }
        if (name === 'computer_key') {
          const input = parseUnifiedToolInput(name, value)
          if (input.hold_ms !== undefined) return await compatibility('hold_key', { text: input.keys, duration: input.hold_ms / 1000 })
          return undefined
        }
        if (name === 'computer_zoom') {
          const input = parseUnifiedToolInput(name, value), observation = coordinator.session.getCurrentObservation()
          coordinator.session.assertCurrentObservation(input.observation_id)
          if (!observation?.image) throw new UnifiedComputerUseError('bad_args', 'Zoom requires an image observation')
          const [x0, y0, x1, y1] = input.region
          if (x1 > observation.image.width || y1 > observation.image.height) throw new UnifiedComputerUseError('bad_args', 'Zoom region exceeds the complete image')
          // Bind the real display before recapture; legacy zoom itself never changes observation.
          const result = await compatibility('zoom', { region: input.region })
          if (result.isError) return result
          const image = result.content.find(item => item.type === 'image')
          if (!image || image.type !== 'image') throw new Error('Zoom returned no image')
          const dimensions = imageDimensions(image.data)
          return json({ ...structured(result), observation_id: input.observation_id, source_region: input.region,
            image: dimensions, to_original: { offset_x: x0, offset_y: y0, scale_x: (x1 - x0) / dimensions.width, scale_y: (y1 - y0) / dimensions.height } }, result)
        }
        if (name === 'computer_clipboard') {
          assertNative()
          const input = parseUnifiedToolInput(name, value)
          return await coordinator.executeRaw({ command: input.action === 'read' ? 'clipboard-get' : input.action === 'write' ? 'clipboard-set' : 'clipboard-clear',
            args: input.action === 'read' ? ['--format', 'text'] : input.action === 'write' ? ['--', input.text] : [] }, nativeExecutor)
        }
        return undefined
      } catch (error) {
        const known = error instanceof UnifiedComputerUseError
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: known ? error.code : 'ACTION_FAILED', message: error instanceof Error ? error.message : String(error), delivery: known ? 'not_sent' : 'unknown' } }) }] }
      }
    },
  }
}
