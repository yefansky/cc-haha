import { expect, mock, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

test('LSP receives the replacement text without an inserted BOM', async () => {
  const calls: unknown[][] = []
  mock.module('../../src/services/lsp/manager.js', () => ({
    waitForInitialization: async () => {},
    initializeLspServerManager: () => {}, reinitializeLspServerManager: () => {},
    shutdownLspServerManager: async () => {}, _resetLspManagerForTesting: () => {},
    getInitializationStatus: () => ({ status: 'success' }), isLspConnected: () => true,
    getLspServerManager: () => ({
      changeFile: async (...args: unknown[]) => { calls.push(args) },
      saveFile: async () => {},
    }),
  }))
  const { getEmptyToolPermissionContext } = await import('../../src/Tool.js')
  const { FileReadTool } = await import('../../src/tools/FileReadTool/FileReadTool.js')
  const { FileWriteTool } = await import('../../src/tools/FileWriteTool/FileWriteTool.js')
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/utf16-lsp-')
  console.log(`Fixture retained: ${root}`)
  const file = join(root, 'target.txt'), replacement = '中文\r\n'
  await writeFile(file, Buffer.from('\uFEFF原文', 'utf16le'))
  const ctx = { readFileState: new Map(), abortController: new AbortController(), updateFileHistoryState: () => {}, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }) } as never
  await FileReadTool.call({ file_path: file }, ctx)
  await FileWriteTool.call({ file_path: file, content: replacement }, ctx, undefined, { uuid: 'utf16-lsp' } as never)
  expect(calls).toEqual([[file, replacement]])
  expect(await readFile(file)).toEqual(Buffer.from('\uFEFF' + replacement, 'utf16le'))
})
