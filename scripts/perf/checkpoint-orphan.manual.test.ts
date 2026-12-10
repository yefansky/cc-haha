import { expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

test('orphaned background backup does not block next foreground recovery', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/checkpoint-orphan-')
  const file = join(root, 'gbk.txt'), original = Buffer.from([0xd6,0xd0,0xce,0xc4])
  await writeFile(file, original); process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  const fs = await import('fs/promises'), realLstat = fs.lstat
  let release!: () => void, arrived!: () => void, paused = false
  const gate = new Promise<void>(r => { release = r }), ready = new Promise<void>(r => { arrived = r })
  mock.module('fs/promises', () => ({ ...fs, lstat: async (path: any, ...args: any[]) => {
    if (!paused && String(path) === file) { paused = true; arrived(); await gate }
    return (realLstat as any)(path, ...args)
  } }))
  try {
    const { setIsInteractive, setOriginalCwd } = await import('../../src/bootstrap/state.js')
    const { getEmptyToolPermissionContext } = await import('../../src/Tool.js')
    const { captureBackgroundCheckpoint } = await import('../../src/utils/backgroundCheckpoint.js')
    const { fileHistoryMakeSnapshot, fileHistoryRewind } = await import('../../src/utils/fileHistory.js')
    const { FileReadTool } = await import('../../src/tools/FileReadTool/FileReadTool.js')
    const { FileEditTool } = await import('../../src/tools/FileEditTool/FileEditTool.js')
    setIsInteractive(true); setOriginalCwd(root)
    const id = randomUUID(), second = randomUUID()
    let state: any = { snapshots: [{ messageId: id, trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
    const context: any = { readFileState:new Map(), abortController:new AbortController(), updateFileHistoryState:(f:any)=>{state=f(state)}, getAppState:()=>({fileHistory:state,toolPermissionContext:getEmptyToolPermissionContext()}) }
    const pinned = captureBackgroundCheckpoint(context)!
    const child = { ...context, backgroundCheckpoint: pinned, updateFileHistoryState: pinned.update }
    await FileReadTool.call({ file_path:file }, child)
    const pending = FileEditTool.call({file_path:file,old_string:'中文',new_string:'中国'},child,undefined,{uuid:randomUUID()} as never)
    await ready
    await fileHistoryMakeSnapshot(context.updateFileHistoryState, second)
    release()
    await expect(pending).rejects.toThrow('originating turn')
    expect(await readFile(file)).toEqual(original)
    await FileReadTool.call({ file_path:file }, context)
    await FileEditTool.call({file_path:file,old_string:'中文',new_string:'中国'},context,undefined,{uuid:randomUUID()} as never)
    expect(Object.keys(state.snapshots.at(-1).trackedFileBackups)).toHaveLength(1)
    await fileHistoryRewind(context.updateFileHistoryState, second, [file])
    expect(await readFile(file)).toEqual(original)
  } finally { release(); mock.restore() }
}, 15000)
