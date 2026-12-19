import { expect, test } from 'bun:test'
import { handoffFromTranscript } from './handoff.js'
import { recall } from '../../tools/HistoryRecallTool/recall.js'

const row = (uuid: string, parentUuid: string | null, body: Record<string, unknown> = {}) => ({
  uuid, parentUuid, sessionId: 'session', type: 'user', message: { role: 'user', content: uuid }, ...body,
})
const encode = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n')

test('main handoff follows two boundaries, not discarded branches or generated inputs', () => {
  const rows = [row('a', null), row('branch', 'a'), row('b', 'a'),
    row('tool', 'b', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'not instruction' }] } }),
    row('c1', null, { type: 'system', subtype: 'compact_boundary', logicalParentUuid: 'tool' }),
    row('summary', 'c1', { isCompactSummary: true }), row('c', 'summary'),
    row('c2', null, { type: 'system', subtype: 'compact_boundary', logicalParentUuid: 'c' }), row('d', 'c2')]
  const raw = encode(rows)
  const handoff = handoffFromTranscript(raw, 'session', undefined, 'd')
  expect(handoff).toContain('a, b, c, d')
  for (const name of ['branch', 'tool', 'summary']) expect(handoff).not.toContain(name)
  expect(recall(raw, { uuid: 'b' }, { sessionId: 'session', anchors: ['d'], canRead: () => false })).toContain('"uuid":"b"')
  expect(recall(raw, { uuid: 'branch' }, { sessionId: 'session', anchors: ['d'], canRead: () => false })).not.toContain('"uuid":"branch"')
  expect(handoffFromTranscript(raw, 'session', undefined, 'b')).not.toContain('c, d')
})

test('child sources stay separate and incomplete or duplicate chains fail closed', () => {
  const child = [row('p', null), row('x', null, { agentId: 'child', isSidechain: true }), row('y', 'x', { agentId: 'child', isSidechain: true })]
  expect(handoffFromTranscript(encode(child), 'session', 'child', 'y')).toContain('x, y')
  expect(handoffFromTranscript(encode(child), 'session', undefined, 'y')).toContain('could not be verified')
  expect(handoffFromTranscript(encode([row('a', 'missing')]), 'session', undefined, 'a')).toContain('could not be verified')
  expect(handoffFromTranscript(encode([row('a', null), row('a', null)]), 'session', undefined, 'a')).toContain('could not be verified')
  expect(handoffFromTranscript(encode([row('a', null, { type: 'system', subtype: 'compact_boundary' })]), 'session', undefined, 'a')).toContain('could not be verified')
})
