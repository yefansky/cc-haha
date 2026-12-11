import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

type Call = { args: string[]; policy: Record<string, any>; home: string; cwd: string; environment: NodeJS.ProcessEnv }
const calls: Call[] = []
let handler: (call: Call) => { stdout?: string; code?: number; hang?: boolean; killCloses?: boolean; delayMs?: number; afterStdout?: () => void } = () => ({})
const children: Array<EventEmitter & { finish: () => void }> = []
const originalChildProcess = { ...await import('node:child_process') }
mock.module('node:child_process', () => ({ ...originalChildProcess, spawn: (_binary: string, args: string[], options: any) => {
  const child = Object.assign(new EventEmitter(), { pid: 123456, exitCode: null as number | null,
    stdout: new PassThrough(), stderr: new PassThrough(), unref() {}, kill() { if (result.killCloses !== false) queueMicrotask(finish); return true }, finish: () => finish() })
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
    const deliver = () => { child.stdout.write(result.stdout ?? JSON.stringify({ ok: true, command, data })); result.afterStdout?.(); finish() }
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
    expect(calls[1]!.policy.allowedApps).toEqual([{ bundleId: 'our-test.exe', tier: 'full' }])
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
    if (text.type === 'text') expect(JSON.parse(text.text).data.results).toHaveLength(1)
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

  test('batch continues a definitely undelivered ordinary failure by default, while stop-on-error stops it', async () => {
    for (const stop of [false, true]) {
      const f = fixture()
      let steps = 0
      handler = call => {
        if (!call.args.includes('batch')) return {}
        steps++
        return { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [{ ok: steps !== 1, command: 'get',
          ...(steps === 1 ? { error: { code: 'ELEMENT_NOT_FOUND', disposition: { delivery: 'not_delivered' } } } : { data: { text: 'ok' } }),
        }] } }) }
      }
      const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
        { command: 'get', args: { ref_id: '@e1' } }, { command: 'get', args: { ref_id: '@e2' } },
      ]), ...(stop ? ['--stop-on-error'] : [])] }, f.ctx)
      expect(result.isError).toBe(true)
      expect(steps).toBe(stop ? 1 : 2)
    }
  })

  test('batch uses one absolute deadline rather than resetting its budget for each native step', async () => {
    const f = fixture(200)
    let elapsed = 1000
    const clock = spyOn(performance, 'now').mockImplementation(() => elapsed)
    const budgets: number[] = []
    handler = call => {
      if (!call.args.includes('batch')) return {}
      budgets.push(Number(call.args[call.args.indexOf('--timeout-ms') + 1]))
      elapsed += 35
      return { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [{ ok: true, command: 'get' }] } }) }
    }
    try {
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'get', args: { ref_id: '@e1' } }, { command: 'get', args: { ref_id: '@e2' } }, { command: 'get', args: { ref_id: '@e3' } },
    ]), '--timeout-ms', '50'] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(budgets).toHaveLength(2)
    expect(budgets[1]!).toBeLessThan(budgets[0]!)
    } finally { clock.mockRestore() }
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

  test('clipboard image batch steps request read approval separately and a denial stops later steps', async () => {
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
    expect(calls.filter(call => call.args.includes('batch'))).toHaveLength(1)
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

  test('batch enforces a cumulative output budget while preserving prior delivered images and never replaying the omitted step', async () => {
    const f = fixture(200, 1024)
    handler = call => call.args.includes('batch') ? { stdout: JSON.stringify({ ok: true, command: 'batch', data: { results: [
      { ok: true, command: 'screenshot', data: { format: 'png', data: Buffer.alloc(300).toString('base64') } },
    ] } }) } : {}
    const result = await f.runtime.execute({ command: 'batch', args: [JSON.stringify([
      { command: 'screenshot', args: {} }, { command: 'screenshot', args: {} }, { command: 'screenshot', args: {} },
    ])] }, f.ctx)
    expect(result.isError).toBe(true)
    expect(calls.filter(call => call.args.includes('batch'))).toHaveLength(2)
    expect(result.content.filter(block => block.type === 'image')).toHaveLength(1)
    const text = result.content.find(block => block.type === 'text')!
    if (text.type === 'text') expect(JSON.parse(text.text).data.results.at(-1).response.error.code).toBe('OUTPUT_LIMIT')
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

  test('a delivered start with no recoverable identity retains its marker and isolation without retrying creation', async () => {
    const f = fixture()
    handler = () => { f.abort.abort(); return {} }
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
