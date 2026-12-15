import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { createUserMessage } from '../../utils/messages.js'
import { buildChildMessage, buildWorktreeNotice } from './forkSubagent.js'
import { assignmentReadRules } from './assignmentReadRules.js'

test('delegation uses only the current assignment and files read by a bypass parent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'assignment-read-'))
  try {
    const file = join(dir, '说明书.md')
    const other = join(dir, 'other.md')
    const unread = join(dir, 'unread.md')
    for (const path of [file, other, unread]) await writeFile(path, 'fixture')
    const cache = createFileStateCacheWithSizeLimit(10)
    const state = { content: 'fixture', timestamp: 1, offset: undefined, limit: undefined }
    cache.set(file, state)
    cache.set(other, state)
    const delegate = (messages: ReturnType<typeof createUserMessage>[], mode = 'bypassPermissions', forkNotice = false) =>
      assignmentReadRules(cache, messages, mode, forkNotice)
    const prompt = createUserMessage({ content: '只读 ' + file.replaceAll('\\', '/') + '。' })
    const expected = delegate([prompt])
    expect(expected).toHaveLength(1)
    expect(expected[0]).toContain('说明书.md')
    expect(delegate([prompt], 'default')).toEqual([])
    expect(delegate([prompt], 'plan')).toEqual([])
    expect(delegate([createUserMessage({ content: other }), prompt])).toEqual(expected)
    expect(delegate([createUserMessage({ content: unread })])).toEqual([])
    const fork = createUserMessage({ content: [
      { type: 'tool_result', tool_use_id: 'previous', content: other },
      { type: 'text', text: buildChildMessage(file) },
    ] })
    expect(delegate([fork, createUserMessage({ content: buildWorktreeNotice(dir, dir) })], 'bypassPermissions', true)).toEqual(expected)
    expect(delegate([createUserMessage({ content: file, isMeta: true })])).toEqual([])
    cache.set(file, { ...state, isPartialView: true })
    expect(delegate([prompt])).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
