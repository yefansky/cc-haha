import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getIsInteractive, setIsInteractive } from '../../src/bootstrap/state.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../src/Tool.js'
import { captureBackgroundCheckpoint } from '../../src/utils/backgroundCheckpoint.js'
import { fileHistoryMakeSnapshot, type FileHistoryState } from '../../src/utils/fileHistory.js'
import { FileReadTool } from '../../src/tools/FileReadTool/FileReadTool.js'
import { FileEditTool } from '../../src/tools/FileEditTool/FileEditTool.js'

test('an advanced parent turn cannot receive a background edit or snapshot', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/background-pinned-turn-')
  const file = join(root, 'gbk.txt'), original = Buffer.from([0xd6,0xd0,0xce,0xc4])
  await writeFile(file, original)
  const previous = getIsInteractive(), previousConfig = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = join(root, 'config'); setIsInteractive(true)
  let state: FileHistoryState = { snapshots: [{ messageId: randomUUID(), trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
  const context = { readFileState: new Map(), abortController: new AbortController(), updateFileHistoryState: updater => { state = updater(state) }, getAppState: () => ({ fileHistory: state, toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
  try {
    const checkpoint = captureBackgroundCheckpoint(context)
    expect(checkpoint).toBeDefined()
    const child = { ...context, backgroundCheckpoint: checkpoint, updateFileHistoryState: checkpoint!.update }
    await FileReadTool.call({ file_path: file }, child)
    await fileHistoryMakeSnapshot(context.updateFileHistoryState, randomUUID())
    expect(state.snapshotSequence).toBe(2)
    await expect(FileEditTool.call({ file_path: file, old_string: '中文', new_string: '中国' }, child, undefined, { uuid: randomUUID() } as never)).rejects.toThrow('originating turn')
    expect(await readFile(file)).toEqual(original)
    expect(state.snapshots.map(snapshot => Object.keys(snapshot.trackedFileBackups))).toEqual([[], []])
  } finally { setIsInteractive(previous); if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig }
}, 15000)


test('parent advancing during asynchronous backup blocks the old background edit', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/background-pinned-race-')
  const file = join(root, 'gbk.txt'), original = Buffer.from([0xd6,0xd0,0xce,0xc4])
  await writeFile(file, original)
  const previous = getIsInteractive(), previousConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config'); setIsInteractive(true)
  let state: FileHistoryState = { snapshots: [{ messageId: randomUUID(), trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
  let scheduled = false, advance!: Promise<void>
  const context = { readFileState: new Map(), abortController: new AbortController(), updateFileHistoryState: updater => { state = updater(state); if (!scheduled) { scheduled = true; advance = Promise.resolve().then(() => fileHistoryMakeSnapshot(updater => { state = updater(state) }, randomUUID())) } }, getAppState: () => ({ fileHistory: state, toolPermissionContext: getEmptyToolPermissionContext() }) } as unknown as ToolUseContext
  try {
    const checkpoint = captureBackgroundCheckpoint(context)!
    const child = { ...context, backgroundCheckpoint: checkpoint, updateFileHistoryState: checkpoint.update }
    await FileReadTool.call({ file_path: file }, child)
    await expect(FileEditTool.call({ file_path: file, old_string: '中文', new_string: '中国' }, child, undefined, { uuid: randomUUID() } as never)).rejects.toThrow('originating turn')
    await advance
    expect(state.snapshotSequence).toBe(2)
    expect(await readFile(file)).toEqual(original)
    expect(state.snapshots.map(snapshot => Object.keys(snapshot.trackedFileBackups))).toEqual([[], []])
  } finally { setIsInteractive(previous); if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig }
}, 15000)
