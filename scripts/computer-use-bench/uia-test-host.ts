/** Test-only host. Its UIA protocol and synchronous provider are not product tools. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { performance } from 'node:perf_hooks'
import type { BoundTarget, GuardedCallResult, LogicalCall, ObserveResult, PlanHost, PlanObservation } from '../../src/utils/computerUse/recipes/runtime.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined

export async function createUiaTestHost(options: {
  script: string; fixture: string; receiverLog: string; scenario: string;
  signal: AbortSignal; expectedOutput: string; expectedSettings?: string
}): Promise<PlanHost & { close(): Promise<void> }> {
  const child: ChildProcessWithoutNullStreams = spawn('pwsh.exe', [
    '-NoProfile', '-NonInteractive', '-File', options.script,
    '-Fixture', options.fixture, '-ReceiverLog', options.receiverLog, '-Scenario', options.scenario,
  ], { windowsHide: true, stdio: 'pipe' })
  const lines = createInterface({ input: child.stdout })
  const queue: Array<(value: RecordValue) => void> = []
  let closed = false
  let output = ''
  child.stderr.on('data', data => { output = (output + String(data)).slice(-2048) })
  const fail = () => { closed = true; for (const waiter of queue.splice(0)) waiter({ kind: 'stopped', reason: 'test_host_exited', delivery: 'unknown' }) }
  child.once('error', fail); child.once('exit', fail)
  lines.on('line', line => {
    const waiter = queue.shift()
    if (!waiter) return
    try { waiter(object(JSON.parse(line)) ?? { kind: 'error' }) } catch { waiter({ kind: 'error' }) }
  })
  const next = () => new Promise<RecordValue>(resolve => closed ? resolve({ kind: 'stopped', reason: 'test_host_exited' }) : queue.push(resolve))
  const ready = await next()
  if (ready.kind !== 'ready' || typeof ready.windowId !== 'string') { child.kill(); throw new Error(`Test UIA host unavailable: ${output}`) }
  const windowId = ready.windowId
  let observation: PlanObservation | undefined
  const refs = new Set<string>()
  const request = async (value: RecordValue, closing = false) => {
    if (closed || (options.signal.aborted && !closing)) return { kind: 'stopped', reason: 'cancelled', delivery: 'not_sent' }
    const response = next()
    child.stdin.write(JSON.stringify(value) + '\n')
    return await response
  }
  function collect(value: unknown) {
    const node = object(value)
    if (!node) return
    const id = object(node.native_id)?.value
    if (typeof node.ref_id === 'string' && typeof id === 'string'
      && (id.startsWith('action-') || id === 'other-board' || id === 'other-scale')) refs.add(node.ref_id)
    if (Array.isArray(node.children)) for (const childNode of node.children) collect(childNode)
  }
  function visibleValues(value: unknown): string[] {
    const node = object(value)
    if (!node) return []
    return [ ...(typeof node.value === 'string' ? [node.value] : []),
      ...(Array.isArray(node.children) ? node.children.flatMap(visibleValues) : []) ]
  }
  return {
    windowId, signal: options.signal, now: () => performance.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    async observe(): Promise<ObserveResult> {
      const answer = await request({ op: 'observe' })
      const value = object(answer.observation)
      if (answer.kind !== 'observed' || !value) return { kind: 'stopped', reason: String(answer.reason ?? 'observation_failed') }
      observation = value as PlanObservation; refs.clear(); collect(object(value.snapshot)?.tree)
      return { kind: 'observed', observation }
    },
    permitTarget(target: BoundTarget) { return target.observationId === observation?.observationId && refs.has(target.ref) },
    async assessTarget(target: BoundTarget) {
      const answer = await request({ op: 'assess', ref: target.ref })
      return answer.kind === 'actionable' ? 'actionable' : 'unknown'
    },
    canBatch(targets) { return targets.length > 0 && targets.every(target => target.observationId === observation?.observationId && refs.has(target.ref)) },
    async guardedCall(call: LogicalCall): Promise<GuardedCallResult> {
      const args = object(call.args)
      const steps = Array.isArray(args?.steps) ? args.steps : []
      const targets = steps.map(step => object(object(step)?.target))
      if (!observation || args?.observation_id !== observation.observationId || targets.length === 0
        || targets.some(target => target?.kind !== 'ref' || target.observation_id !== observation!.observationId || typeof target.ref !== 'string' || !refs.has(target.ref))) {
        return { kind: 'stopped', reason: 'test_target_invalid', delivery: 'not_sent' }
      }
      const answer = await request({ op: 'batch', refs: targets.map(target => target!.ref) })
      if (answer.kind !== 'allowed') return { kind: 'stopped', reason: String(answer.reason ?? 'test_host_failed'), delivery: answer.delivery === 'not_sent' ? 'not_sent' : 'unknown' }
      return { kind: 'allowed', result: answer.result }
    },
    async verifyGoal(current, outputs) {
      if (options.signal.aborted || current.windowId !== windowId || current.focus !== 'confirmed') return 'unknown'
      const snapshot = object(current.snapshot)
      if (snapshot?.complete !== true) return 'unknown'
      const values = visibleValues(snapshot.tree)
      return Object.values(outputs).includes(options.expectedOutput)
        && values.includes(options.expectedOutput)
        && (options.expectedSettings === undefined || values.includes(options.expectedSettings))
    },
    async close() {
      if (!closed) { await request({ op: 'close' }, true); child.stdin.end() }
      lines.close()
    },
  }
}
