import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'

export type AgentDesktopProcessReason = 'aborted' | 'timeout' | 'output_limit' | 'spawn_failed' | 'invalid_response' | 'disabled'

export class AgentDesktopProcessError extends Error {
  constructor(
    message: string,
    public readonly reason: AgentDesktopProcessReason,
    /** True means the command may have been delivered; inspect state before another action. */
    public readonly dispatched: boolean,
    /** Bounded output is usable for cleanup ownership only after a real CLI close. */
    public readonly completedResult?: AgentDesktopProcessResult,
  ) {
    super(message)
    this.name = 'AgentDesktopProcessError'
  }
}

export type AgentDesktopProcessRequest = {
  args: readonly string[]
  signal?: AbortSignal
  timeoutMs: number
  maxOutputBytes: number
}

export type AgentDesktopProcessResult = {
  stdout: string; stderr: string; stderrTruncated?: boolean; exitCode: number | null
  /** Host transport facts; absent metadata cannot prove input cleanup. */
  closed?: true
  stdoutComplete?: boolean
  forceTerminationRequested?: boolean
  exitSignal?: NodeJS.Signals | null
}
export type AgentDesktopProcessInvocation = { result: Promise<AgentDesktopProcessResult>; exited: Promise<void> }
export type AgentDesktopProcessLauncher = (request: AgentDesktopProcessRequest) => AgentDesktopProcessInvocation

/** Bind executable, working directory and environment from trusted host configuration.
 * Per-call arguments cannot override these bindings. This runner never retries. */
export type AgentDesktopProcessBinding = {
  executablePath: string
  cwd: string
  env: NodeJS.ProcessEnv
  /** Optional host-owned termination hook, primarily for controlled tests. */
  terminate?: (child: ChildProcess, force: boolean) => void
}

export function createAgentDesktopProcessLauncher(binding: AgentDesktopProcessBinding): AgentDesktopProcessLauncher {
  if (!path.isAbsolute(binding.executablePath) || !path.isAbsolute(binding.cwd) || !binding.env) {
    throw new TypeError('Native process requires absolute executable and cwd and an explicit environment')
  }
  const executablePath = binding.executablePath
  const cwd = binding.cwd
  const env = { ...binding.env }
  const terminate = binding.terminate ?? ((child: ChildProcess, force: boolean) => { child.kill(force ? 'SIGKILL' : 'SIGTERM') })

  return request => {
    let confirmExited!: () => void
    const exited = new Promise<void>(resolve => { confirmExited = resolve })
    const result = new Promise<AgentDesktopProcessResult>((resolve, reject) => {
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 300_000 ||
        !Number.isSafeInteger(request.maxOutputBytes) || request.maxOutputBytes < 1 || request.maxOutputBytes > 64 * 1024 * 1024 ||
        !Array.isArray(request.args) || !request.args.every(arg => typeof arg === 'string')) {
      confirmExited()
      reject(new TypeError('Invalid native process limits or arguments'))
      return
    }
    if (request.signal?.aborted) {
      confirmExited()
      reject(new AgentDesktopProcessError('Native command cancelled before dispatch', 'aborted', false))
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executablePath, [...request.args], {
        cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      confirmExited()
      reject(new AgentDesktopProcessError(`Native process failed to start: ${String(error)}`, 'spawn_failed', false))
      return
    }
    let started = false
    let settled = false
    let termination: AgentDesktopProcessError | undefined
    let bytes = 0
    let outputLimitExceeded = false
    let forceTerminationRequested = false
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: AgentDesktopProcessError, exitCode: number | null = null, closed = false, exitSignal: NodeJS.Signals | null = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(forceTimer)
      clearTimeout(deadlineTimer)
      request.signal?.removeEventListener('abort', abort)
      child.removeListener('spawn', onSpawn)
      // Keep close/error listeners alive after bounded timeout settlement: only
      // the eventual child close can prove a dispatched process has exited.
      child.stdout?.removeListener('data', onStdout)
      child.stderr?.removeListener('data', onStderr)
      if (error && child.exitCode === null) {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
      }
      const completed = {
        stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), exitCode,
        ...(closed ? { closed: true as const, stdoutComplete: !outputLimitExceeded && termination?.reason !== 'output_limit', forceTerminationRequested, exitSignal } : {}),
      }
      if (error) reject(exitCode !== null ? new AgentDesktopProcessError(error.message, error.reason, error.dispatched, completed) : error)
      else resolve(completed)
    }
    const stop = (reason: 'aborted' | 'timeout' | 'output_limit') => {
      if (settled || termination) return
      termination = new AgentDesktopProcessError(`Native command ${reason}; result may be unknown, inspect state before another action`, reason, started || child.pid !== undefined)
      // A failed or throwing kill must never prevent timeout/cancellation settling.
      try { terminate(child, false) } catch { /* report uncertain delivery */ }
      forceTimer = setTimeout(() => {
        forceTerminationRequested = true
        try { terminate(child, true) } catch { /* deadline still settles */ }
      }, 2250)
      forceTimer.unref()
      deadlineTimer = setTimeout(() => finish(termination), 3250)
      deadlineTimer.unref()
    }
    const abort = () => stop('aborted')
    const collect = (target: Buffer[], chunk: Buffer) => {
      // Native finalizers can report cleanup after cancellation, before close.
      // Keep that same-child output bounded even if termination already began.
      if (settled || outputLimitExceeded) return
      bytes += chunk.length
      if (bytes > request.maxOutputBytes) {
        outputLimitExceeded = true
        stop('output_limit')
      }
      else target.push(chunk)
    }
    const onSpawn = () => { started = true }
    const onError = (error: Error) => {
      const dispatched = started || child.pid !== undefined
      // A spawn error before the child exists proves no process was started.
      if (!dispatched) confirmExited()
      finish(termination ?? new AgentDesktopProcessError(`Native process failed: ${error.message}`, 'spawn_failed', dispatched))
    }
    const onStdout = (chunk: Buffer) => collect(stdout, chunk)
    const onStderr = (chunk: Buffer) => collect(stderr, chunk)
    const onClose = (code: number | null, signal: NodeJS.Signals | null = null) => {
      confirmExited()
      child.removeListener('error', onError)
      finish(termination, code, true, signal)
    }
    child.once('spawn', onSpawn)
    child.on('error', onError)
    child.stdout!.on('data', onStdout)
    child.stderr!.on('data', onStderr)
    child.once('close', onClose)
    const timer = setTimeout(() => stop('timeout'), request.timeoutMs)
    request.signal?.addEventListener('abort', abort, { once: true })
    if (request.signal?.aborted) abort()
    })
    const invocation = Object.freeze({ result, exited })
    return invocation
  }
}

