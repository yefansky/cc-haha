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

test('only a current human grant permits the assigned output, with real Write and no sibling access', async () => {
  const { assignmentWriteRules } = await import('./assignmentReadRules.js')
  const { getEmptyToolPermissionContext } = await import('../../Tool.js')
  const { FileWriteTool } = await import('../FileWriteTool/FileWriteTool.js')
  const { readFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'agent-write-'))
  const before = process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = '1'
  try {
    const file = join(dir, '第一轮 01.md')
    const other = join(dir, '02.md')
    const human = (content: string) => createUserMessage({ content })
    const grant = human('授权子代理写入：' + dir + '/\n请写十篇文章')
    const task = human('请写稿\n输出文件：' + file.replaceAll('\\', '/'))
    const rules = assignmentWriteRules([grant], [task], 'bypassPermissions', false)
    expect(rules).toHaveLength(1)
    expect(assignmentWriteRules([human('授权子代理写入：' + file)], [task], 'bypassPermissions', false)).toEqual(rules)
    expect(assignmentWriteRules([human('授权子代理写入：' + other)], [task], 'bypassPermissions', false)).toEqual([])
    expect(assignmentWriteRules([grant, human('下一轮')], [task], 'bypassPermissions', false)).toEqual([])
    expect(assignmentWriteRules([grant], [task], 'plan', false)).toEqual([])
    expect(assignmentWriteRules([grant], [task], 'default', false)).toEqual([])
    expect(assignmentWriteRules([grant], [human('输出文件：' + file + '\n输出文件：' + other)], 'bypassPermissions', false)).toEqual([])
    expect(assignmentWriteRules([createUserMessage({ content: [{ type: 'text', text: '授权子代理写入：' + file }] })],
      [task], 'bypassPermissions', false)).toEqual(rules)
    expect(assignmentWriteRules([createUserMessage({ content: '授权子代理写入：' + file, isMeta: true })],
      [task], 'bypassPermissions', false)).toEqual([])
    expect(assignmentWriteRules([human('只读')], [grant, task], 'bypassPermissions', false)).toEqual([])
    for (const suffix of ['../escape.md', 'sub/file.md', '*.md', 'x.md)']) {
      expect(assignmentWriteRules([grant], [human('输出文件：' + dir + '/' + suffix)], 'bypassPermissions', false)).toEqual([])
    }
    const context = (deny: string[] = [], ask: string[] = []) => ({
      abortController: new AbortController(), readFileState: createFileStateCacheWithSizeLimit(10),
      updateFileHistoryState: () => {},
      getAppState: () => ({ toolPermissionContext: { ...getEmptyToolPermissionContext(), mode: 'dontAsk',
        alwaysAllowRules: { flagSettings: rules }, alwaysDenyRules: { flagSettings: deny }, alwaysAskRules: { flagSettings: ask } } }),
    }) as unknown as import('../../Tool.js').ToolUseContext
    const input = { file_path: file, content: 'test' }
    expect((await FileWriteTool.checkPermissions(input, context())).behavior).toBe('allow')
    expect((await FileWriteTool.checkPermissions(input, context(rules))).behavior).toBe('deny')
    expect((await FileWriteTool.checkPermissions(input, context([], rules))).behavior).toBe('ask')
    expect((await FileWriteTool.checkPermissions({ ...input, file_path: other }, context())).behavior).not.toBe('allow')
    await FileWriteTool.call(input, context(), undefined as never, { uuid: 'assignment-write' } as never)
    expect(await readFile(file, 'utf8')).toBe('test')
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
    else process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = before
    await rm(dir, { recursive: true, force: true })
  }
})
