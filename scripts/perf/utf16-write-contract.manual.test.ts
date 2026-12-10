import { expect, test } from 'bun:test'
import { mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import iconv from 'iconv-lite'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../src/Tool.js'
import { FileReadTool } from '../../src/tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../../src/tools/FileWriteTool/FileWriteTool.js'

const utf16 = (content: string) => Buffer.from('\uFEFF' + content, 'utf16le')
function context(): ToolUseContext {
  return { readFileState: new Map(), abortController: new AbortController(), updateFileHistoryState: () => {}, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
}
async function fixture() {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/utf16-write-')
  const file = join(root, 'target.txt')
  console.log(`Fixture retained: ${root}`)
  return { root, file }
}
async function write(file: string, content: string, ctx: ToolUseContext) {
  await FileWriteTool.call({ file_path: file, content }, ctx, undefined, { uuid: 'utf16-contract' } as never)
}

for (const [label, content, expected] of [
  ['plain', '中文\r\n下一行\n末行\r\n', utf16('中文\r\n下一行\n末行\r\n')],
  ['explicit BOM', '\uFEFF中文', utf16('中文')],
  ['two leading BOM characters', '\uFEFF\uFEFF中文', utf16('\uFEFF中文')],
  ['empty', '', utf16('')],
  ['supplementary Unicode', '中文😀', utf16('中文😀')],
] as const) test(`UTF-16 existing file: ${label}`, async () => {
  const { file } = await fixture()
  await writeFile(file, utf16('原文\r\n'))
  const ctx = context()
  await FileReadTool.call({ file_path: file }, ctx)
  expect((await FileWriteTool.validateInput({ file_path: file, content }, ctx)).result).toBe(true)
  await write(file, content, ctx)
  expect(await readFile(file)).toEqual(expected)
})

for (const [label, initial, content, expected] of [
  ['UTF-8 BOM', Buffer.from('\uFEFF原文'), '中文\r\n', Buffer.from('\uFEFF中文\r\n')],
  ['UTF-8 BOM explicit', Buffer.from('\uFEFF原文'), '\uFEFF中文', Buffer.from('\uFEFF中文')],
  ['UTF-8', Buffer.from('原文'), '中文\n', Buffer.from('中文\n')],
  ['GBK', iconv.encode('原文', 'gbk'), '中文\r\n', iconv.encode('中文\r\n', 'gbk')],
] as const) test(`other existing encoding: ${label}`, async () => {
  const { file } = await fixture()
  await writeFile(file, initial)
  const ctx = context(); await FileReadTool.call({ file_path: file }, ctx)
  await write(file, content, ctx)
  expect(await readFile(file)).toEqual(expected)
})

for (const content of ['', '中文\n']) test(`new UTF-8 file: ${content ? 'content' : 'empty'}`, async () => {
  const { file } = await fixture()
  await write(file, content, context())
  expect(await readFile(file)).toEqual(Buffer.from(content))
})

test('unrepresentable GBK leaves original bytes intact', async () => {
  const { root } = await fixture()
  for (const [name, bytes, content] of [['gbk', iconv.encode('原文', 'gbk'), '😀']] as const) {
    const file = join(root, name + '.txt'); await writeFile(file, bytes)
    const ctx = context(); await FileReadTool.call({ file_path: file }, ctx)
    await expect(write(file, content, ctx)).rejects.toThrow()
    expect(await readFile(file)).toEqual(bytes)
  }
})

test('call fallback handles unchanged UTF-16 CRLF after validateInput rejects a newer timestamp', async () => {
  const { file } = await fixture()
  await writeFile(file, utf16('原文'))
  const ctx = context(); await FileReadTool.call({ file_path: file }, ctx)
  await write(file, '第一次\r\n下一行\r\n', ctx)
  const future = new Date(Date.now() + 10_000); await utimes(file, future, future)
  expect((await FileWriteTool.validateInput({ file_path: file, content: '第二次' }, ctx)).result).toBe(false)
  expect(await readFile(file)).toEqual(utf16('第一次\r\n下一行\r\n'))
  await write(file, '第二次', ctx)
  expect(await readFile(file)).toEqual(utf16('第二次'))
})

test('UTF-16 Write can be read and written again', async () => {
  const { file } = await fixture()
  await writeFile(file, utf16('原文'))
  const ctx = context(); await FileReadTool.call({ file_path: file }, ctx)
  await write(file, '第一次', ctx)
  await FileReadTool.call({ file_path: file }, ctx)
  expect((await FileWriteTool.validateInput({ file_path: file, content: '第二次' }, ctx)).result).toBe(true)
  await write(file, '第二次', ctx)
  expect(await readFile(file)).toEqual(utf16('第二次'))
})

test('external modification and denied permission do not overwrite UTF-16 files', async () => {
  const { root, file } = await fixture()
  const initial = utf16('原文'), external = utf16('外部修改')
  await writeFile(file, initial)
  const ctx = context(); await FileReadTool.call({ file_path: file }, ctx)
  await writeFile(file, external)
  const future = new Date(Date.now() + 10_000); await utimes(file, future, future)
  expect((await FileWriteTool.validateInput({ file_path: file, content: '覆盖' }, ctx)).result).toBe(false)
  await expect(write(file, '覆盖', ctx)).rejects.toThrow()
  expect(await readFile(file)).toEqual(external)
  const denied = join(root, 'denied.txt'); await writeFile(denied, initial)
  const pattern = denied.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => `//${drive.toLowerCase()}`)
  const permissions = getEmptyToolPermissionContext(); permissions.alwaysDenyRules = { session: [`Edit(${pattern})`] }
  const deniedContext = context(); deniedContext.getAppState = () => ({ toolPermissionContext: permissions }) as ReturnType<ToolUseContext['getAppState']>
  const input = { file_path: denied, content: '覆盖' }
  expect((await FileWriteTool.checkPermissions(input, deniedContext)).behavior).toBe('deny')
  expect((await FileWriteTool.validateInput(input, deniedContext)).result).toBe(false)
  expect(await readFile(denied)).toEqual(initial)
})
