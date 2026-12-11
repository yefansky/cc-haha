import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseAgentDesktopInput, type AgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import type { CuCallToolResult } from '../../vendor/computer-use-mcp/toolCalls.js'
import type { CuPermissionRequest, CuPermissionResponse } from '../../vendor/computer-use-mcp/types.js'
import { agentDesktopAction, desktopBatchPosition, isAgentDesktopHelp, prepareAgentDesktopArguments, validateAgentDesktopInput } from './desktopArguments.js'
import { AgentDesktopProcessError, createAgentDesktopProcessLauncher, type AgentDesktopProcessInvocation, type AgentDesktopProcessResult } from './desktopProcess.js'
import { agentDesktopToolResult, parseAgentDesktopProcessEnvelope } from './desktopResult.js'

export type DesktopAuthorization = {
  allowedApps: ReadonlyArray<{ bundleId: string; tier?: 'read' | 'click' | 'full' }>
  grantFlags: { clipboardRead: boolean; clipboardWrite: boolean; systemKeyCombos: boolean; globalDesktop?: boolean }
  globalDesktop?: boolean
  hostGeneration?: string
}

/** The wrapper supplies a fresh, request-owned context. Never obtained from model input. */
export type DesktopRequestContext = {
  sessionId: string
  /** Stable host-issued owner token for the legacy lock; separate from the logical session. */
  lockOwnerId?: string
  cwd?: string
  signal: AbortSignal
  getAuthorization: () => DesktopAuthorization | Promise<DesktopAuthorization>
  isAuthorizationCurrent?: (authorization: DesktopAuthorization) => boolean
  isEnabledNow: () => boolean
  isCurrent: () => boolean
  acquireLock: () => Promise<void>
  onPermissionRequest?: (request: CuPermissionRequest) => Promise<CuPermissionResponse>
  authorizeReadPath?: (filename: string) => Promise<string>
}

export type DesktopRuntimeOptions = {
  binaryPath?: string
  resolveBinary?: () => Promise<string | undefined>
  configRoot: string
  cwd: string
  lockPath: string
  hostPid?: number
  environment?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxOutputBytes?: number
}

type OwnedSession = { nativeId: string; context: DesktopRequestContext; closing: boolean }
type ActiveProcess = { sessionId: string; abort: AbortController; invocation: AgentDesktopProcessInvocation; exited: boolean }
type CancelControl = { filename: string; cancellationWrite?: Promise<void> }
const unscoped = new Set(['status', 'permissions', 'version', 'skills'])
const physicalCommands = new Set(['type', 'press', 'drag', 'hover', 'mouse-move', 'mouse-click', 'mouse-wheel', 'mouse-down', 'mouse-up', 'key-down', 'key-up'])
function mayHoldInput(input: AgentDesktopInput): boolean {
  if (input.headed === true || physicalCommands.has(input.command)) return true
  if (input.command !== 'batch') return false
  try {
    const entries = JSON.parse(input.args![desktopBatchPosition(input.args!)]!)
    return Array.isArray(entries) && entries.some(entry => physicalCommands.has(entry.command))
  } catch { return false }
}

type NativeIsolationFinding = { command: string; error: Record<string, unknown>; inputRelease: boolean; ownedResource: boolean }

class DesktopIsolationError extends Error {
  constructor(readonly findings: NativeIsolationFinding[]) {
    super('Native desktop cleanup is unconfirmed. Computer Use remains isolated; completed actions will not be replayed.')
    this.name = 'DesktopIsolationError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Inspect native protocol envelopes only, including their bounded batch results. */
function nativeIsolationFindings(value: unknown): NativeIsolationFinding[] {
  if (!isRecord(value) || typeof value.ok !== 'boolean' || typeof value.command !== 'string') return []
  const findings: NativeIsolationFinding[] = []
  if (isRecord(value.error) && isRecord(value.error.details)) {
    const details = value.error.details
    const inputRelease = details.emergency_release_posted === true && details.emergency_release_acknowledged !== true
    const ownedResource = details.requires_isolation === true
    if (inputRelease || ownedResource) findings.push({ command: value.command, error: value.error, inputRelease, ownedResource })
  }
  if (value.command === 'batch' && isRecord(value.data) && Array.isArray(value.data.results)) {
    for (const entry of value.data.results) findings.push(...nativeIsolationFindings(entry))
  }
  return findings
}

function errorResult(command: string, cause: unknown, delivered = false): CuCallToolResult {
  if (cause instanceof DesktopIsolationError) {
    const first = cause.findings[0]!
    const details = isRecord(first.error.details) ? first.error.details : {}
    const disposition = isRecord(first.error.disposition) ? first.error.disposition : { delivery: 'delivery_uncertain' }
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, command,
      error: { ...first.error, message: typeof first.error.message === 'string' ? first.error.message : cause.message,
        details: { ...details, requires_isolation: true, native_errors: cause.findings.map(finding => ({ command: finding.command, error: finding.error })) },
        disposition: { ...disposition, retry: 'unsafe' } },
    }) }] }
  }

  const processError = cause instanceof AgentDesktopProcessError ? cause : undefined
  const delivery = (processError?.dispatched ?? delivered) ? 'delivery_uncertain' : 'not_delivered'
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, command,
    error: { code: processError?.reason === 'timeout' ? 'TIMEOUT' : processError?.reason === 'aborted' ? 'CANCELLED' : processError?.reason === 'disabled' ? 'POLICY_DENIED' : 'ACTION_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
      disposition: { delivery, retry: delivery === 'not_delivered' ? 'safe' : 'unsafe' } } }) }] }
}


function mustStopBatch(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true
  const item = value as Record<string, unknown>
  if (item.error && typeof item.error === 'object') {
    const error = item.error as Record<string, unknown>
    if (typeof error.code === 'string' && /POLICY|PERMISSION|CANCEL|TIMEOUT|ABORT/.test(error.code)) return true
    const disposition = error.disposition as Record<string, unknown> | undefined
    if (!disposition || !['not_delivered', 'delivered'].includes(String(disposition.delivery))) return true
  }
  const data = item.data as Record<string, unknown> | undefined
  return Array.isArray(data?.results) && data.results.some(result => {
    if (!result || typeof result !== 'object') return true
    return (result as Record<string, unknown>).ok === false && mustStopBatch(result)
  })
}

/** One native command at a time, with explicit ownership and no delivery retries. */
export function createDesktopRuntime(options: DesktopRuntimeOptions) {
  for (const filename of [options.configRoot, options.cwd, options.lockPath]) {
    if (!path.isAbsolute(filename)) throw new TypeError('Desktop runtime paths must be absolute')
  }
  const rootFor = (sessionId: string) => path.join(options.configRoot, '.runtime', 'cu-desktop', createHash('sha256').update(sessionId).digest('hex').slice(0, 32))
  const sessions = new Map<string, OwnedSession>()
  // A delivered start can create a cleanup owner before its result is accepted.
  // Never forget that side effect merely because cancellation rejects the reply.
  const unknownStarts = new Set<string>()
  const active = new Set<ActiveProcess>()
  const retired = new Set<string>()
  const controls = new Map<string, Set<CancelControl>>()
  let tail: Promise<unknown> = Promise.resolve()
  let quarantine: string | undefined
  let inputReleaseUnconfirmed = false
  let ownedResourceExitUnconfirmed = false
  let closing = false

  const check = (ctx: DesktopRequestContext, cleanup = false) => {
    if (!cleanup && (closing || retired.has(ctx.sessionId) || ctx.signal.aborted || !ctx.isCurrent() || !ctx.isEnabledNow())) {
      throw new AgentDesktopProcessError('Computer Use is disabled, cancelled, or its session changed. No further command was dispatched.', 'disabled', false)
    }
    if (quarantine && (!cleanup || active.size > 0)) throw new Error(quarantine)
  }

  const binary = async () => {
    try {
      const filename = options.binaryPath ?? await options.resolveBinary?.()
      if (!filename || !path.isAbsolute(filename)) throw new Error('The bundled agent-desktop runtime is unavailable. Build or reinstall the native desktop component.')
      return filename
    } catch (cause) { throw new AgentDesktopProcessError(cause instanceof Error ? cause.message : String(cause), 'spawn_failed', false) }
  }

  const cancelSessionControls = async (sessionId: string): Promise<void> => {
    const records = controls.get(sessionId)
    if (!records) return
    await Promise.all([...records].map(control => {
      // One write per owned path; cleanup waits for it before removing paths.
      control.cancellationWrite ??= writeFile(control.filename, 'cancelled', { flag: 'wx' }).catch(() => {})
      return control.cancellationWrite
    }))
  }

  const removeConfirmedSessionControls = async (sessionId: string): Promise<void> => {
    const records = controls.get(sessionId)
    if (!records) return
    // The native cleanup owner may still poll any earlier request's path until
    // session-end confirms restoration and owner exit. CLI close is insufficient.
    await Promise.all([...records].map(control => control.cancellationWrite))
    await Promise.all([...records].map(control => rm(control.filename, { force: true })))
    controls.delete(sessionId)
  }

  const run = async (ctx: DesktopRequestContext, args: string[], cleanup = false): Promise<AgentDesktopProcessResult> => {
    check(ctx, cleanup)
    const executablePath = await binary()
    let authorization: DesktopAuthorization
    try { authorization = await ctx.getAuthorization() }
    catch (cause) { throw new AgentDesktopProcessError(cause instanceof Error ? cause.message : String(cause), 'disabled', false) }
    const authorizationCurrent = () => {
      try { return !ctx.isAuthorizationCurrent || ctx.isAuthorizationCurrent(authorization) } catch { return false }
    }
    const cwd = ctx.cwd ?? options.cwd
    if (!path.isAbsolute(cwd)) throw new AgentDesktopProcessError('Desktop working directory must be absolute', 'spawn_failed', false)
    const cancelRoot = path.join(options.configRoot, '.runtime', 'agent-desktop-host-controls')
    try { await mkdir(cancelRoot, { recursive: true, mode: 0o700 }) }
    catch (cause) { throw new AgentDesktopProcessError(cause instanceof Error ? cause.message : String(cause), 'spawn_failed', false) }
    const cancelFile = path.join(cancelRoot, `${randomUUID()}.cancel`)
    const control: CancelControl = { filename: cancelFile }
    const ownedControls = controls.get(ctx.sessionId) ?? new Set<CancelControl>()
    ownedControls.add(control)
    controls.set(ctx.sessionId, ownedControls)
    const env = { ...(options.environment ?? process.env) }
    for (const key of Object.keys(env)) {
      if (key.toUpperCase().startsWith('AGENT_DESKTOP_') || key.toUpperCase().startsWith('CC_HAHA_DESKTOP_')) delete env[key]
    }
    env.AGENT_DESKTOP_HOME = rootFor(ctx.sessionId)
    env.CC_HAHA_DESKTOP_POLICY_JSON = JSON.stringify({
      version: 1, sessionId: ctx.sessionId, lockOwnerId: ctx.lockOwnerId ?? ctx.sessionId, nativeSessionId: args.includes('--session') ? args[args.indexOf('--session') + 1] : undefined, hostPid: options.hostPid ?? process.pid, lockPath: options.lockPath,
      allowedApps: authorization.allowedApps.map(app => ({ bundleId: app.bundleId, tier: app.tier ?? 'full' })),
      grantFlags: { clipboardRead: authorization.grantFlags.clipboardRead === true,
        clipboardWrite: authorization.grantFlags.clipboardWrite === true,
        systemKeyCombos: authorization.grantFlags.systemKeyCombos === true },
      globalDesktop: authorization.globalDesktop === true || authorization.grantFlags.globalDesktop === true,
      expiresAt: Date.now() + Math.min(300_000, Math.max(1, options.timeoutMs ?? 90_000)) + 5_000, cancelFile,
    })
    const abort = new AbortController()
    const cancel = () => {
      // The native execution gate checks this file too. Writing it never grants authority.
      void cancelSessionControls(ctx.sessionId)
      abort.abort()
    }
    if (!cleanup) ctx.signal.addEventListener('abort', cancel, { once: true })
    // Configuration can change independently of the current model turn.
    const poll = cleanup ? undefined : setInterval(() => {
      try { if (!ctx.isCurrent() || !ctx.isEnabledNow() || !authorizationCurrent()) cancel() } catch { cancel() }
    }, 100)
    poll?.unref()
    try {
      check(ctx, cleanup)
      if (!cleanup && !authorizationCurrent()) throw new AgentDesktopProcessError('Desktop authorization changed before dispatch', 'disabled', false)
      if (!cleanup && ctx.signal.aborted) cancel()
      const invocation = createAgentDesktopProcessLauncher({ executablePath, cwd, env,
        terminate: (child, force) => {
          if (force) child.kill('SIGKILL')
          else void cancelSessionControls(ctx.sessionId)
        },
      })({
        args, signal: abort.signal, timeoutMs: Math.min(300_000, Math.max(1, cleanup ? 5_000 : options.timeoutMs ?? 90_000)),
        maxOutputBytes: Math.min(64 * 1024 * 1024, Math.max(1024, options.maxOutputBytes ?? 32 * 1024 * 1024)),
      })
      const starting = args[0] === 'session' && args[1] === 'start'
      if (starting) unknownStarts.add(ctx.sessionId)
      const entry: ActiveProcess = { sessionId: ctx.sessionId, abort, invocation, exited: false }
      active.add(entry)
      void invocation.exited.then(() => { entry.exited = true; active.delete(entry) })
      const observeCleanupOwnership = (result: AgentDesktopProcessResult) => {
        // A valid JSON error and CLI close do not acknowledge emergency input
        // release or prove that a separately owned renderer has exited.
        let envelope: unknown
        try { envelope = JSON.parse(result.stdout) } catch { /* help text and malformed output are handled by the normal response parser */ }
        if (starting && isRecord(envelope) && envelope.command === 'session') {
          const id = isRecord(envelope.data) ? envelope.data.session_id : undefined
          if (envelope.ok === true && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
            sessions.set(ctx.sessionId, { nativeId: id, context: ctx, closing: false })
            unknownStarts.delete(ctx.sessionId)
          } else if (envelope.ok === false) {
            // Native failures report any unconfirmed resource cleanup below.
            unknownStarts.delete(ctx.sessionId)
          }
        }
        const findings = nativeIsolationFindings(envelope)
        if (findings.length) {
          inputReleaseUnconfirmed ||= findings.some(finding => finding.inputRelease)
          ownedResourceExitUnconfirmed ||= findings.some(finding => finding.ownedResource)
          quarantine = findings.some(finding => finding.inputRelease)
            ? 'Native emergency input release was posted but not acknowledged. Computer Use remains isolated; no further input will be dispatched.'
            : 'A native owned resource has not confirmed exit. Computer Use remains isolated until that exact resource is verified.'
          throw new DesktopIsolationError(findings)
        }
      }
      let rejectedBeforeDispatch = false
      try {
        let result: AgentDesktopProcessResult
        try { result = await invocation.result }
        catch (cause) {
          rejectedBeforeDispatch = cause instanceof AgentDesktopProcessError && !cause.dispatched
          if (cause instanceof AgentDesktopProcessError && cause.completedResult) observeCleanupOwnership(cause.completedResult)
          throw cause
        }
        observeCleanupOwnership(result)
        if (starting && unknownStarts.has(ctx.sessionId)) throw new AgentDesktopProcessError('Native session start returned no confirmed session identity', 'invalid_response', true)
        check(ctx, cleanup)
        if (!cleanup && !authorizationCurrent()) throw new AgentDesktopProcessError('Desktop authorization changed while this command was running', 'disabled', true)
        return result
      } catch (cause) {
        if (starting) {
          if (rejectedBeforeDispatch) unknownStarts.delete(ctx.sessionId)
          await cancelSessionControls(ctx.sessionId)
          if (unknownStarts.has(ctx.sessionId)) quarantine = 'A native session start was delivered without a confirmed session identity. Its cancellation controls remain isolated; creation will not be replayed.'
        }
        if (!entry.exited) {
          quarantine = 'A desktop process has not confirmed exit. Computer Use remains isolated; inspect its state before resuming.'
        }
        throw cause
      }
    } finally {
      clearInterval(poll)
      ctx.signal.removeEventListener('abort', cancel)
      // A separate native cleanup owner can outlive this CLI and consume the
      // latest request's cancelFile from its private stash. Retain it through
      // confirmed session cleanup, and settle writes so they cannot race deletion.
      await control.cancellationWrite
    }
  }

  const ensureSession = async (ctx: DesktopRequestContext): Promise<OwnedSession> => {
    let session = sessions.get(ctx.sessionId)
    if (session) { session.context = ctx; return session }
    const result = await run(ctx, ['session', 'start', '--name', `cc-haha-${ctx.sessionId}`.slice(0, 128)])
    const response = parseAgentDesktopProcessEnvelope(result, 'session')
    const id = response.data?.session_id
    if (!response.ok || result.exitCode !== 0 || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      throw new Error(typeof response.error?.message === 'string' ? response.error.message : 'Native desktop session could not be established')
    }
    session = { nativeId: id, context: ctx, closing: false }
    sessions.set(ctx.sessionId, session)
    return session
  }


  const authorizeInputFiles = async (input: AgentDesktopInput, ctx: DesktopRequestContext): Promise<AgentDesktopInput> => {
    const authorize = async (filename: string): Promise<string> => {
      if (!ctx.authorizeReadPath) throw new AgentDesktopProcessError('Clipboard image input requires file-read approval through the host.', 'disabled', false)
      let approved: string
      try { approved = await ctx.authorizeReadPath(path.resolve(ctx.cwd ?? options.cwd, filename)) }
      catch (cause) { throw new AgentDesktopProcessError(cause instanceof Error ? cause.message : 'File-read approval failed', 'disabled', false) }
      check(ctx)
      if (!path.isAbsolute(approved) || approved.includes('\0')) throw new Error('The host returned an invalid approved image path')
      return approved
    }
    if (input.command === 'clipboard-set') {
      const args = [...(input.args ?? [])]
      const end = args.indexOf('--') < 0 ? args.length : args.indexOf('--')
      // Native file-url mode writes references, taking precedence over image mode.
      if (args.some((arg, index) => index < end && (arg === '--file-url' || arg.startsWith('--file-url=')))) return input
      for (let index = 0; index < end; index++) {
        const arg = args[index]!
        if (arg === '--image') {
          if (args[index + 1] === undefined) throw new Error('clipboard-set --image requires a path')
          index++
          args[index] = await authorize(args[index]!)
        } else if (arg.startsWith('--image=')) args[index] = `--image=${await authorize(arg.slice('--image='.length))}`
      }
      return { ...input, args }
    }
    if (input.command === 'batch') {
      const args = [...(input.args ?? [])]
      const index = desktopBatchPosition(args)
      const entries = JSON.parse(args[index]!) as Array<Record<string, unknown>>
      for (const entry of entries) {
        if (entry.command !== 'clipboard-set' || !entry.args || typeof entry.args !== 'object') continue
        const values = entry.args as Record<string, unknown>
        if (Array.isArray(values.file_url) && values.file_url.length > 0) continue
        if (typeof values.image === 'string') values.image = await authorize(values.image)
      }
      args[index] = JSON.stringify(entries)
      return { ...input, args }
    }
    return input
  }

  const executeOne = async (input: AgentDesktopInput, ctx: DesktopRequestContext, session?: OwnedSession): Promise<CuCallToolResult> => {
    check(ctx)
    if (!isAgentDesktopHelp(input)) input = await authorizeInputFiles(input, ctx)
    const help = isAgentDesktopHelp(input)
    const requestedOutput = (input.args ?? []).some(arg => arg === '--screenshot' || arg.startsWith('--screenshot='))
    const management = input.command === 'session' && ['list', 'gc'].includes(agentDesktopAction(input)?.name ?? 'list')
    const nativeSession = help || ((unscoped.has(input.command) || management) && !requestedOutput) ? session : session ?? await ensureSession(ctx)
    const artifactRoot = path.join(rootFor(ctx.sessionId), 'artifacts', nativeSession?.nativeId ?? 'runtime', randomUUID())
    const args = await prepareAgentDesktopArguments(input, nativeSession?.nativeId ?? '', artifactRoot)
    const prefix = nativeSession ? ['--session', nativeSession.nativeId] : []
    if (nativeSession && input.command !== 'cursor-overlay') {
      prefix.push('--agent-id', `agent-${createHash('sha256').update(ctx.sessionId).digest('hex').slice(0, 24)}`)
    }
    if (input.headed) prefix.push('--headed')
    let dispatched = false
    try {
      check(ctx)
      dispatched = true
      const result = await run(ctx, [...prefix, input.command, ...args])
      const response = await agentDesktopToolResult(result, artifactRoot, help, input.command)
      check(ctx)
      if (!response.isError && input.command === 'session' && agentDesktopAction(input)?.name === 'end') sessions.delete(ctx.sessionId)
      return response
    } catch (cause) {
      const physical = mayHoldInput(input)
      if (!(cause instanceof DesktopIsolationError) && physical && dispatched && (!(cause instanceof AgentDesktopProcessError) || cause.dispatched)) {
        inputReleaseUnconfirmed = true
        quarantine = 'A physical desktop input ended without a confirmed result. Held input may need manual release; Computer Use remains isolated and will not retry.'
      }
      return errorResult(input.command, cause, dispatched)
    }
    finally { await rmdir(artifactRoot).catch(() => {}) }
  }

  const executeOwned = async (value: unknown, ctx: DesktopRequestContext): Promise<CuCallToolResult> => {
    let input: AgentDesktopInput
    try {
      input = parseAgentDesktopInput(value)
      validateAgentDesktopInput(input)
      check(ctx)
      await ctx.acquireLock()
      check(ctx)
      // Session lifecycle commands may only affect this host's native session.
      if (!isAgentDesktopHelp(input) && input.command === 'session') {
        const action = agentDesktopAction(input)?.name ?? 'list'
        if (action === 'list' || action === 'gc') return await executeOne(input, ctx)
        if (action === 'start') {
          if (sessions.has(ctx.sessionId)) throw new Error('A native session already exists. End it before starting another one.')
          const actionIndex = agentDesktopAction(input)!.index
          if ((input.args ?? []).some(arg => arg === '--screenshot' || arg.startsWith('--screenshot='))) {
            const initialized = parseAgentDesktopProcessEnvelope(await run(ctx, ['status', '--check-session-storage']), 'status')
            if (!initialized.ok) throw new Error('Native session storage could not be initialized')
          }
          const startArgs = await prepareAgentDesktopArguments(input, '', path.join(rootFor(ctx.sessionId), 'artifacts', 'session-start', randomUUID()))
          const result = await run(ctx, ['session', 'start', ...startArgs.filter((_, index) => index !== actionIndex)])
          const response = parseAgentDesktopProcessEnvelope(result, 'session')
          const id = response.data?.session_id
          if (!response.ok || result.exitCode !== 0 || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return agentDesktopToolResult(result, rootFor(ctx.sessionId), false, 'session')
          sessions.set(ctx.sessionId, { nativeId: id, context: ctx, closing: false })
          return { content: [{ type: 'text', text: JSON.stringify(response) }] }
        }
      }
      if (input.command !== 'batch' || isAgentDesktopHelp(input)) return await executeOne(input, ctx)
      const session = await ensureSession(ctx)
      // Validate the complete batch before delivering its first step.
      const prepared = await prepareAgentDesktopArguments(input, session.nativeId, path.join(rootFor(ctx.sessionId), 'artifacts', session.nativeId, randomUUID()))
      const index = desktopBatchPosition(prepared)
      const entries = JSON.parse(prepared[index]!) as Array<Record<string, unknown>>
      const results: unknown[] = []
      const extraContent: CuCallToolResult['content'] = []
      const stopOnError = prepared.includes('--stop-on-error')
      const budgetIndex = prepared.findIndex(arg => arg === '--timeout-ms' || arg.startsWith('--timeout-ms='))
      const budgetText = budgetIndex < 0 ? '60000' : prepared[budgetIndex]!.includes('=') ? prepared[budgetIndex]!.split('=', 2)[1]! : prepared[budgetIndex + 1]!
      if (!/^\d+$/.test(budgetText) || !Number.isSafeInteger(Number(budgetText))) throw new Error('batch timeout-ms must be a nonnegative integer')
      const budget = Number(budgetText)
      const deadline = performance.now() + budget
      const batchAbort = new AbortController()
      const timeout = setTimeout(() => batchAbort.abort(), Math.min(budget, 2_147_483_647))
      const batchContext = { ...ctx, signal: AbortSignal.any([ctx.signal, batchAbort.signal]) }
      let failed = 0
      let outputBytes = 0
      const outputLimit = Math.min(64 * 1024 * 1024, Math.max(1024, options.maxOutputBytes ?? 32 * 1024 * 1024))
      const contentBudget = outputLimit - Math.min(1024, Math.floor(outputLimit / 4))
      const report = (stoppedAt?: number): CuCallToolResult => ({ ...(failed ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify({
        ok: failed === 0, command: 'batch', data: { results, completed_steps: results.length - failed,
          attempted_steps: results.length, failed_steps: failed,
          ...(stoppedAt === undefined ? {} : { stopped_at: stoppedAt, remaining_steps: entries.length - stoppedAt - 1 }),
          message: 'Non-atomic batch; completed or uncertain steps are never replayed.',
        },
      }) }, ...extraContent] })
      try {
        for (const [step, entry] of entries.entries()) {
          const args = [...prepared]
          args[index] = JSON.stringify([entry])
          const remaining = Math.max(0, Math.floor(deadline - performance.now()))
          if (budgetIndex >= 0) {
            if (args[budgetIndex]!.includes('=')) args[budgetIndex] = `--timeout-ms=${remaining}`
            else args[budgetIndex + 1] = String(remaining)
          } else args.push('--timeout-ms', String(remaining))
          let result: CuCallToolResult
          try {
            if (remaining <= 0 || batchAbort.signal.aborted) throw new AgentDesktopProcessError('The absolute batch deadline expired before this step', 'timeout', false)
            check(batchContext)
            result = await executeOne({ command: 'batch', args, headed: input.headed }, batchContext, session)
          } catch (cause) { result = errorResult(String(entry.command), cause) }
          const text = result.content.find(block => block.type === 'text')
          let response: unknown = text && text.type === 'text' ? text.text : undefined
          try { if (typeof response === 'string') response = JSON.parse(response) } catch { /* retain native diagnostic */ }
          const contentBytes = Buffer.byteLength(JSON.stringify(result.content))
          if (outputBytes + contentBytes > contentBudget) {
            failed++
            results.push({ index: step, response: { ok: false, command: entry.command, error: {
              code: 'OUTPUT_LIMIT', message: 'The batch output budget was reached. This step ran once; its payload was omitted and later steps were not dispatched.',
              disposition: { delivery: 'delivered', retry: 'unsafe' },
            } } })
            return report(step)
          }
          outputBytes += contentBytes
          results.push({ index: step, response })
          extraContent.push(...result.content.filter(block => block.type !== 'text'))
          if (result.isError) {
            failed++
            if (stopOnError || mustStopBatch(response) || batchContext.signal.aborted || quarantine) return report(step)
          }
        }
        return report()
      } finally { clearTimeout(timeout) }

    } catch (cause) { return errorResult(typeof value === 'object' && value !== null && 'command' in value ? String(value.command) : 'desktop', cause) }
  }

  const execute = (value: unknown, ctx: DesktopRequestContext): Promise<CuCallToolResult> => {
    const pending = tail.then(() => executeOwned(value, ctx))
    tail = pending.catch(() => {})
    return pending
  }

  const disposeSession = async (sessionId: string): Promise<void> => {
    retired.add(sessionId)
    await cancelSessionControls(sessionId)
    for (const entry of active) if (entry.sessionId === sessionId) entry.abort.abort()
    await tail
    const owned = [...active].filter(entry => entry.sessionId === sessionId && !entry.exited)
    if (owned.length) throw new Error(quarantine ?? 'Native desktop process exit is unconfirmed; lock must remain held')
    const session = sessions.get(sessionId)
    if (!session) {
      if (unknownStarts.has(sessionId)) throw new Error(quarantine ?? 'Native session start identity is unconfirmed; cancellation controls must remain held')
      if (inputReleaseUnconfirmed || ownedResourceExitUnconfirmed) throw new Error(quarantine ?? 'Native cleanup remains unconfirmed; lock must remain held')
      await removeConfirmedSessionControls(sessionId)
      retired.delete(sessionId)
      return
    }
    session.closing = true
    try {
      const result = await run(session.context, ['--session', session.nativeId, 'session', 'end', session.nativeId], true)
      const response = parseAgentDesktopProcessEnvelope(result, 'session')
      if (!response.ok || result.exitCode !== 0) throw new Error(String(response.error?.message ?? response.error?.code ?? 'No native error detail'))
    } catch (cause) {
      quarantine = `Native desktop session cleanup failed; Computer Use remains isolated. ${cause instanceof Error ? cause.message : String(cause)}`
      throw new Error(quarantine)
    }
    sessions.delete(sessionId)
    if (inputReleaseUnconfirmed || ownedResourceExitUnconfirmed) throw new Error(quarantine ?? 'Native cleanup remains unconfirmed; lock must remain held')
    await removeConfirmedSessionControls(sessionId)
    if (unknownStarts.size === 0) quarantine = undefined
    // A subsequent turn may create a fresh native session under the same product ID.
    retired.delete(sessionId)
  }

  return { execute, disposeSession,
    isIsolated: () => quarantine !== undefined,
    async shutdown() {
      closing = true
      for (const id of new Set([...sessions.keys(), ...controls.keys()])) await disposeSession(id)
      if (inputReleaseUnconfirmed || ownedResourceExitUnconfirmed) throw new Error(quarantine ?? 'Native cleanup remains unconfirmed')
    },
  }
}
