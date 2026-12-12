import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export type LegacyHelperResult = {
  stdout: string; stderr: string; code: number | null; spawned: boolean;
  cancelled: boolean; timedOut: boolean; outputLimited: boolean;
}
export class LegacyHelperProcessError extends Error {
  constructor(message: string, readonly exitConfirmed: boolean, readonly spawned: boolean) {
    super(message); this.name = 'LegacyHelperProcessError'
  }
}
export type LegacyHelperInvocation = { result: Promise<LegacyHelperResult>; exited: Promise<void> }

/** A single owned Python process; cancellation never retries the operation. */
export function launchLegacyHelper(options: {
  executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  signal?: AbortSignal; checkActive?: () => void; requestCancel: () => void;
  timeoutMs?: number; cooperativeGraceMs?: number; exitGraceMs?: number; maxOutputBytes?: number;
}): LegacyHelperInvocation {
  try {
    if (options.signal?.aborted) throw new LegacyHelperProcessError('Python request was already cancelled before dispatch', true, false)
    options.checkActive?.()
  } catch (error) {
    return { result: Promise.reject(error), exited: Promise.resolve() }
  }
  let confirmExit!: () => void
  const exited = new Promise<void>(resolve => { confirmExit = resolve })
  const result = new Promise<LegacyHelperResult>((resolve, reject) => {
    const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8')
    let stdout = '', stderr = '', bytes = 0, spawned = false, closed = false, settled = false
    let cancelled = false, timedOut = false, outputLimited = false
    let termination: ReturnType<typeof setTimeout> | undefined
    let exitDeadline: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(options.executable, options.args, {
        cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      confirmExit()
      reject(new LegacyHelperProcessError(`Python helper could not start: ${String(error)}`, true, false))
      return
    }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true; clearTimeout(timeout); clearInterval(poll); clearTimeout(termination); clearTimeout(exitDeadline)
      options.signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve({ stdout, stderr, code: child.exitCode, spawned, cancelled, timedOut, outputLimited })
    }
    const stop = (reason: 'cancel' | 'timeout' | 'output') => {
      if (closed || termination) return
      cancelled ||= reason === 'cancel'; timedOut ||= reason === 'timeout'; outputLimited ||= reason === 'output'
      try { options.requestCancel() } catch { /* A missing marker still leads to bounded termination. */ }
      termination = setTimeout(() => {
        if (closed) return
        try { child.kill() } catch { /* Exit confirmation, not kill's return value, controls cleanup. */ }
        exitDeadline = setTimeout(() => {
          if (!closed) finish(new LegacyHelperProcessError('Python helper exit is unconfirmed; Computer Use remains isolated', false, spawned))
        }, options.exitGraceMs ?? 4000)
      }, options.cooperativeGraceMs ?? 1500)
    }
    const abort = () => stop('cancel')
    const timeout = setTimeout(() => stop('timeout'), options.timeoutMs ?? 90_000)
    const poll = setInterval(() => { try { options.checkActive?.() } catch { stop('cancel') } }, 50)
    poll.unref()
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    child.on('spawn', () => { spawned = true })
    const data = (chunk: Buffer | string, destination: 'stdout' | 'stderr') => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > (options.maxOutputBytes ?? 32 * 1024 * 1024)) { stop('output'); return }
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      if (destination === 'stdout') stdout += stdoutDecoder.write(buffer)
      else stderr += stderrDecoder.write(buffer)
    }
    child.stdout?.on('data', chunk => data(chunk, 'stdout'))
    child.stderr?.on('data', chunk => data(chunk, 'stderr'))
    child.on('error', error => {
      if (!spawned) finish(new LegacyHelperProcessError(`Python helper could not start: ${error.message}`, true, false))
    })
    child.on('close', () => { stdout += stdoutDecoder.end(); stderr += stderrDecoder.end(); closed = true; confirmExit(); finish() })
  })
  return { result, exited }
}
