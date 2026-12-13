import { randomUUID } from 'node:crypto'
import {
  controlsObservationInputSchema, legacyScreenshotSchema, parseUnifiedToolInput, screenshotObservationInputSchema, UnifiedComputerUseError,
  type ExecutionPlan, type Observation, type PointTarget, type RefTarget, type WindowIdentity,
} from './unifiedProtocol.js'

/** Per host session only. Native session/input ownership stays with the existing runtime. */
export function createUnifiedSession(sessionId: string, options?: { nextObservationId?: () => string }) {
  if (!sessionId) throw new UnifiedComputerUseError('bad_args', 'A host session identity is required')
  const nextId = options?.nextObservationId ?? randomUUID
  let current: Observation | undefined
  let hadScreenshot = false
  let imageAsset: { data: string; mimeType: string } | undefined
  let target: WindowIdentity | { window_id: string } | undefined
  const save = (observation: Omit<Observation, 'observation_id' | 'session_id'>): Observation => {
    const observationId = nextId()
    if (!observationId || observationId === current?.observation_id) throw new UnifiedComputerUseError('bad_args', 'Observation identity must be fresh')
    imageAsset = undefined
    if (observation.kind === 'screenshot') hadScreenshot = true
    current = { ...structuredClone(observation), observation_id: observationId, session_id: sessionId }
    if (current.window) target = structuredClone(current.window)
    return structuredClone(current)
  }
  const requireObservation = (id: string, kind: Observation['kind']): Observation => {
    if (!current || current.session_id !== sessionId || current.observation_id !== id || current.kind !== kind || current.invalidated) {
      throw new UnifiedComputerUseError('observation_stale', current?.invalidated?.reason ?? 'The requested source is not the current observation; observe again')
    }
    return current
  }
  const resolvePoint = (value: PointTarget): { x: number; y: number } => {
    const point = parseUnifiedToolInput('computer_click', { target: value }).target
    if (point.kind !== 'point') throw new UnifiedComputerUseError('bad_args', 'An image point is required')
    const image = requireObservation(point.observation_id, 'screenshot').image!
    if (point.x >= image.width || point.y >= image.height) throw new UnifiedComputerUseError('bad_args', 'Point lies outside its complete screenshot')
    const bounds = image.capture.bounds
    return { x: bounds.x + Math.round(point.x * bounds.width / image.width), y: bounds.y + Math.round(point.y * bounds.height / image.height) }
  }
  const resolveRef = (value: RefTarget): string => {
    const ref = parseUnifiedToolInput('computer_click', { target: value }).target
    if (ref.kind !== 'ref') throw new UnifiedComputerUseError('bad_args', 'A control ref is required')
    const snapshot = requireObservation(ref.observation_id, 'controls').controls!.snapshot_id
    if (!ref.ref.startsWith(`@${snapshot}:`)) throw new UnifiedComputerUseError('observation_stale', 'Control ref belongs to a different snapshot')
    return ref.ref
  }
  return {
    recordScreenshot(value: unknown, asset?: { data: string; mimeType: string }): Observation {
      const input = screenshotObservationInputSchema.safeParse(value)
      if (!input.success) throw new UnifiedComputerUseError('bad_args', input.error.message)
      const window = input.data.capture.window
      const saved = save({ kind: 'screenshot', image: input.data, ...(window ? { window: {
        window_id: window.id, pid: window.pid, ...(window.process_instance ? { process_instance: window.process_instance } : {}), ...(window.bounds ? { bounds: window.bounds } : {}),
      } } : {}) })
      imageAsset = asset ? structuredClone(asset) : undefined
      return saved
    },
    recordLegacyScreenshot(value: unknown): Observation {
      const input = legacyScreenshotSchema.safeParse(value)
      if (!input.success) throw new UnifiedComputerUseError('bad_args', 'A current legacy screenshot with actual image data is required')
      const shot = input.data
      const saved = save({ kind: 'screenshot', image: { width: shot.width, height: shot.height, capture: {
        source: 'legacy_windows', coordinate_space: 'screen_physical_pixels',
        bounds: { x: shot.originX, y: shot.originY, width: shot.displayWidth, height: shot.displayHeight },
        target: { kind: 'legacy_display', ...(shot.displayId === undefined ? {} : { display_id: shot.displayId }) },
      } } })
      imageAsset = { data: shot.base64, mimeType: 'image/jpeg' }
      return saved
    },
    recordControls(value: unknown): Observation {
      const input = controlsObservationInputSchema.safeParse(value)
      if (!input.success) throw new UnifiedComputerUseError('bad_args', input.error.message)
      return save({ kind: 'controls', controls: { snapshot_id: input.data.snapshot_id }, ...(input.data.window ? { window: input.data.window } : {}) })
    },
    getScreenshotAsset: () => current?.kind === 'screenshot' && !current.invalidated && imageAsset ? structuredClone(imageAsset) : undefined,
    getLegacyPointerObservation() {
      if (!hadScreenshot) return undefined
      return structuredClone(requireObservation(current?.observation_id ?? '', 'screenshot'))
    },
    noteUnlocatedScreenshot(reason: string) {
      hadScreenshot = true
      imageAsset = undefined
      if (current) current.invalidated = { reason }
    },
    getCurrentObservation: () => current ? structuredClone(current) : undefined,
    getTarget: () => target ? structuredClone(target) : undefined,
    setTargetWindowId(windowId: string) {
      if (!windowId) throw new UnifiedComputerUseError('bad_args', 'A window identity is required')
      if (target?.window_id !== windowId) target = { window_id: windowId }
    },
    clearTarget() {
      target = undefined
      imageAsset = undefined
      if (current) current.invalidated = { reason: 'desktop_scope_selected' }
    },
    invalidateObservation(reason: string) {
      if (current) current.invalidated = { reason }
    },
    resolvePoint, resolveRef,
    assertCurrentObservation(observationId: string) { requireObservation(observationId, current?.kind ?? 'screenshot') },
    validatePlan(value: unknown): ExecutionPlan {
      const plan = parseUnifiedToolInput('computer_batch', value)
      if (plan.observation_id && (!current || plan.observation_id !== current.observation_id || current.invalidated)) {
        throw new UnifiedComputerUseError('observation_stale', current?.invalidated?.reason ?? 'Batch source is not current')
      }
      for (const step of plan.steps) {
        if (step.action === 'drag') {
          for (const endpoint of [step.from, step.to]) if (endpoint) {
            if (plan.observation_id !== endpoint.observation_id) throw new UnifiedComputerUseError('bad_args', 'Drag endpoints must share the batch observation_id')
            resolvePoint(endpoint)
          }
        }
        const actionTarget = 'target' in step ? step.target : undefined
        if (actionTarget?.kind === 'point') {
          if (plan.observation_id !== actionTarget.observation_id) throw new UnifiedComputerUseError('bad_args', 'Image steps must share the batch observation_id')
          resolvePoint(actionTarget)
        } else if (actionTarget?.kind === 'ref') {
          if (plan.observation_id && plan.observation_id !== actionTarget.observation_id) throw new UnifiedComputerUseError('bad_args', 'Control steps must share the batch observation_id')
          resolveRef(actionTarget)
        }
      }
      return plan
    },
    clear() { current = undefined; imageAsset = undefined; hadScreenshot = false; target = undefined },
  }
}
