import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import {
  __resetWebSocketHandlerStateForTests,
  handleWebSocket,
  type WebSocketData,
} from '../ws/handler.js'
import { conversationService } from '../services/conversationService.js'

const recipe = {
  formatVersion: 1, id: 'handler-plan', revision: 1, title: 'plan',
  appliesTo: { app: 'JX3', page: 'main' }, requires: [],
  limits: { maxExpandedNodes: 2, maxActions: 1, totalMs: 1000 },
  subplans: {},
  root: { inputs: {}, outputs: {}, targets: {}, entry: 'finish', nodes: { finish: { kind: 'finish', outcome: 'success', verify: [{ target: 'status', field: 'exists', equals: true }] } } },
  allowed_outputs: [{ within: { role: 'window', name: 'JX3' }, target: { role: 'text', name: '状态' }, id: 'status', field: 'exists' }],
  goals: [{ within: { role: 'window', name: 'JX3' }, target: { role: 'text', name: '状态' }, field: 'exists', equals: true }],
}

function socket(sessionId = `plan-handler-${crypto.randomUUID()}`) {
  const sent: string[] = []
  return {
    data: { sessionId, connectedAt: Date.now(), channel: 'client', clientKind: 'full', sdkToken: null, serverPort: 0, serverHost: '127.0.0.1' },
    send: mock((payload: string) => { sent.push(payload) }), close: mock(() => {}), sent,
  } as unknown as ServerWebSocket<WebSocketData> & { sent: string[] }
}

function request(overrides: Record<string, unknown> = {}) {
  return { type: 'computer_use_plan_request', requestId: `request-${crypto.randomUUID()}`, recipe, inputs: { x: 10, y: 20 }, intent: 'observe', app: 'JX3', version: 'v1', allowed_targets: [], source: { digest: 'digest', summary: 'untrusted' }, expiresAt: Date.now() + 60_000, cancelId: `cancel-${crypto.randomUUID()}`, ...overrides }
}

async function flush(): Promise<void> { for (let i = 0; i < 12; i++) await Promise.resolve() }
function statuses(ws: { sent: string[] }) { return ws.sent.map(item => JSON.parse(item)).filter(item => item.type === 'computer_use_plan_status') }

afterEach(() => { mock.restore(); __resetWebSocketHandlerStateForTests() })

describe('computer use plan websocket bridge', () => {
  test('uses the clamped safe envelope and reports committed delivery', async () => {
    const ws = socket(); const sent: Record<string, unknown>[] = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendComputerUsePlanMessage').mockImplementation(async (_session, envelope, options) => { sent.push(envelope); options?.onCommitted?.(); return true })
    const message = request(); handleWebSocket.message(ws, JSON.stringify(message)); await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.expiresAt).toBeLessThanOrEqual(Date.now() + 5_000)
    expect(statuses(ws).map(item => item.state)).toEqual(['queued', 'delivered'])
  })

  test('turns false and thrown sends into terminal states', async () => {
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const falseWs = socket(); spyOn(conversationService, 'sendComputerUsePlanMessage').mockResolvedValueOnce(false)
    handleWebSocket.message(falseWs, JSON.stringify(request())); await flush()
    expect(statuses(falseWs).at(-1)).toMatchObject({ state: 'terminal', reason: 'not_sent' })
    const thrownWs = socket(); spyOn(conversationService, 'sendComputerUsePlanMessage').mockRejectedValueOnce(new Error('transport failed'))
    handleWebSocket.message(thrownWs, JSON.stringify(request())); await flush()
    expect(statuses(thrownWs).at(-1)).toMatchObject({ state: 'terminal', reason: 'unknown' })
  })

  test('does not emit delivered after stop/cancel/close wins the race', async () => {
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    let options: { onCommitted?: () => void } | undefined
    let resolveSend!: (value: boolean) => void
    spyOn(conversationService, 'sendComputerUsePlanMessage').mockImplementation((_s, _e, sentOptions) => { options = sentOptions; return new Promise<boolean>(resolve => { resolveSend = resolve }) })
    const ws = socket(); handleWebSocket.open(ws); const message = request(); handleWebSocket.message(ws, JSON.stringify(message)); await flush()
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' })); await flush()
    options?.onCommitted?.(); resolveSend(true); await flush()
    expect(statuses(ws).some(item => item.state === 'delivered')).toBe(false)
    expect(statuses(ws).some(item => item.state === 'terminal' && item.reason === 'cancelled')).toBe(true)
  })

  test('accepts only the matching cancel token and cancels on close', async () => {
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    let resolveSend!: (value: boolean) => void
    spyOn(conversationService, 'sendComputerUsePlanMessage').mockImplementation(() => new Promise<boolean>(resolve => { resolveSend = resolve }))
    const ws = socket(); const message = request(); handleWebSocket.message(ws, JSON.stringify(message)); await flush()
    handleWebSocket.message(ws, JSON.stringify({ type: 'computer_use_plan_cancel', requestId: message.requestId, cancelId: 'wrong' })); await flush()
    expect(statuses(ws).some(item => item.reason === 'cancel_token_mismatch')).toBe(true)
    handleWebSocket.message(ws, JSON.stringify({ type: 'computer_use_plan_cancel', requestId: message.requestId, cancelId: message.cancelId })); await flush()
    expect(statuses(ws).some(item => item.reason === 'cancelled')).toBe(true)
    resolveSend(true)
  })

  test('cancels a pending plan when the last websocket closes', async () => {
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    let resolveSend!: (value: boolean) => void
    let options: { onCommitted?: () => void } | undefined
    spyOn(conversationService, 'sendComputerUsePlanMessage').mockImplementation((_s, _e, sentOptions) => { options = sentOptions; return new Promise<boolean>(resolve => { resolveSend = resolve }) })
    const ws = socket(); handleWebSocket.open(ws); const message = request(); handleWebSocket.message(ws, JSON.stringify(message)); await flush()
    handleWebSocket.close(ws, 1000, 'closed'); await flush()
    expect(statuses(ws).some(item => item.reason === 'cancelled')).toBe(false)
    options?.onCommitted?.()
    resolveSend(true)
    expect(statuses(ws).some(item => item.state === 'delivered')).toBe(false)
  })

  test('binds raw CLI tool events only after the app-owned turn replay', async () => {
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    let output!: (message: unknown) => void
    spyOn(conversationService, 'onOutput').mockImplementation((_session, callback) => { output = callback })
    let sentOptions: { messageUuid?: string; onCommitted?: () => void } | undefined
    spyOn(conversationService, 'sendComputerUsePlanMessage').mockImplementation((_s, _e, options) => { sentOptions = options; options?.onCommitted?.(); return Promise.resolve(true) })
    const ws = socket(); handleWebSocket.open(ws); const message = request(); handleWebSocket.message(ws, JSON.stringify(message)); await flush()
    output({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'manual', name: 'computer_run_plan', input: { recipe, inputs: { x: 10, y: 20 }, allowed_targets: [] } }] } }); await flush()
    expect(statuses(ws).some(item => item.state === 'executing')).toBe(false)
    output({ type: 'user', uuid: sentOptions?.messageUuid, message: { content: [] } })
    output({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-bound', name: 'computer_run_plan', input: { recipe, inputs: { x: 10, y: 20 }, allowed_targets: [] } }] } })
    output({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-bound', content: JSON.stringify({ ok: true, outcome: 'success', reason: 'verified', receipts: [{ delivery: 'delivered', effect: 'verified' }] }) }] } }); await flush()
    expect(statuses(ws).some(item => item.state === 'executing')).toBe(true)
    expect(statuses(ws).some(item => item.state === 'terminal' && item.reason === 'verified')).toBe(true)
  })
})
