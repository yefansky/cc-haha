import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export type LegacyKeeperReceipt = { owner: string; releaseConfirmed: boolean; keys: string[]; buttons: string[]; clipboardPending?: boolean }
export type LegacyKeeper = {
  ready: Promise<void>; exited: Promise<void>; close: () => Promise<LegacyKeeperReceipt>;
  isClosed: () => boolean; isReady: () => boolean; assertLive: () => void; pid?: number;
}

/** The host owns stdin exclusively. EOF transfers cleanup to this one-turn helper. */
export function launchLegacyKeeper(options: { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; owner: string; readyMs?: number; closeMs?: number; onFailure?: (error: Error) => void }): LegacyKeeper {
  let resolveReady!: () => void, rejectReady!: (error: Error) => void, resolveExit!: () => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const exited = new Promise<void>(resolve => { resolveExit = resolve })
  let closed = false, acknowledgedReady = false, closing: Promise<LegacyKeeperReceipt> | undefined
  let receipt: LegacyKeeperReceipt | undefined, failure: string | undefined, pending = '', stderr = '', outputBytes = 0
  const decoder = new StringDecoder('utf8')
  const fail = (message: string) => {
    if (failure) return
    failure = message
    const error = new Error(message)
    rejectReady(error)
    options.onFailure?.(error)
  }
  const child = spawn(options.executable, options.args, { cwd: options.cwd, env: options.env, windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const timer = setTimeout(() => {
    fail('Legacy input owner readiness is unconfirmed')
    child.stdin.end() // No ordinary input was allowed before readiness.
  }, options.readyMs ?? 5000)
  const line = (text: string) => {
    let event: any
    try { event = JSON.parse(text) } catch { fail('Legacy input owner returned invalid JSON'); return }
    if (!event || typeof event !== 'object') { fail('Legacy input owner returned an invalid event'); return }
    if (event.event === 'ready' && event.ok === true && event.owner === options.owner && !acknowledgedReady && !failure) {
      acknowledgedReady = true; clearTimeout(timer); resolveReady(); return
    }
    if (event.event === 'released' && event.ok === true && event.owner === options.owner && event.legacyInput?.owner === options.owner) {
      const value = event.legacyInput
      if (typeof value.releaseConfirmed !== 'boolean' || !Array.isArray(value.keys) || !Array.isArray(value.buttons) ||
        !value.keys.every((key: unknown) => typeof key === 'string') || !value.buttons.every((button: unknown) => typeof button === 'string')) {
        fail('Legacy input owner returned an invalid release receipt'); return
      }
      receipt = value; return
    }
    if (event.ok === false) fail(String(event.error?.message ?? 'Legacy input owner cleanup failed'))
  }
  child.stdout.on('data', chunk => {
    outputBytes += chunk.length
    if (outputBytes > 64 * 1024) { fail('Legacy input owner output exceeded its bound'); child.stdin.end(); return }
    pending += decoder.write(chunk)
    let index: number
    while ((index = pending.indexOf('\n')) >= 0) { const next = pending.slice(0, index); pending = pending.slice(index + 1); if (next.trim()) line(next) }
  })
  child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk.toString().slice(0, 4096 - stderr.length) })
  child.stdin.on('error', error => { fail(`Legacy owner control pipe failed: ${error.message}`) })
  child.on('error', error => { fail(error.message) })
  child.on('exit', (code, signal) => {
    if (!closing) fail(`Legacy input owner exited unexpectedly (${signal ?? code ?? 'unknown'}); owned input remains unconfirmed`)
    else if (code !== 0 || signal !== null) fail(`Legacy input owner cleanup exited abnormally (${signal ?? code ?? 'unknown'})`)
  })
  child.on('close', () => {
    closed = true; clearTimeout(timer); pending += decoder.end(); if (pending.trim()) line(pending)
    if (!acknowledgedReady) rejectReady(new Error(failure || stderr || 'Legacy input owner exited before readiness'))
    resolveExit()
  })
  // Keep readiness rejection observed even if cancellation races assignment in the host.
  void ready.catch(() => {})
  return { ready, exited, pid: child.pid, isClosed: () => closed, isReady: () => acknowledgedReady,
    assertLive() {
      if (failure || closed || closing || !acknowledgedReady || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed || !child.stdin.writable) {
        fail('Legacy input owner is not live; ordinary input must not be dispatched')
        throw new Error(failure)
      }
    },
    close() {
      return closing ??= (async () => {
        if (!closed) child.stdin.end('close\n')
        let deadline: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([exited, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('Legacy input owner exit or release is unconfirmed')), options.closeMs ?? 6500) })])
        } finally { clearTimeout(deadline) }
        if (!receipt || !receipt.releaseConfirmed || receipt.keys.length || receipt.buttons.length || receipt.clipboardPending || failure) {
          throw new Error(failure ?? 'Legacy input owner exited without a valid release receipt')
        }
        return receipt
      })()
    },
  }
}
