import { describe, expect, it } from 'vitest'
import { buildAuditTimeline, type AuditSnapshot } from './auditTimeline'
import type { NormalizedMessage } from './types'
const text = (v: string): NormalizedMessage => ({ role: 'user', content: [{ type: 'text', text: v }] })
const snap = (id: string, n: number, messages: NormalizedMessage[] | null, extra: Partial<AuditSnapshot> = {}): AuditSnapshot => ({ call: { id, source: 'anthropic', startedAt: `2026-01-01T00:00:0${n}.000Z`, completedAt: `2026-01-01T00:00:0${n}.500Z` }, messages, complete: true, ...extra })
describe('audit timeline', () => {
  it('retains identical positions and request retries', () => {
    const a = text('同')
    const s = buildAuditTimeline([snap('a', 1, [a]), snap('b', 2, [a, a]), snap('c', 3, [a, a])]).segments[0]!
    expect(s.events.map(e => e.observations.length)).toEqual([3, 2])
    expect(s.snapshots).toHaveLength(3)
    expect(s.inferred).toBe(true)
    expect(s.events[0]!.bytes).toBe(new TextEncoder().encode(JSON.stringify(a.content)).length)
  })
  it('pairs distinct IDs and marks missing or duplicate IDs', () => {
    const messages: NormalizedMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'Read', input: { path: 'a.md' } }, { type: 'tool_use', id: '2', name: 'Read', input: { path: 'a.md' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: '1', content: 'x' }, { type: 'tool_result', toolUseId: '2', content: 'x' }, { type: 'tool_result', toolUseId: '3', content: 'x' }] },
    ]
    const events = buildAuditTimeline([snap('a', 1, messages)]).segments[0]!.events
    expect(events[0]!.toolLinks.map(x => [x.status, x.toolUseId, x.path])).toEqual([['paired', '1', 'a.md'], ['paired', '2', 'a.md']])
    expect(events[1]!.toolLinks.map(x => x.status)).toEqual(['paired', 'paired', 'missing'])
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'Read', input: {} }] })
    expect(buildAuditTimeline([snap('a', 1, messages)]).segments[0]!.events[0]!.toolLinks[0]!.status).toBe('conflict')
  })
  it('splits changed, unavailable, concurrent and different chains', () => {
    const a = text('a'), b = text('b')
    expect(buildAuditTimeline([snap('a', 1, [a, b]), snap('b', 2, [b, a])]).segments[1]!.reason).toBe('changed')
    expect(buildAuditTimeline([snap('a', 1, [a]), snap('b', 2, null, { complete: false }), snap('c', 3, [a, b])]).segments.map(x => x.reason)).toEqual(['first', 'unknown', 'unknown'])
    expect(buildAuditTimeline([snap('a', 1, [a]), snap('b', 1, [a, b])]).segments[1]!.reason).toBe('ambiguous')
    const overlapping = snap('a', 1, [a]); overlapping.call.completedAt = '2026-01-01T00:00:03.000Z'
    expect(buildAuditTimeline([overlapping, snap('b', 2, [a, b])]).segments[1]!.reason).toBe('ambiguous')
    expect(buildAuditTimeline([snap('a', 1, [a], { chainId: 'x' }), snap('b', 2, [a], { chainId: 'y' })]).segments[1]!.reason).toBe('different-chain')
  })
})
