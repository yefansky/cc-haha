import { describe, expect, test } from 'bun:test'
import type { BatchInput, PointTarget } from './unifiedProtocol.js'
import { buildUnifiedComputerUseTools, normalizeNativeActionReceipt, parseUnifiedToolInput, summarizeBatchPrefix, summarizeMissingBatchReceipts } from './unifiedProtocol.js'

const point: PointTarget = { kind: 'point', observation_id: 'o1', x: 200, y: 100 }
const meta = { index: 0, action: 'click', route: 'keyboard_mouse', backend: 'agent_desktop' } as const

describe('the sole model contract', () => {
  test('schema and parser preserve structured steps while rejecting legacy or mixed batches', () => {
    const input: BatchInput = { observation_id: 'o1', steps: [{ action: 'click', target: point }, { action: 'type', text: '中文\n下一行' }] }
    expect(parseUnifiedToolInput('computer_batch', input)).toEqual(input)
    for (const invalid of [{ actions: [] }, { ...input, actions: [] }, { steps: [{ action: 'left_click', coordinate: [1, 2] }] }, { steps: [] }]) {
      expect(() => parseUnifiedToolInput('computer_batch', invalid)).toThrow()
    }
    const tools = buildUnifiedComputerUseTools()
    expect(tools.map(tool => tool.name)).toEqual(['computer_observe', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_batch', 'computer_window', 'computer_wait', 'computer_mouse', 'computer_zoom', 'computer_clipboard'])
    const schema = tools.find(tool => tool.name === 'computer_batch')!.inputSchema
    expect(schema.required).toContain('steps')
    expect(schema.properties).toHaveProperty('steps')
    expect(schema.properties).not.toHaveProperty('actions')
    expect(schema.additionalProperties).toBe(false)
  })

  test('model input cannot assign host identity, raw physical coordinates or effect evidence', () => {
    for (const input of [{ target: point, session_id: 'other' }, { target: { kind: 'physical', x: 10, y: 20 } }, { target: point, effect: 'verified' }]) {
      expect(() => parseUnifiedToolInput('computer_click', input)).toThrow()
    }
    expect(() => parseUnifiedToolInput('computer_observe', { kind: 'screenshot', window_id: 'w-1', display_id: 'd1' })).toThrow()
    expect(parseUnifiedToolInput('computer_observe', { kind: 'windows' })).toEqual({ kind: 'windows' })
  })

  test('replace requires a control ref, while current focus and explicit window insert remain valid', () => {
    expect(parseUnifiedToolInput('computer_type', { text: '你好' })).toEqual({ text: '你好' })
    expect(parseUnifiedToolInput('computer_type', { text: '你好', target: { kind: 'window', window_id: 'w-1' } })).toHaveProperty('target.window_id', 'w-1')
    expect(() => parseUnifiedToolInput('computer_type', { text: 'x', mode: 'replace' })).toThrow()
    expect(() => parseUnifiedToolInput('computer_type', { text: 'x', mode: 'replace', target: { kind: 'window', window_id: 'w-1' } })).toThrow()
    expect(parseUnifiedToolInput('computer_type', { text: '', mode: 'replace', target: { kind: 'ref', observation_id: 'o1', ref: '@s1:e1' } })).toHaveProperty('mode', 'replace')
  })

  test('invalid numeric input never becomes a physical operation', () => {
    for (const x of [NaN, Infinity, -1]) expect(() => parseUnifiedToolInput('computer_click', { target: { ...point, x } })).toThrow()
    for (const amount of [-1, 1.5, Infinity, 101]) expect(() => parseUnifiedToolInput('computer_scroll', { target: point, direction: 'down', amount })).toThrow()
    for (const repeat of [0, 1.5, 101]) expect(() => parseUnifiedToolInput('computer_key', { keys: 'Enter', repeat })).toThrow()
  })
})

describe('delivery is independent of effect', () => {
  test('only scoped native verification proves a control effect, never application commit', () => {
    const receipt = normalizeNativeActionReceipt({ ...meta, action: 'type', route: 'uia' }, { ok: true, data: {
      disposition: { delivery: 'delivered_verified' }, post_state: { value: 'new' },
      details: { verification_scope: 'element_value', application_commit: 'not_verified' },
    } })
    expect(receipt).toMatchObject({ delivery: 'delivered', effect: 'verified', verification: {
      verification_scope: 'element_value', application_commit: 'not_verified', post_state: { value: 'new' },
    } })
    expect(normalizeNativeActionReceipt(meta, { ok: true, data: { disposition: { delivery: 'delivered_verified' }, details: { verification_scope: 'application_commit' } } }).effect).toBe('not_verified')
  })

  test('physical normalized or partial text keeps its existing soft result and actual mismatch evidence', () => {
    for (const value of ['×', 'part', '']) {
      const receipt = normalizeNativeActionReceipt({ ...meta, action: 'type' }, { ok: true, data: {
        disposition: { delivery: 'delivered_unverified' }, post_state: { value },
        details: { verification_scope: 'unavailable', verification_reason: 'postcondition_mismatch', application_commit: 'not_verified' },
      } })
      expect(receipt).toMatchObject({ delivery: 'delivered', effect: 'not_verified', verification: {
        verification_scope: 'unavailable', verification_reason: 'postcondition_mismatch', application_commit: 'not_verified', post_state: { value },
      } })
      expect(receipt.error).toBeUndefined()
      expect(summarizeBatchPrefix(1, [receipt])).toMatchObject({ completed: 1, remaining: 0 })
    }
  })

  test('an existing semantic write mismatch retains accepted delivery, contradiction and original error', () => {
    const receipt = normalizeNativeActionReceipt({ ...meta, action: 'type', route: 'uia' }, { ok: false, command: 'set-value', error: {
      code: 'ACTION_FAILED', message: 'Post-action state does not match the requested change', disposition: { delivery: 'delivered_unverified' },
      details: { kind: 'post_action_verification', after_action: { action: 'set-value', disposition: { delivery: 'delivered_unverified' } }, post_state: { value: 'old' } },
    } })
    expect(receipt).toMatchObject({ delivery: 'delivered', effect: 'contradicted', error: { code: 'ACTION_FAILED' }, verification: { post_state: { value: 'old' } } })
    expect(summarizeBatchPrefix(2, [receipt])).toMatchObject({ failed_index: 0, remaining: 1 })
  })

  test('read failures and uncertain physical delivery do not fabricate a contradicted application effect', () => {
    for (const details of [
      { kind: 'post_action_verification', after_action: { action: 'set-value' } },
      { post_state: { value: 'part' }, postcondition_satisfied: false },
    ]) {
      const receipt = normalizeNativeActionReceipt({ ...meta, action: 'type' }, { ok: false, error: { code: 'TIMEOUT', message: 'actual error', disposition: { delivery: 'delivery_uncertain' }, details } })
      expect(receipt).toMatchObject({ delivery: 'unknown', effect: 'not_verified', error: { code: 'TIMEOUT', message: 'actual error' } })
      if ('postcondition_satisfied' in details) expect(receipt.verification).toHaveProperty('postcondition_satisfied', false)
    }
  })

  test('missing whole-batch receipts do not invent a failed index or an unexecuted tail', () => {
    expect(summarizeMissingBatchReceipts(3, 'unknown')).toEqual({ receipts: [], delivery: 'unknown', unconfirmed_steps: 3, remaining: null })
    expect(summarizeMissingBatchReceipts(3, 'delivered')).toEqual({ receipts: [], delivery: 'unknown', unconfirmed_steps: 3, remaining: null })
    expect(summarizeMissingBatchReceipts(3, 'not_sent')).toEqual({ receipts: [], delivery: 'not_sent', remaining: 3 })
  })
  test.each([
    ['not_delivered', 'not_sent'], ['delivered_unverified', 'delivered'],
    ['delivered_verified', 'delivered'], ['delivery_uncertain', 'unknown'], ['unknown', 'unknown'],
  ] as const)('%s is projected without promoting application effect', (native, expected) => {
    const receipt = normalizeNativeActionReceipt(meta, { ok: true, data: { disposition: { delivery: native }, effect: 'verified' } })
    expect(receipt.delivery).toBe(expected)
    expect(receipt.effect).toBe('not_verified')
  })

  test('launch status and ok alone do not invent delivery evidence', () => {
    expect(normalizeNativeActionReceipt(meta, { ok: true }).delivery).toBe('unknown')
    expect(normalizeNativeActionReceipt(meta, undefined, { dispatch: 'not_started' }).delivery).toBe('not_sent')
    expect(normalizeNativeActionReceipt(meta, undefined, { dispatch: 'started' }).delivery).toBe('unknown')
  })

  test.each([[0, 'not_sent'], [1, 'unknown'], [2, 'delivered']] as const)('SendInput accepted %d/2 retains actual delivery', (accepted, expected) => {
    const receipt = normalizeNativeActionReceipt(meta, { ok: accepted === 2, error: { code: 'INPUT_FAILED', message: 'native fact', details: { input: { requested_events: 2, accepted_events: accepted } } } })
    expect(receipt.delivery).toBe(expected)
    expect(receipt.error?.message).toBe('native fact')
    expect(receipt.effect).toBe('not_verified')
  })

  test('partial sends remain unknown even if a contradictory success disposition is present', () => {
    expect(normalizeNativeActionReceipt(meta, { data: { disposition: { delivery: 'delivered_verified' }, details: { input: { requested_events: 4, accepted_events: 2 } } } }).delivery).toBe('unknown')
    expect(normalizeNativeActionReceipt(meta, { data: { details: { input: { requested_events: 1, accepted_events: 5 } } } }).delivery).toBe('unknown')
    expect(normalizeNativeActionReceipt(meta, { data: { disposition: { delivery: 'delivered_unverified' } } }, { effectEvidence: { state: 'contradicted', source: 'controls' } }).effect).toBe('contradicted')
  })

  test('host-proven no dispatch and failed native envelopes cannot turn into ambiguous success', () => {
    expect(normalizeNativeActionReceipt(meta, { ok: false, error: { code: 'SPAWN_FAILED', message: 'not started' } }, { dispatch: 'not_started' }).delivery).toBe('not_sent')
    const failed = normalizeNativeActionReceipt(meta, { ok: false, data: { disposition: { delivery: 'delivered_unverified' } } })
    expect(failed.delivery).toBe('delivered')
    expect(failed.error?.code).toBe('ACTION_FAILED')
    expect(summarizeBatchPrefix(2, [failed])).toMatchObject({ failed_index: 0, remaining: 1 })
  })

  test('a contradicted effect stops the known failed step even after delivery was accepted', () => {
    const failed = normalizeNativeActionReceipt(meta, { data: { disposition: { delivery: 'delivered_verified' } } }, { effectEvidence: { state: 'contradicted', source: 'controls' } })
    expect(summarizeBatchPrefix(3, [failed])).toMatchObject({ completed: 0, failed_index: 0, remaining: 2 })
    expect(() => summarizeBatchPrefix(2, [failed, { ...failed, index: 1 }])).toThrow()
  })

  test('native stale reason is normalized without clearing uncertainty from an already delivered prefix', () => {
    const error = { code: 'STALE_REF', message: 'window moved', details: { kind: 'observation_stale', input: { requested_events: 2, accepted_events: 0 } }, disposition: { delivery: 'delivery_uncertain' } }
    expect(normalizeNativeActionReceipt(meta, { ok: false, error })).toMatchObject({ delivery: 'unknown', error: { code: 'observation_stale' } })
    expect(normalizeNativeActionReceipt(meta, { ok: false, error: { ...error, disposition: { delivery: 'not_delivered' } } })).toMatchObject({ delivery: 'not_sent', error: { code: 'observation_stale' } })
  })

  test('batch receipt prefixes stop at a failure or unknown and retain original indices', () => {
    const delivered = normalizeNativeActionReceipt(meta, { data: { disposition: { delivery: 'delivered_unverified' } } })
    const unknown = normalizeNativeActionReceipt({ ...meta, index: 1 }, undefined)
    expect(summarizeBatchPrefix(4, [delivered, unknown])).toMatchObject({ completed: 1, failed_index: 1, remaining: 2 })
    expect(summarizeBatchPrefix(2, [delivered, { ...delivered, index: 1 }])).toMatchObject({ completed: 2, remaining: 0 })
    expect(() => summarizeBatchPrefix(3, [delivered, unknown, { ...delivered, index: 2 }])).toThrow()
    expect(() => summarizeBatchPrefix(2, [{ ...delivered, index: 1 }])).toThrow()
    const deliveredError = { ...delivered, error: { code: 'POSTCHECK', message: 'effect unconfirmed' } }
    expect(summarizeBatchPrefix(3, [deliveredError])).toMatchObject({ completed: 0, failed_index: 0, remaining: 2 })
  })
})
