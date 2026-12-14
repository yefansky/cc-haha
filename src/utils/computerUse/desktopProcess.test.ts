import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import path from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentDesktopProcessResult } from './desktopProcess.js'

const realChildProcess = { ...await import('node:child_process') }
const children: ReturnType<typeof fakeChild>[] = []
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 123456, exitCode: null as number | null,
    stdout: new PassThrough(), stderr: new PassThrough(), unref() {},
    kill() { throw new Error('Tests must use the controlled termination hook') },
    close(code: number | null = 0, signal: NodeJS.Signals | null = null) {
      child.exitCode = code
      child.emit('close', code, signal)
    },
  })
  return child
}
mock.module('node:child_process', () => ({ ...realChildProcess, spawn: () => {
  const child = fakeChild()
  children.push(child)
  queueMicrotask(() => child.emit('spawn'))
  return child
} }))
const { AgentDesktopProcessError, createAgentDesktopProcessLauncher } = await import('./desktopProcess.js')
afterEach(() => { for (const child of children.splice(0)) child.close() })
afterAll(() => { mock.module('node:child_process', () => realChildProcess) })

function start(options: { timeoutMs?: number; maxOutputBytes?: number; terminate?: (force: boolean) => void } = {}) {
  const abort = new AbortController()
  const terminationRequests: boolean[] = []
  const launch = createAgentDesktopProcessLauncher({ executablePath: path.join(tmpdir(), 'never-launch-real-native.exe'), cwd: tmpdir(), env: {},
    terminate: (_child, force) => { terminationRequests.push(force); options.terminate?.(force) },
  })
  const invocation = launch({ args: ['press', 'Enter'], signal: abort.signal, timeoutMs: options.timeoutMs ?? 5000, maxOutputBytes: options.maxOutputBytes ?? 4096 })
  return { ...invocation, abort, terminationRequests, child: children.at(-1)! }
}
async function rejectedResult(pending: Promise<AgentDesktopProcessResult>) {
  const error = await pending.catch(cause => cause)
  expect(error).toBeInstanceOf(AgentDesktopProcessError)
  return error as InstanceType<typeof AgentDesktopProcessError>
}

describe('native child output provenance for cleanup confirmation', () => {
  test('a normal close reports complete output and no force or signal', async () => {
    const f = start()
    f.child.stdout.write('{"ok":true}')
    f.child.close()
    expect(await f.result).toMatchObject({ stdout: '{"ok":true}', closed: true, stdoutComplete: true, forceTerminationRequested: false, exitSignal: null })
    expect(f.terminationRequests).toEqual([])
  })

  test('cooperative abort after complete stdout preserves the closed output proof', async () => {
    const f = start()
    await Promise.resolve()
    f.child.stdout.write('{"ok":true}')
    f.abort.abort()
    f.child.close(1)
    const error = await rejectedResult(f.result)
    expect(error.reason).toBe('aborted')
    expect(error.completedResult).toMatchObject({ stdout: '{"ok":true}', closed: true, stdoutComplete: true, forceTerminationRequested: false, exitSignal: null })
    expect(f.terminationRequests).toEqual([false])
  })

  test('all bounded trailing output after cancellation is retained so a parseable prefix cannot hide an invalid envelope', async () => {
    const f = start()
    await Promise.resolve()
    f.child.stdout.write('{"ok":true}')
    f.abort.abort()
    f.child.stdout.write(' trailing output that was not collected')
    f.child.close(1)
    const error = await rejectedResult(f.result)
    expect(error.completedResult!.stdout).toBe('{"ok":true} trailing output that was not collected')
    expect(() => JSON.parse(error.completedResult!.stdout)).toThrow()
    expect(error.completedResult).toMatchObject({ closed: true, stdoutComplete: true, forceTerminationRequested: false })
  })

  test('output_limit invalidates a parseable stdout even if only stderr crossed the bound', async () => {
    const f = start({ maxOutputBytes: 20 })
    await Promise.resolve()
    f.child.stdout.write('{"ok":true}')
    f.child.stderr.write('diagnostics over the total output limit')
    f.child.close(1)
    const error = await rejectedResult(f.result)
    expect(error.reason).toBe('output_limit')
    expect(error.completedResult).toMatchObject({ stdout: '{"ok":true}', closed: true, stdoutComplete: false, forceTerminationRequested: false })
  })

  test('forced termination is recorded before the hook, including a throwing kill hook', async () => {
    let f!: ReturnType<typeof start>
    const keepAlive = setInterval(() => {}, 50)
    try {
      f = start({ timeoutMs: 5, terminate(force) {
        if (force) { f.child.close(1); throw new Error('controlled kill failure after close') }
      } })
      f.child.stdout.write('{"ok":true}')
      const error = await rejectedResult(f.result)
      expect(error.reason).toBe('timeout')
      expect(error.completedResult).toMatchObject({ stdout: '{"ok":true}', closed: true, stdoutComplete: true, forceTerminationRequested: true })
      expect(f.terminationRequests).toEqual([false, true])
    } finally { clearInterval(keepAlive) }
  }, 5000)

  test('a signal close is distinct from a normal exit even if stdout is complete', async () => {
    const f = start()
    f.child.stdout.write('{"ok":true}')
    f.child.close(null, 'SIGKILL')
    expect(await f.result).toMatchObject({ closed: true, stdoutComplete: true, forceTerminationRequested: false, exitSignal: 'SIGKILL', exitCode: null })
  })
})


test('complete stdout first arriving after cooperative abort remains available for cleanup only', async () => {
  const f = start()
  await Promise.resolve()
  f.abort.abort()
  f.child.stdout.write('{"ok":false}')
  f.child.close(1)
  const error = await rejectedResult(f.result)
  expect(error.reason).toBe('aborted')
  expect(error.dispatched).toBe(true)
  expect(error.completedResult).toMatchObject({ stdout: '{"ok":false}', closed: true, stdoutComplete: true, forceTerminationRequested: false, exitSignal: null })
  expect(f.terminationRequests).toEqual([false])
})

test('a JSON envelope split across cancellation is collected through the same child close', async () => {
  const f = start()
  await Promise.resolve()
  f.child.stdout.write('{"ok":')
  f.abort.abort()
  f.child.stdout.write('false}')
  f.child.close(1)
  const error = await rejectedResult(f.result)
  expect(error.reason).toBe('aborted')
  expect(JSON.parse(error.completedResult!.stdout)).toEqual({ ok: false })
  expect(error.completedResult?.stdoutComplete).toBe(true)
})

test('exceeding the shared output budget after abort stays unconfirmable even when the collected prefix parses', async () => {
  const f = start({ maxOutputBytes: 20 })
  await Promise.resolve()
  f.abort.abort()
  f.child.stdout.write('{"ok":true}')
  f.child.stderr.write('diagnostics exceeding the remaining shared budget')
  f.child.stdout.write('discarded suffix')
  f.child.close(1)
  const error = await rejectedResult(f.result)
  expect(error.reason).toBe('aborted')
  expect(JSON.parse(error.completedResult!.stdout)).toEqual({ ok: true })
  expect(error.completedResult?.stdoutComplete).toBe(false)
  expect(Buffer.byteLength(error.completedResult!.stdout) + Buffer.byteLength(error.completedResult!.stderr)).toBeLessThanOrEqual(20)
  expect(f.terminationRequests).toEqual([false])
})

test('a parseable reply without close never supplies cleanup proof, including a close after the existing deadline', async () => {
  const f = start({ timeoutMs: 5 })
  const keepAlive = setInterval(() => {}, 50)
  try {
    f.child.stdout.write('{"ok":true}')
    const error = await rejectedResult(f.result)
    expect(error.reason).toBe('timeout')
    expect(error.completedResult).toBeUndefined()
    expect(f.terminationRequests).toEqual([false, true])
    f.child.close(1)
    await f.exited
    expect(error.completedResult).toBeUndefined()
  } finally { clearInterval(keepAlive) }
}, 6000)
