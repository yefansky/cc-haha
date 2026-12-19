
import { describe, expect, it } from 'vitest'
import { ApiError } from '../api/client'
import type { UIMessage } from '../types/chat'
import { boundReadingRows, mobileReadingKeys, mobileReadingRows, mobileReadingStatus, resolveReadingAnchor } from './mobileReading'

describe('mobile reading cache', () => {
  it('keeps conversation text and artifact labels without projecting tool input or attachment data', () => {
    const messages: UIMessage[] = [
      { id: 'user', type: 'user_text', timestamp: 1, content: 'Question', modelContent: 'internal',
        attachments: [{ type: 'image', name: 'image.png', data: 'private-bytes' }] },
      { id: 'tool', type: 'tool_use', timestamp: 2, toolName: 'Read', toolUseId: 'tool-id', input: { token: 'internal' } },
      { id: 'assistant', type: 'assistant_text', timestamp: 3, content: 'Output' },
    ]
    expect(mobileReadingRows(messages, new Map([['assistant', ['/work/report.md']]]), 'Partial output', 'stream'))
      .toEqual([
        { key: 'user', role: 'user', text: 'Question', files: ['image.png'] },
        { key: 'assistant', role: 'assistant', text: 'Output', files: ['/work/report.md'] },
        { key: 'stream', role: 'assistant', text: 'Partial output', files: [] },
      ])
  })

  it('preserves expandable thinking and tool output without tool inputs', () => {
    const messages: UIMessage[] = [
      { id: 'thought', type: 'thinking', content: 'Reasoning', timestamp: 1 },
      { id: 'call', type: 'tool_use', toolName: 'Read', toolUseId: 't', input: { secret: 'not stored' }, timestamp: 2 },
      { id: 'result', type: 'tool_result', toolUseId: 't', content: 'File content', isError: false, timestamp: 3 },
    ]
    const rows = mobileReadingRows(messages, new Map(), '', 'stream')
    expect(rows.map(row => row.disclosure)).toEqual(['思考过程', 'Read · 输出'])
    expect(rows.map(row => row.text)).toEqual(['Reasoning', 'File content'])
    expect(JSON.stringify(rows)).not.toContain('not stored')
  })

  it('retains a contiguous window around the reading position in very large conversations', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      key: String(index), role: 'assistant' as const, text: 'a'.repeat(300), files: [],
    }))
    const result = boundReadingRows(rows, { key: '6', fraction: 0, progress: .3, bottom: false }, 1500)
    expect(result.clipped).toBe(true)
    expect(result.rows.map((row) => row.key)).toEqual(['5', '6', '7', '8'])
  })

  it('matches persisted transcript blocks when the live renderer creates fresh IDs', () => {
    const makeMessages = (prefix: string): UIMessage[] => [
      { id: prefix + '1', transcriptMessageId: 'same', type: 'assistant_text', content: 'First', timestamp: 1 },
      { id: prefix + '2', transcriptMessageId: 'same', type: 'assistant_text', content: 'Second', timestamp: 1 },
    ]
    const cached = mobileReadingRows(makeMessages('old'), new Map(), '', 'stream')
    const live = mobileReadingKeys(makeMessages('new'))
    expect(cached.map(row => row.key)).toEqual([...live.values()])
    expect(resolveReadingAnchor({ key: cached[1]!.key, fraction: .6, progress: .5, bottom: false },
      [...live.values()]).index).toBe(1)
  })

  it('keeps the old reading message even when it was at the bottom and a new message arrived', () => {
    expect(resolveReadingAnchor({ key: 'old', fraction: .4, progress: 1, bottom: true, offset: 52 },
      ['first', 'old', 'new'])).toEqual({ index: 1, fraction: .4, offset: 52 })
  })

  it('selects the closest surviving message after rollback and never asks for removed content', () => {
    const reading = { key: 'rolled-back', fraction: .7, progress: .9, bottom: false,
      neighbors: ['also-removed', 'last-survivor', 'first'] }
    expect(resolveReadingAnchor(reading, ['first', 'last-survivor', 'new'])).toEqual({
      index: 1, fraction: 0, offset: 0,
    })
    expect(resolveReadingAnchor(reading, ['replacement'])).toEqual({ index: -1, fraction: 0, offset: 0 })
  })

  it('distinguishes a deleted session from an offline device or a missing gateway route', () => {
    expect(mobileReadingStatus(new ApiError(404, { error: 'NOT_FOUND' }))).toBe('deleted')
    expect(mobileReadingStatus(new ApiError(404, { error: 'DEVICE_NOT_FOUND' }))).toBe('unavailable')
    expect(mobileReadingStatus(new ApiError(503, { error: 'DEVICE_OFFLINE' }))).toBe('offline')
    expect(mobileReadingStatus(new ApiError(401, { error: 'UNAUTHENTICATED' }))).toBe('login')
    expect(mobileReadingStatus(new Error('Network error'))).toBe('unavailable')
  })
})
