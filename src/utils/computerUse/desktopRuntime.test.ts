import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

type Call = { args: string[]; policy: Record<string, any>; home: string; cwd: string; environment: NodeJS.ProcessEnv }
const calls: Call[] = []
let handler: (call: Call) => { stdout?: string; code?: number; hang?: boolean; killCloses?: boolean; delayMs?: number; afterStdout?: () => void; afterClose?: () => void; onForce?: () => void; afterCancelStdout?: string } = () => ({})
const children: Array<EventEmitter & { finish: () => void }> = []
const originalChildProcess = { ...await import('node:child_process') }
mock.module('node:child_process', () => ({ ...originalChildProcess, spawn: (_binary: string, args: string[], options: any) => {
  const child = Object.assign(new EventEmitter(), { pid: 123456, exitCode: null as number | null,
    stdout: new PassThrough(), stderr: new PassThrough(), unref() {}, kill(signal?: string) { if (signal === 'SIGKILL') result.onForce?.(); if (result.killCloses !== false) queueMicrotask(finish); return true }, finish: () => finish() })
  const call: Call = { args, policy: JSON.parse(options.env.CC_HAHA_DESKTOP_POLICY_JSON), home: options.env.AGENT_DESKTOP_HOME, cwd: options.cwd, environment: options.env }
  calls.push(call)
  const commandIndex = args.findIndex((arg, index) => !arg.startsWith('-') && (index === 0 || !['--session', '--agent-id'].includes(args[index - 1]!)))
  const command = args[commandIndex]!
  const result = handler(call)
  const finish = () => { child.exitCode = result.code ?? 0; child.emit('close', child.exitCode) }
  children.push(child)
  queueMicrotask(() => {
    child.emit('spawn')
    if (result.hang) return
    const data = command === 'session' && args.includes('start') ? { session_id: `native-${calls.length}` } : { value: 'ok' }
    const deliver = () => { child.stdout.write(result.stdout ?? JSON.stringify({ ok: true, command, data })); result.afterStdout?.(); if (result.afterCancelStdout) child.stdout.write(result.afterCancelStdout); finish(); result.afterClose?.() }
    if (result.delayMs) setTimeout(deliver, result.delayMs)
    else deliver()
  })
  return child
} }))

afterAll(async () => {
  for (const child of children.splice(0)) child.finish()
  mock.module('node:child_process', () => originalChildProcess)
  await rm(root, { recursive: true, force: true })
})

const { createDesktopRuntime } = await import('./desktopRuntime.js')
const root = await mkdtemp(path.join(tmpdir(), 'cc-haha-desktop-runtime-'))
let counter = 0
function fixture(timeoutMs = 25, maxOutputBytes?: number) {
  const dir = path.join(root, String(++counter))
  const authorization = { allowedApps: [{ bundleId: 'our-test.exe', tier: 'full' as const }], grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false } }
  let enabled = true
  let current = true
  let locks = 0
  const abort = new AbortController()
  const ctx = { sessionId: 'product-session', signal: abort.signal, getAuthorization: () => authorization,
    isEnabledNow: () => enabled, isCurrent: () => current, acquireLock: async () => { locks++ } }
  const runtime = createDesktopRuntime({ binaryPath: path.join(root, 'fake-native.exe'), configRoot: dir, cwd: root, lockPath: path.join(dir, 'computer-use.lock'),
    environment: { AGENT_DESKTOP_HOME: 'bad', agent_desktop_session: 'bad', CC_HAHA_DESKTOP_POLICY_JSON: 'bad', KEEP: 'yes' }, timeoutMs, maxOutputBytes })
  return { runtime, ctx, abort, authorization, setEnabled: (v: boolean) => { enabled = v }, setCurrent: (v: boolean) => { current = v }, locks: () => locks }
}
afterEach(() => { handler = () => ({}); calls.length = 0; for (const child of children.splice(0)) child.finish() })

describe('production desktop runtime with controlled subprocess transport', () => {
  test('forwards snapshot and text through owned native session, preserving product lock identity and fresh grants', async () => {
    const f = fixture()
    const first = await f.runtime.execute({ command: 'snapshot', args: ['--app', 'our-test.exe'] }, f.ctx)
    expect(first.isError).toBeUndefined()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.args[0]).toBe('session')
    expect(calls[1]!.args).toContain('native-1')
    expect(calls[1]!.policy.sessionId).toBe('product-session')
    expect(calls[1]!.policy.lockOwnerId).toBe('product-session')
    expect(calls[1]!.policy.nativeSessionId).toBe('native-1')
    expect(calls[1]!.policy).not.toHaveProperty('allowedApps')
    expect(calls[1]!.environment.agent_desktop_session).toBeUndefined()
    expect(calls[1]!.environment.KEEP).toBe('yes')
    f.authorization.grantFlags.clipboardRead = true
    await f.runtime.execute({ command: 'set-value', args: ['@e1', '中文\nsecond line'] }, f.ctx)
    expect(calls[2]!.policy.grantFlags.clipboardRead).toBe(true)
    expect(calls[2]!.args.at(-1)).toBe('中文\nsecond line')
    expect(f.locks()).toBe(2)
    await f.runtime.disposeSession(f.ctx.sessionId)
    expect(calls.at(-1)!.args).toContain('end')
    const next = await f.runtime.execute({ command: 'snapshot' }, f.ctx)
    expect(next.isError).toBeUndefined()
    expect(calls.filter(call => call.args.includes('start'))).toHaveLength(2)
  })

  test('disabled, cancelled and stale sessions never start a process', async () => {
    for (const condition of ['disabled', 'cancelled', 'stale']) {
      const f = fixture()
      if (condition === 'disabled') f.setEnabled(false)
      if (condition === 'cancelled') f.abort.abort()
      if (condition === 'stale') f.setCurrent(false)
      const result = await f.runtime.execute({ command: 'click', args: ['@e1'] }, f.ctx)
      expect(result.isError).toBe(true)
    }
    expect(calls).toHaveLength(0)
  })

  test('rechecks a queued request after an earlier request disables configuration', async () => {
    const f = fixture()
    handler = () => { f.setEnabled(false); return {} }
    const first = f.runtime.execute({ command: 'status' }, f.ctx)
    const queued = f.runtime.execute({ command: 'click', args: ['@e1'] }, f.ctx)
    expect((await first).isError).toBe(true)
    expect((await queued).isError).toBe(true)
    expect(calls).toHaveLength(1)
  })

  test('batch preserves completed steps and stops before a denied next step, without retries', async () => {
    const f = fixture()
    let steps = 0
    handler = call => {
      if (call.args.includes('batch')) {
        steps++
        if (steps === 1) f.setEnabled(false)
        return { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [{ ok: true, command: 'set-value' }] } }) }
      }
      return {}
    }
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'set-value', args: { target: '@e1', value: 'one' } },
      { command: 'set-value', args: { target: '@e2', value: 'two' } },
    ])] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(steps).toBe(1)
    const text = result.content.find(block => block.type === 'text')!
    expect(text.type).toBe('text')
    if (text.type === 'text') expect(JSON.parse(text.text).error.code).toBe('POLICY_DENIED')
  })

  test('invalid arguments and attempts to end another native session are rejected', async () => {
    const f = fixture()
    expect((await f.runtime.execute({ command: 'snapshot', args: ['--session', 'someone-else'] }, f.ctx)).isError).toBe(true)
    expect(calls).toHaveLength(0)
    await f.runtime.execute({ command: 'snapshot' }, f.ctx)
    const before = calls.length
    expect((await f.runtime.execute({ command: 'session', args: ['end', 'someone-else'] }, f.ctx)).isError).toBe(true)
    expect(calls.length).toBe(before)
  })

  test('native error is returned once and never automatically replays an input action', async () => {
    const f = fixture()
    handler = call => call.args.includes('click') ? { code: 1, stdout: JSON.stringify({ ok: false, command: 'click', error: { code: 'TARGET_GONE', message: 'Target disappeared' } }) } : {}
    const result = await f.runtime.execute({ command: 'click', args: ['@e1'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(calls.filter(call => call.args.includes('click'))).toHaveLength(1)
  })

  test('malformed result after physical input isolates future actions even after child exit', async () => {
    const f = fixture()
    handler = call => call.args.includes('press') ? { stdout: 'incomplete response' } : {}
    const result = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(true)
    const count = calls.length
    expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)).isError).toBe(true)
    expect(calls.length).toBe(count)
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('physical desktop input')
    expect(f.runtime.isIsolated()).toBe(true)
  })

  test('a native batch step error stops before dispatching later entries', async () => {
    const f = fixture()
    handler = call => call.args.includes('batch') ? { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [
      { ok: false, command: 'set-value', error: { code: 'TARGET_GONE' } },
    ] } }) } : {}
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'set-value', args: { target: '@e1', value: 'one' } },
      { command: 'set-value', args: { target: '@e2', value: 'two' } },
    ])] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(calls.filter(call => call.args.includes('batch'))).toHaveLength(1)
  })

  test('product sessions have separate native storage and real list/gc parameters are forwarded', async () => {
    const f = fixture()
    const a = { ...f.ctx, lockOwnerId: 'host-owner-a' }
    const b = { ...f.ctx, sessionId: 'other-product-session', lockOwnerId: 'host-owner-b' }
    await f.runtime.execute({ command: 'wait', args: ['1'] }, a)
    const homeA = calls.at(-1)!.home
    expect(calls.at(-1)!.policy.sessionId).toBe('product-session')
    expect(calls.at(-1)!.policy.lockOwnerId).toBe('host-owner-a')
    await f.runtime.execute({ command: 'wait', args: ['1'] }, b)
    const homeB = calls.at(-1)!.home
    expect(calls.at(-1)!.policy.sessionId).toBe('other-product-session')
    expect(calls.at(-1)!.policy.lockOwnerId).toBe('host-owner-b')
    expect(homeA).not.toBe(homeB)
    expect(homeA).not.toContain(f.ctx.sessionId)
    const count = calls.length
    await f.runtime.execute({ command: 'session', args: ['list'] }, a)
    await f.runtime.execute({ command: 'session', args: ['gc', '--ended', '--older-than', '0'] }, b)
    expect(calls.length).toBe(count + 2)
    expect(calls[count]!.home).toBe(homeA)
    expect(calls[count]!.policy.lockOwnerId).toBe('host-owner-a')
    expect(calls[count + 1]!.home).toBe(homeB)
    expect(calls[count + 1]!.policy.lockOwnerId).toBe('host-owner-b')
    expect(calls[count + 1]!.args).toEqual(['session', 'gc', '--ended', '--older-than', '0'])
  })

  test('native batch controls continuation and stop-on-error without host-side splitting or replay', async () => {
    for (const stop of [false, true]) {
      const f = fixture()
      let packets = 0
      handler = call => {
        if (!call.args.includes('batch')) return {}
        packets++
        expect(call.args.includes('--stop-on-error')).toBe(stop)
        const results = [{ ok: false, command: 'get', error: { code: 'ELEMENT_NOT_FOUND' } },
          ...(!stop ? [{ ok: true, command: 'get', data: { text: 'ok' } }] : [])]
        return { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results } }) }
      }
      const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
        { command: 'get', args: { ref_id: '@e1' } }, { command: 'get', args: { ref_id: '@e2' } },
      ]), ...(stop ? ['--stop-on-error'] : [])] }, f.ctx)
      expect(result.isError).toBe(true)
      expect(packets).toBe(1)
      const text = result.content.find(block => block.type === 'text')!
      if (text.type === 'text') expect(JSON.parse(text.text).data.results).toHaveLength(stop ? 1 : 2)
    }
  })

  test('one batch deadline is forwarded once to the native executor with all actions', async () => {
    const f = fixture(200)
    handler = call => {
      if (!call.args.includes('batch')) return {}
      expect(call.args[call.args.indexOf('--timeout-ms') + 1]).toBe('50')
      expect(JSON.parse(call.args[call.args.indexOf('batch') + 1]!)).toHaveLength(3)
      return { stdout: JSON.stringify({ ok: false, command: 'batch', error: { code: 'TIMEOUT', message: 'Batch deadline reached' } }) }
    }
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'get', args: { ref_id: '@e1' } }, { command: 'get', args: { ref_id: '@e2' } }, { command: 'get', args: { ref_id: '@e3' } },
    ]), '--timeout-ms', '50'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(calls.filter(call => call.args.includes('batch'))).toHaveLength(1)
  })

  test('clipboard image reads require host approval, use its approved path, and keep file-url as references', async () => {
    const f = fixture()
    const missing = await f.runtime.execute({ command: 'clipboard-set', args: ['--image', 'picture.png'] }, f.ctx)
    expect(missing.isError).toBe(true)
    expect(calls).toHaveLength(0)
    const asked: string[] = []
    const approved = path.join(root, 'approved-picture.png')
    const ctx = { ...f.ctx, authorizeReadPath: async (filename: string) => { asked.push(filename); return approved } }
    const result = await f.runtime.execute({ command: 'clipboard-set', args: ['--image=picture.png'] }, ctx)
    expect(result.isError).toBeUndefined()
    expect(asked).toEqual([path.join(root, 'picture.png')])
    expect(calls.at(-1)!.args).toContain(`--image=${approved}`)
    const before = asked.length
    await f.runtime.execute({ command: 'clipboard-set', args: ['--file-url', 'reference.txt', '--image', 'unused.png'] }, f.ctx)
    expect(asked.length).toBe(before)
  })

  test('batch image files are prepared once and denial prevents sending the native batch', async () => {
    const f = fixture()
    const asked: string[] = []
    const ctx = { ...f.ctx, authorizeReadPath: async (filename: string) => {
      asked.push(filename)
      if (asked.length === 2) throw new Error('File read was denied')
      return filename
    } }
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'clipboard-set', args: { image: 'first.png' } }, { command: 'clipboard-set', args: { image: 'second.png' } },
      { command: 'clipboard-set', args: { image: 'third.png' } },
    ])] }, ctx)
    expect(result.isError).toBe(true)
    expect(asked).toHaveLength(2)
    expect(calls.filter(call => call.args.includes('batch'))).toHaveLength(0)
  })

  test('cleanup preparation failure is observable and keeps later requests isolated', async () => {
    const f = fixture()
    let fail = false
    const ctx = { ...f.ctx, getAuthorization: () => { if (fail) throw new Error('Configuration unavailable'); return f.authorization } }
    await f.runtime.execute({ command: 'wait', args: ['1'] }, ctx)
    fail = true
    await expect(f.runtime.disposeSession(ctx.sessionId)).rejects.toThrow('cleanup failed')
    expect(f.runtime.isIsolated()).toBe(true)
    const before = calls.length
    expect((await f.runtime.execute({ command: 'click', args: ['@e1'] }, ctx)).isError).toBe(true)
    expect(calls).toHaveLength(before)
  })

  test('authorization generation is rechecked after asynchronous preparation and immediately after a result', async () => {
    const f = fixture()
    let generation = 'before'
    const ctx = { ...f.ctx,
      getAuthorization: async () => { await Promise.resolve(); generation = 'after'; return { ...f.authorization, hostGeneration: 'before' } },
      isAuthorizationCurrent: (authorization: { hostGeneration?: string }) => authorization.hostGeneration === generation,
    }
    expect((await f.runtime.execute({ command: 'status' }, ctx)).isError).toBe(true)
    expect(calls).toHaveLength(0)
    generation = 'before'
    const running = { ...ctx, getAuthorization: () => ({ ...f.authorization, hostGeneration: generation }) }
    handler = () => { generation = 'after'; return {} }
    expect((await f.runtime.execute({ command: 'status' }, running)).isError).toBe(true)
    expect(calls).toHaveLength(1)
  })

  test('each request uses its current absolute working directory for input approval and native execution', async () => {
    const f = fixture()
    const cwd = path.join(root, 'new-working-directory')
    const asked: string[] = []
    const ctx = { ...f.ctx, cwd, authorizeReadPath: async (filename: string) => { asked.push(filename); return filename } }
    await f.runtime.execute({ command: 'clipboard-set', args: ['--image', 'picture.png'] }, ctx)
    expect(asked).toEqual([path.join(cwd, 'picture.png')])
    expect(calls.every(call => call.cwd === cwd)).toBe(true)
  })

  test('missing build artifact before a physical command reports no delivery without isolating an unstarted process', async () => {
    const f = fixture()
    const runtime = createDesktopRuntime({ resolveBinary: async () => { throw new Error('Build artifact missing') }, configRoot: root, cwd: root, lockPath: path.join(root, 'computer-use.lock') })
    const result = await runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
    expect(result.isError).toBe(true)
    const text = result.content.find(block => block.type === 'text')!
    if (text.type === 'text') expect(JSON.parse(text.text).error.disposition.delivery).toBe('not_delivered')
    expect(runtime.isIsolated()).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('an oversized native batch response fails once without replaying actions', async () => {
    const f = fixture(200, 1024)
    handler = call => call.args.includes('batch') ? { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [1, 2, 3].map(() => (
      { ok: true, command: 'screenshot', data: { format: 'png', data: Buffer.alloc(300).toString('base64') } }
    )) } }) } : {}
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'screenshot', args: {} }, { command: 'screenshot', args: {} }, { command: 'screenshot', args: {} },
    ])] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(calls.filter(call => call.args.includes('batch'))).toHaveLength(1)
  })

  test('a normal native emergency-release error keeps input isolated after JSON, child close, and repeated cleanup', async () => {
    const f = fixture()
    handler = call => call.args.includes('press') ? { code: 1, stdout: JSON.stringify({ ok: false, command: 'press', error: {
      code: 'ACTION_FAILED', message: 'Input was interrupted after delivery',
      details: { delivered_events: 1, emergency_release_posted: true, emergency_release_acknowledged: false },
      disposition: { delivery: 'delivered_unverified', retry: 'unsafe' },
    } }) } : {}
    const result = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(true)
    const text = result.content.find(block => block.type === 'text')!
    if (text.type === 'text') {
      const error = JSON.parse(text.text).error
      expect(error.details.emergency_release_posted).toBe(true)
      expect(error.details.emergency_release_acknowledged).toBe(false)
      expect(error.disposition.retry).toBe('unsafe')
    }
    const count = calls.length
    expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)).isError).toBe(true)
    expect(calls.length).toBe(count)
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('not acknowledged')
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('not acknowledged')
    expect(f.runtime.isIsolated()).toBe(true)
    await expect(f.runtime.shutdown()).rejects.toThrow('not acknowledged')
  })

  test('an ordinary native error without unconfirmed-release evidence does not poison later requests', async () => {
    const f = fixture()
    let failed = false
    handler = call => {
      if (!call.args.includes('press') || failed) return {}
      failed = true
      return { code: 1, stdout: JSON.stringify({ ok: false, command: 'press', error: {
        code: 'ELEMENT_NOT_FOUND', details: { emergency_release_posted: false }, disposition: { delivery: 'not_delivered' },
      } }) }
    }
    expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)).isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(false)
    expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)).isError).toBeUndefined()
  })

  test('owned renderer exit uncertainty is retained and an unrelated successful session end cannot clear it', async () => {
    const f = fixture()
    const cleanup = { kind: 'owned_renderer', pid: 765432, process_instance: 'fixture-generation', session_id: 'native-1', exit_confirmed: false }
    handler = call => call.args.includes('cursor-overlay') ? { code: 1, stdout: JSON.stringify({ ok: false, command: 'cursor-overlay', error: {
      code: 'ACTION_FAILED', message: 'Owned renderer exit could not be confirmed',
      details: { requires_isolation: true, resource_cleanup: cleanup }, disposition: { delivery: 'delivery_uncertain', retry: 'unsafe' },
    } }) } : {}
    const result = await f.runtime.execute({ command: 'cursor-overlay', args: ['enable'] }, f.ctx)
    expect(result.isError).toBe(true)
    const text = result.content.find(block => block.type === 'text')!
    if (text.type === 'text') expect(JSON.parse(text.text).error.details.resource_cleanup).toEqual(cleanup)
    expect(f.runtime.isIsolated()).toBe(true)
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('exact resource')
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('exact resource')
    const count = calls.length
    expect((await f.runtime.execute({ command: 'click', args: ['@e1'] }, f.ctx)).isError).toBe(true)
    expect(calls.length).toBe(count)
  })

  test('renderer isolation reported while starting a session survives cleanup even without an owned-session record', async () => {
    const f = fixture()
    handler = () => ({ stdout: JSON.stringify({ ok: false, command: 'session', error: {
      code: 'ACTION_FAILED', details: { requires_isolation: true, resource_cleanup: {
        kind: 'owned_renderer', pid: 765432, process_instance: 'fixture-start-generation', session_id: 'native-unknown', exit_confirmed: false,
      } },
    } }) })
    const result = await f.runtime.execute({ command: 'session', args: ['start', '--cursor'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(true)
    const count = calls.length
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('exact resource')
    expect(calls.length).toBe(count)
  })

  test('native isolation inside a batch immediately stops later steps despite a successful outer envelope', async () => {
    for (const details of [
      { emergency_release_posted: true, emergency_release_acknowledged: false },
      { requires_isolation: true, resource_cleanup: { kind: 'owned_renderer', pid: 765432, process_instance: 'batch-generation', session_id: 'native-1', exit_confirmed: false } },
    ]) {
      const f = fixture()
      let steps = 0
      handler = call => {
        if (!call.args.includes('batch')) return {}
        steps++
        return { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [{ ok: false, command: 'press', error: {
          code: 'ACTION_FAILED', details, disposition: { delivery: 'delivered', retry: 'safe' },
        } }] } }) }
      }
      const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
        { command: 'press', args: { combo: 'Enter' } }, { command: 'press', args: { combo: 'Enter' } },
      ])] }, f.ctx)
      expect(result.isError).toBe(true)
      expect(f.runtime.isIsolated()).toBe(true)
      expect(steps).toBe(1)
    }
  })

  test('turn cleanup keeps prior request cancel markers until native session-end acknowledges ownership cleanup, then removes them before a new turn', async () => {
    const f = fixture()
    await f.runtime.execute({ command: 'wait', args: ['1'] }, f.ctx)
    const priorPaths = calls.map(call => String(call.policy.cancelFile))
    expect(priorPaths.every(filename => !existsSync(filename))).toBe(true)
    let cleanupObserved = false
    handler = call => {
      if (call.args.includes('end')) {
        cleanupObserved = true
        expect(priorPaths.every(filename => existsSync(filename))).toBe(true)
        expect(existsSync(String(call.policy.cancelFile))).toBe(false)
        expect(call.args.slice(0, 2)).toEqual(['--session', call.policy.nativeSessionId])
      }
      return {}
    }
    await f.runtime.disposeSession(f.ctx.sessionId)
    expect(cleanupObserved).toBe(true)
    expect(priorPaths.every(filename => !existsSync(filename))).toBe(true)
    handler = call => {
      expect(existsSync(String(call.policy.cancelFile))).toBe(false)
      return {}
    }
    expect((await f.runtime.execute({ command: 'wait', args: ['1'] }, f.ctx)).isError).toBeUndefined()
  })

  test('cooperative cancellation retains its marker after CLI close until explicit native cleanup confirms the session ended', async () => {
    const f = fixture()
    handler = call => {
      if (call.args.includes('get')) f.abort.abort()
      return {}
    }
    const result = await f.runtime.execute({ command: 'get', args: ['@e1'] }, f.ctx)
    expect(result.isError).toBe(true)
    const cancelledPath = String(calls.at(-1)!.policy.cancelFile)
    expect(await readFile(cancelledPath, 'utf8')).toBe('cancelled')
    handler = () => ({})
    await f.runtime.disposeSession(f.ctx.sessionId)
    expect(existsSync(cancelledPath)).toBe(false)
    const next = { ...f.ctx, signal: new AbortController().signal }
    expect((await f.runtime.execute({ command: 'wait', args: ['1'] }, next)).isError).toBeUndefined()
  })

  test('explicit and implicit successful starts retain cleanup identity when cancellation rejects the completed reply', async () => {
    for (const command of [{ command: 'session', args: ['start', '--cursor'] }, { command: 'get', args: ['@e1'] }]) {
      const f = fixture()
      handler = call => call.args.includes('start') ? { afterStdout: () => f.abort.abort() } : {}
      expect((await f.runtime.execute(command, f.ctx)).isError).toBe(true)
      const start = calls.at(-1)!
      const startId = `native-${calls.length}`
      const marker = String(start.policy.cancelFile)
      expect(await readFile(marker, 'utf8')).toBe('cancelled')
      handler = call => {
        expect(call.args).toEqual(['--session', startId, 'session', 'end', startId])
        expect(existsSync(marker)).toBe(true)
        return {}
      }
      await f.runtime.disposeSession(f.ctx.sessionId)
      expect(existsSync(marker)).toBe(false)
      expect(f.runtime.isIsolated()).toBe(false)
    }
  })

  test('authorization changes after a successful start still clean its exact owned session', async () => {
    for (const command of [{ command: 'session', args: ['start', '--cursor'] }, { command: 'get', args: ['@e1'] }]) {
      const f = fixture()
      let generationCurrent = true
      const ctx = { ...f.ctx, isAuthorizationCurrent: () => generationCurrent }
      handler = () => ({ afterStdout: () => { generationCurrent = false } })
      expect((await f.runtime.execute(command, ctx)).isError).toBe(true)
      const start = calls.at(-1)!
      const startId = `native-${calls.length}`
      expect(await readFile(String(start.policy.cancelFile), 'utf8')).toBe('cancelled')
      handler = call => { expect(call.args).toEqual(['--session', startId, 'session', 'end', startId]); return {} }
      await f.runtime.disposeSession(ctx.sessionId)
      expect(existsSync(String(start.policy.cancelFile))).toBe(false)
      expect(f.runtime.isIsolated()).toBe(false)
    }
  })

  test('a complete start identity arriving after cancellation is retained for exact cleanup without retrying creation', async () => {
    const f = fixture()
    handler = () => { f.abort.abort(); return {} }
    expect((await f.runtime.execute({ command: 'session', args: ['start', '--cursor'] }, f.ctx)).isError).toBe(true)
    const marker = String(calls.at(-1)!.policy.cancelFile)
    const nativeId = `native-${calls.length}`
    expect(await readFile(marker, 'utf8')).toBe('cancelled')
    expect(f.runtime.isIsolated()).toBe(false)
    const count = calls.length
    handler = call => {
      expect(call.args).toEqual(['--session', nativeId, 'session', 'end', nativeId])
      return {}
    }
    await f.runtime.disposeSession(f.ctx.sessionId)
    expect(existsSync(marker)).toBe(false)
    expect(calls).toHaveLength(count + 1)
    expect(calls.filter(call => call.args.includes('start'))).toHaveLength(1)
  })

  test('an invalid successful start reply cannot be silently replayed or lose cancellation ownership', async () => {
    const f = fixture()
    handler = () => ({ stdout: JSON.stringify({ ok: true, command: 'session', data: {} }) })
    expect((await f.runtime.execute({ command: 'session', args: ['start'] }, f.ctx)).isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(true)
    const marker = String(calls.at(-1)!.policy.cancelFile)
    expect(await readFile(marker, 'utf8')).toBe('cancelled')
    const count = calls.length
    expect((await f.runtime.execute({ command: 'session', args: ['start'] }, f.ctx)).isError).toBe(true)
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('session start')
    expect(calls).toHaveLength(count)
    expect(existsSync(marker)).toBe(true)
  })

  test('start cancellation during authorization preparation never spawns or isolates an undelivered request', async () => {
    const f = fixture()
    const ctx = { ...f.ctx, getAuthorization: async () => { f.abort.abort(); return f.authorization } }
    expect((await f.runtime.execute({ command: 'session', args: ['start', '--cursor'] }, ctx)).isError).toBe(true)
    expect(calls).toHaveLength(0)
    expect(f.runtime.isIsolated()).toBe(false)
    await f.runtime.disposeSession(ctx.sessionId)
    expect(f.runtime.isIsolated()).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('unknown CLI exit keeps cancellation markers and isolation until that CLI exits and native session cleanup succeeds', async () => {
    // Real child-process handles keep the loop live; this transport uses only
    // in-memory emitters, so retain the loop for the runner's unref grace timers.
    const keepAlive = setInterval(() => {}, 50)
    try {
    const f = fixture(5)
    handler = call => call.args.includes('get') ? { hang: true, killCloses: false } : {}
    const result = await f.runtime.execute({ command: 'get', args: ['@e1'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(true)
    const cancelledPath = String(calls.at(-1)!.policy.cancelFile)
    expect(await readFile(cancelledPath, 'utf8')).toBe('cancelled')
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('not confirmed exit')
    expect(existsSync(cancelledPath)).toBe(true)
    children.at(-1)!.finish()
    await Promise.resolve()
    handler = () => ({})
    await f.runtime.disposeSession(f.ctx.sessionId)
    expect(existsSync(cancelledPath)).toBe(false)
    expect(f.runtime.isIsolated()).toBe(false)
    } finally { clearInterval(keepAlive) }
  }, 10_000)
})


test.skipIf(process.platform !== 'win32')('enabled Windows desktop passes desktop scope without individual app approval', async () => {
  const f = fixture()
  f.authorization.allowedApps = [{ bundleId: 'ambiguous-legacy-app', tier: 'full' }]
  await f.runtime.execute({ command: 'mouse-click', args: ['--xy', '100,200'], headed: true }, f.ctx)
  const physical = calls.find(call => call.args.includes('mouse-click'))!
  expect(physical.policy).not.toHaveProperty('allowedApps')
  expect(physical.policy).not.toHaveProperty('globalDesktop')
  expect(physical.policy.grantFlags).not.toHaveProperty('systemKeyCombos')
  expect(physical.policy.grantFlags.clipboardRead).toBe(false)
  await f.runtime.disposeSession(f.ctx.sessionId)
})


test.skipIf(process.platform !== 'win32')('Windows physical commands select headed mode without a failed headless round trip', async () => {
  const f = fixture()
  await f.runtime.execute({ command: 'mouse-click', args: ['--xy', '100,200'] }, f.ctx)
  expect(calls.find(call => call.args.includes('mouse-click'))!.args).toContain('--headed')
  await f.runtime.disposeSession(f.ctx.sessionId)
})


test('a simple three-action native batch is forwarded in one process and remains one process when repeated', async () => {
  const f = fixture()
  const sentBatches: unknown[][] = []
  handler = call => {
    const index = call.args.indexOf('batch')
    if (index < 0) return {}
    const entries = JSON.parse(call.args[index + 1]!)
    sentBatches.push(entries)
    return { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: entries.map((entry: {command: string}) => ({ok: true, command: entry.command})) } }) }
  }
  const input = { command: 'batch', args: [JSON.stringify([
    { command: 'mouse-click', args: { xy: '100,200' } },
    { command: 'press', args: { combo: 'Ctrl+A' } },
    { command: 'press', args: { combo: 'Enter' } },
  ])] }
  expect((await f.runtime.execute(input, f.ctx)).isError).not.toBe(true)
  expect((await f.runtime.execute(input, f.ctx)).isError).not.toBe(true)
  expect(sentBatches.map(entries => entries.length)).toEqual([3, 3])
  expect(calls.filter(call => call.args.includes('start'))).toHaveLength(1)
  await f.runtime.disposeSession(f.ctx.sessionId)
})


function releaseAck(call: Call, overrides: Record<string, unknown> = {}) {
  return { scope: 'invocation_owned', native_session_id: call.policy.nativeSessionId,
    status: 'confirmed', owned_remaining: 0, cleanup_requested_events: 0, cleanup_accepted_events: 0, ...overrides }
}

function resultEnvelope(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content.find(block => block.type === 'text')!.text!)
}

describe('current native invocation input release acknowledgement', () => {
  test('a complete confirmed result followed by ctx cancellation does not falsely isolate released input', async () => {
    const f = fixture()
    handler = call => call.args.includes('press') ? {
      stdout: JSON.stringify({ ok: true, command: 'press', data: { disposition: { delivery: 'delivered_unverified' } }, input_release: releaseAck(call) }),
      afterClose: () => f.abort.abort(),
    } : {}
    const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
    expect(response.isError).toBe(true)
    expect(resultEnvelope(response).error.disposition.delivery).toBe('delivery_uncertain')
    expect(f.runtime.isIsolated()).toBe(false)
    expect(calls.filter(call => call.args.includes('press'))).toHaveLength(1)
    handler = () => ({})
    await f.runtime.disposeSession(f.ctx.sessionId)
    expect(f.runtime.isIsolated()).toBe(false)
    expect((await f.runtime.execute({ command: 'wait', args: ['1'] }, { ...f.ctx, signal: new AbortController().signal })).isError).toBeUndefined()
  })

  test('a complete same-child ACK before cooperative cancellation is usable from completedResult', async () => {
    const f = fixture()
    handler = call => call.args.includes('press') ? {
      stdout: JSON.stringify({ ok: true, command: 'press', input_release: releaseAck(call) }),
      afterStdout: () => f.abort.abort(),
    } : {}
    const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
    expect(response.isError).toBe(true)
    expect(resultEnvelope(response).error.code).toBe('CANCELLED')
    expect(resultEnvelope(response).error.disposition.delivery).toBe('delivery_uncertain')
    expect(f.runtime.isIsolated()).toBe(false)
    handler = () => ({})
    await f.runtime.disposeSession(f.ctx.sessionId)
  })

  test('partial delivery plus confirmed cleanup preserves the native failure without replay or release isolation', async () => {
    const f = fixture()
    const error = { code: 'ACTION_FAILED', message: 'SendInput did not accept all requested events',
      details: { delivered_events: 1, emergency_release_posted: true, emergency_release_acknowledged: false },
      disposition: { delivery: 'delivery_uncertain', retry: 'unsafe' } }
    handler = call => call.args.includes('press') ? { code: 1,
      stdout: JSON.stringify({ ok: false, command: 'press', error, input_release: releaseAck(call, { cleanup_requested_events: 1, cleanup_accepted_events: 1 }) }),
    } : {}
    const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
    expect(response.isError).toBe(true)
    expect(resultEnvelope(response).error).toEqual(error)
    expect(f.runtime.isIsolated()).toBe(false)
    expect(calls.filter(call => call.args.includes('press'))).toHaveLength(1)
    handler = () => ({})
    await f.runtime.disposeSession(f.ctx.sessionId)
  })

  test('an explicitly unconfirmed top-level ACK isolates even when owned_remaining is zero and the envelope succeeds', async () => {
    const f = fixture()
    handler = call => call.args.includes('press') ? {
      stdout: JSON.stringify({ ok: true, command: 'press', input_release: releaseAck(call, { status: 'unconfirmed' }) }),
    } : {}
    expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)).isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(true)
    handler = () => ({})
    await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
  })

  test('absent, nested, wrong-session, wrong-command and malformed ACKs do not clear a cancelled physical invocation', async () => {
    for (const variant of ['absent', 'nested', 'session', 'command', 'field', 'status', 'count', 'remaining']) {
      const f = fixture()
      handler = call => {
        if (!call.args.includes('press')) return {}
        const ack = releaseAck(call)
        if (variant === 'session') ack.native_session_id = 'old-native-session'
        if (variant === 'field') delete (ack as Partial<typeof ack>).scope
        if (variant === 'status') ack.status = 'unconfirmed'
        if (variant === 'count') ack.cleanup_accepted_events = -1
        if (variant === 'remaining') ack.owned_remaining = 1
        const envelope = { ok: true, command: variant === 'command' ? 'session' : 'press',
          ...(variant === 'nested' ? { data: { results: [{ ok: true, command: 'press', input_release: ack }] } }
            : variant === 'absent' ? {} : { input_release: ack }) }
        return { stdout: JSON.stringify(envelope), afterClose: () => f.abort.abort() }
      }
      const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
      expect(response.isError).toBe(true)
      expect(f.runtime.isIsolated()).toBe(true)
      const before = calls.length
      expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, { ...f.ctx, signal: new AbortController().signal })).isError).toBe(true)
      expect(calls.length).toBe(before)
      handler = call => ({ stdout: JSON.stringify({ ok: true, command: 'session', input_release: releaseAck(call) }) })
      await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
      expect(f.runtime.isIsolated()).toBe(true)
    }
  })

  test('a fresh cleanup ACK cannot clear an older invocation, and confirmed input cannot clear owned-resource isolation', async () => {
    for (const ownedResource of [false, true]) {
      const f = fixture()
      handler = call => call.args.includes('press') ? {
        stdout: ownedResource ? JSON.stringify({ ok: false, command: 'press', input_release: releaseAck(call), error: {
          code: 'ACTION_FAILED', details: { requires_isolation: true, resource_cleanup: { exit_confirmed: false } },
          disposition: { delivery: 'delivery_uncertain', retry: 'unsafe' },
        } }) : 'no complete native response',
      } : {}
      expect((await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)).isError).toBe(true)
      expect(f.runtime.isIsolated()).toBe(true)
      handler = call => ({ stdout: JSON.stringify({ ok: true, command: 'session', input_release: releaseAck(call) }) })
      await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
      await expect(f.runtime.shutdown()).rejects.toThrow()
      expect(f.runtime.isIsolated()).toBe(true)
    }
  })

  test('a complete parseable ACK emitted before forced termination cannot clear input isolation', async () => {
    const f = fixture(5)
    let forceRequests = 0
    handler = call => {
      if (!call.args.includes('press')) return {}
      queueMicrotask(() => {
        const child = children.at(-1)! as typeof children[number] & { stdout: PassThrough }
        child.stdout.write(JSON.stringify({ ok: true, command: 'press', input_release: releaseAck(call) }))
      })
      return { hang: true, onForce: () => { forceRequests++ } }
    }
    const keepAlive = setInterval(() => {}, 50)
    try {
      const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
      expect(response.isError).toBe(true)
      expect(forceRequests).toBe(1)
      expect(f.runtime.isIsolated()).toBe(true)
      handler = () => ({})
      await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
      expect(calls.filter(call => call.args.includes('press'))).toHaveLength(1)
    } finally { clearInterval(keepAlive) }
  }, 10_000)
})


test('post-dispatch authorization changes stay unknown while only a confirmed invocation avoids release isolation', async () => {
  for (const confirmed of [false, true]) {
    const earlierPresses = calls.filter(call => call.args.includes('press')).length
    const f = fixture()
    let current = true
    const ctx = { ...f.ctx, isAuthorizationCurrent: () => current }
    handler = call => call.args.includes('press') ? {
      stdout: JSON.stringify({ ok: true, command: 'press', ...(confirmed ? { input_release: releaseAck(call) } : {}) }),
      afterClose: () => { current = false },
    } : {}
    const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, ctx)
    expect(resultEnvelope(response).error.disposition.delivery).toBe('delivery_uncertain')
    expect(f.runtime.isIsolated()).toBe(!confirmed)
    expect(calls.filter(call => call.args.includes('press')).length - earlierPresses).toBe(1)
    handler = () => ({})
    if (confirmed) await f.runtime.disposeSession(ctx.sessionId)
    else await expect(f.runtime.disposeSession(ctx.sessionId)).rejects.toThrow()
  }
})

test('invalid trailing stdout after cooperative cancellation cannot acknowledge a parseable ACK prefix', async () => {
  const f = fixture()
  handler = call => call.args.includes('press') ? {
    stdout: JSON.stringify({ ok: true, command: 'press', input_release: releaseAck(call) }),
    afterStdout: () => f.abort.abort(), afterCancelStdout: 'lost trailing bytes',
  } : {}
  const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
  expect(response.isError).toBe(true)
  expect(resultEnvelope(response).error.disposition.delivery).toBe('delivery_uncertain')
  expect(f.runtime.isIsolated()).toBe(true)
  handler = () => ({})
  await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
})

test('batch release ACK covers the invocation without turning a partial step into success or letting the last step clear an unconfirmed batch', async () => {
  for (const confirmed of [false, true]) {
    const earlierBatches = calls.filter(call => call.args.includes('batch')).length
    const f = fixture()
    const error = { code: 'ACTION_FAILED', details: { emergency_release_posted: true, emergency_release_acknowledged: false },
      disposition: { delivery: 'delivery_uncertain', retry: 'unsafe' } }
    handler = call => call.args.includes('batch') ? { stdout: JSON.stringify({ ok: true, command: 'batch',
      data: { results: [{ ok: false, command: 'press', error }, { ok: true, command: 'press' }] },
      input_release: releaseAck(call, confirmed ? {} : { status: 'unconfirmed', owned_remaining: 1 }),
    }) } : {}
    const response = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'press', args: { combo: 'a' } }, { command: 'press', args: { combo: 'b' } },
    ])] }, f.ctx)
    expect(response.isError).toBe(true)
    expect(f.runtime.isIsolated()).toBe(!confirmed)
    if (confirmed) expect(resultEnvelope(response).data.results[0].error).toEqual(error)
    expect(calls.filter(call => call.args.includes('batch')).length - earlierBatches).toBe(1)
    handler = () => ({})
    if (confirmed) await f.runtime.disposeSession(f.ctx.sessionId)
    else await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
  }
})


// Exact reply from the independently owned-window cancel run; this test uses only a fake child.
const observedCancelledDrag = "{\"version\":\"2.5\",\"ok\":false,\"command\":\"drag\",\"error\":{\"code\":\"POLICY_DENIED\",\"message\":\"Host desktop request expired or was cancelled\",\"suggestion\":\"Inspect the source and destination before retrying; the emergency release was posted without an OS acknowledgement\",\"details\":{\"delivered_events\":1,\"emergency_release_acknowledged\":false,\"emergency_release_posted\":true,\"input\":{\"accepted_events\":4,\"requested_events\":4}},\"disposition\":{\"delivery\":\"delivery_uncertain\",\"retry\":\"unsafe\"}},\"input_release\":{\"cleanup_accepted_events\":1,\"cleanup_requested_events\":1,\"native_session_id\":\"run-1797100980441-35480-0\",\"owned_remaining\":0,\"scope\":\"invocation_owned\",\"status\":\"confirmed\"}}\n"


test('the real cancelled drag reply arriving after ctx abort releases only that fake child invocation', async () => {
  const f = fixture()
  const nativeSession = JSON.parse(observedCancelledDrag).input_release.native_session_id
  handler = call => {
    if (call.args.includes('start')) return { stdout: JSON.stringify({ ok: true, command: 'session', data: { session_id: nativeSession } }) }
    if (!call.args.includes('drag')) return {}
    return { code: 1, stdout: '', afterStdout: () => f.abort.abort(), afterCancelStdout: observedCancelledDrag }
  }
  const response = await f.runtime.execute({ command: 'drag', headed: true,
    args: ['--from-xy', '238,161', '--to-xy', '258,161', '--duration', '2000', '--drop-delay', '1000', '--timeout-ms', '5000'],
  }, f.ctx)
  expect(response.isError).toBe(true)
  expect(resultEnvelope(response).error.code).toBe('CANCELLED')
  expect(resultEnvelope(response).error.disposition.delivery).toBe('delivery_uncertain')
  expect(f.runtime.isIsolated()).toBe(false)
  expect(calls.filter(call => call.args.includes('drag'))).toHaveLength(1)
  const next = { ...f.ctx, signal: new AbortController().signal }
  const beforeRead = calls.length
  expect((await f.runtime.execute({ command: 'list-windows' }, next)).isError).toBeUndefined()
  expect(calls.length - beforeRead).toBe(1)
  await f.runtime.disposeSession(f.ctx.sessionId)
})


test('timeout followed by a bounded same-child ACK and normal close keeps the action unknown without release isolation', async () => {
  const f = fixture(5)
  handler = call => call.args.includes('press') ? { delayMs: 20, code: 1,
    stdout: JSON.stringify({ ok: false, command: 'press', error: { disposition: { delivery: 'delivery_uncertain' } }, input_release: releaseAck(call) }),
  } : {}
  const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
  expect(response.isError).toBe(true)
  expect(resultEnvelope(response).error.code).toBe('TIMEOUT')
  expect(resultEnvelope(response).error.disposition.delivery).toBe('delivery_uncertain')
  expect(f.runtime.isIsolated()).toBe(false)
  expect(calls.filter(call => call.args.includes('press'))).toHaveLength(1)
  handler = () => ({})
  await f.runtime.disposeSession(f.ctx.sessionId)
})

test('post-abort output overflow cannot use a valid collected ACK to clear input isolation', async () => {
  const f = fixture(25, 1024)
  handler = call => call.args.includes('press') ? {
    stdout: JSON.stringify({ ok: true, command: 'press', input_release: releaseAck(call) }),
    afterStdout: () => f.abort.abort(), afterCancelStdout: 'x'.repeat(2048),
  } : {}
  const response = await f.runtime.execute({ command: 'press', args: ['Enter'] }, f.ctx)
  expect(response.isError).toBe(true)
  expect(resultEnvelope(response).error.code).toBe('CANCELLED')
  expect(f.runtime.isIsolated()).toBe(true)
  handler = () => ({})
  await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow()
})


test('a cancelled start without any recoverable session envelope retains controls and isolation', async () => {
  const f = fixture()
  handler = () => { f.abort.abort(); return { stdout: 'no valid session envelope' } }
  expect((await f.runtime.execute({ command: 'session', args: ['start', '--cursor'] }, f.ctx)).isError).toBe(true)
  const marker = String(calls.at(-1)!.policy.cancelFile)
  expect(await readFile(marker, 'utf8')).toBe('cancelled')
  expect(f.runtime.isIsolated()).toBe(true)
  const count = calls.length
  await expect(f.runtime.disposeSession(f.ctx.sessionId)).rejects.toThrow('session start')
  await expect(f.runtime.shutdown()).rejects.toThrow('session start')
  expect(existsSync(marker)).toBe(true)
  expect(calls).toHaveLength(count)
})
