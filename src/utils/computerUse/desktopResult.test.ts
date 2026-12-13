import { expect, test } from 'bun:test'
import { parseAgentDesktopInputRelease, parseAgentDesktopProcessEnvelope } from './desktopResult.js'

test('lease diagnostics identify the shared lock without changing delivery or retry semantics', () => {
  const error = { code: 'INTERNAL', message: 'lock directory is not trustworthy: denied',
    details: { kind: 'lease_directory_untrusted' }, disposition: { delivery: 'not_delivered', retry: 'safe' } }
  const result = parseAgentDesktopProcessEnvelope({ stdout: JSON.stringify({ ok: false, command: 'focus-window', error }), stderr: '', exitCode: 1 })
  expect(result.error).toMatchObject(error)
  expect(result.error?.suggestion).toContain('independently of state_root')
  expect(result.error?.suggestion).toContain('Stop input attempts')
})

test('generic access denied is preserved without guessing isolation or an ACL cause', () => {
  const envelope = { ok: false, command: 'mouse-click', error: { code: 'INTERNAL', message: 'Access denied (os error 5)' } }
  expect(parseAgentDesktopProcessEnvelope({ stdout: JSON.stringify(envelope), stderr: '', exitCode: 1 })).toEqual(envelope)
})


test('empty window and app lists explain the observation without inventing a cause', () => {
  for (const command of ['list-windows', 'list-apps']) {
    const original = { ok: true, command, data: [] }
    const result = parseAgentDesktopProcessEnvelope({ stdout: JSON.stringify(original), stderr: '', exitCode: 0 })
    expect(result).toMatchObject({ data: [] })
    expect(result.guidance).toContain('No visible')
    expect(result.guidance).toContain('does not establish')
    expect(result.ok).toBe(true)
  }
})

test('snapshot with no actionable refs gives a physical-input route without another permission round', () => {
  const original = { ok: true, command: 'snapshot', data: { ref_count: 0, tree: { role: 'window' } } }
  const result = parseAgentDesktopProcessEnvelope({ stdout: JSON.stringify(original), stderr: '', exitCode: 0 })
  expect(result.data).toEqual(original.data)
  expect(result.guidance).toContain('coordinate')
  expect(result.guidance).not.toContain('request_access')
})

test('normal snapshot and legitimate origin retain their existing response', () => {
  for (const envelope of [
    { ok: true, command: 'snapshot', data: { ref_count: 2 } },
    { ok: true, command: 'cursor-position', data: { x: 0, y: 0 } },
  ]) expect(parseAgentDesktopProcessEnvelope({ stdout: JSON.stringify(envelope), stderr: '', exitCode: 0 })).toEqual(envelope)
})


function inputReleaseResult(release: Record<string, unknown> = {}) {
  return { stdout: JSON.stringify({ ok: false, command: 'press', error: { disposition: { delivery: 'delivery_uncertain' } }, input_release: {
    scope: 'invocation_owned', native_session_id: 'owned-session', status: 'confirmed', owned_remaining: 0,
    cleanup_requested_events: 1, cleanup_accepted_events: 1, ...release,
  } }), stderr: '', exitCode: 1, closed: true as const, stdoutComplete: true, forceTerminationRequested: false, exitSignal: null }
}

test('current invocation release ACK is parsed independently of failed delivery', () => {
  const result = inputReleaseResult()
  expect(parseAgentDesktopInputRelease(result, 'owned-session', 'press')).toEqual(JSON.parse(result.stdout).input_release)
  expect(JSON.parse(result.stdout).error.disposition.delivery).toBe('delivery_uncertain')
  expect(parseAgentDesktopInputRelease(inputReleaseResult({ status: 'unconfirmed', owned_remaining: 0, cleanup_accepted_events: 0 }), 'owned-session', 'press')?.status).toBe('unconfirmed')
})

test('release ACK requires all exact fields and consistent nonnegative event counts', () => {
  for (const field of ['scope', 'native_session_id', 'status', 'owned_remaining', 'cleanup_requested_events', 'cleanup_accepted_events']) {
    const result = inputReleaseResult()
    const envelope = JSON.parse(result.stdout)
    delete envelope.input_release[field]
    result.stdout = JSON.stringify(envelope)
    expect(parseAgentDesktopInputRelease(result, 'owned-session', 'press')).toBeUndefined()
  }
  for (const release of [
    { scope: 'global' }, { native_session_id: 'old-session' }, { status: 'done' }, { owned_remaining: 1 },
    { owned_remaining: -1 }, { cleanup_requested_events: 0.5 }, { cleanup_accepted_events: 2 },
    { cleanup_accepted_events: 0 }, { cleanup_requested_events: Number.MAX_SAFE_INTEGER + 1 },
  ]) expect(parseAgentDesktopInputRelease(inputReleaseResult(release), 'owned-session', 'press')).toBeUndefined()
})

test('release ACK cannot come from a nested result, wrong command or missing current session', () => {
  const result = inputReleaseResult()
  expect(parseAgentDesktopInputRelease(result, 'owned-session', 'batch')).toBeUndefined()
  expect(parseAgentDesktopInputRelease(result, undefined, 'press')).toBeUndefined()
  const envelope = JSON.parse(result.stdout)
  result.stdout = JSON.stringify({ ok: true, command: 'batch', data: { results: [envelope] } })
  expect(parseAgentDesktopInputRelease(result, 'owned-session', 'batch')).toBeUndefined()
  result.stdout = 'CC_HAHA ' + JSON.stringify(envelope)
  expect(parseAgentDesktopInputRelease(result, 'owned-session', 'press')).toBeUndefined()
})

test('parseable stdout alone cannot replace complete normal-close transport facts', () => {
  for (const provenance of [
    { closed: undefined }, { stdoutComplete: undefined }, { stdoutComplete: false },
    { forceTerminationRequested: undefined }, { forceTerminationRequested: true },
    { exitSignal: undefined }, { exitSignal: 'SIGKILL' as const },
  ]) expect(parseAgentDesktopInputRelease({ ...inputReleaseResult(), ...provenance }, 'owned-session', 'press')).toBeUndefined()
})
