import { expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Test-only barrier before a real backup opens its source file.
test('a delayed second registration cannot overwrite the original backup', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/checkpoint-collision-')
  const file = join(root, 'gbk.txt'), original = Buffer.from([0xd6,0xd0,0xce,0xc4]), changed = Buffer.from([0xd6,0xd0,0xb9,0xfa])
  await writeFile(file, original)
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  const fs = await import('fs/promises')
  const realLstat = fs.lstat
  let release!: () => void, arrived!: () => void, paused = false
  const gate = new Promise<void>(r => { release = r }), ready = new Promise<void>(r => { arrived = r })
  mock.module('fs/promises', () => ({ ...fs, lstat: async (path: any, ...rest: any[]) => {
    if (!paused && String(path) === file) { paused = true; arrived(); await gate }
    return (realLstat as any)(path, ...rest)
  } }))
  try {
    const { setIsInteractive, setOriginalCwd } = await import('../../src/bootstrap/state.js')
    const { fileHistoryTrackEdit, fileHistoryRewind } = await import('../../src/utils/fileHistory.js')
    setIsInteractive(true); setOriginalCwd(root)
    const id = randomUUID()
    let state: any = { snapshots: [{ messageId: id, trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
    const update = (f: (state: any) => any) => { state = f(state) }
    const delayed = fileHistoryTrackEdit(update, file, id)
    await ready
    let failure: unknown
    await fileHistoryTrackEdit(update, file, id, error => { failure = error })
    expect(failure).toBeUndefined()
    expect(Object.keys(state.snapshots[0].trackedFileBackups)).toHaveLength(1)
    await writeFile(file, changed)
    release(); await delayed
    await fileHistoryRewind(update, id, [file])
    expect(await readFile(file)).toEqual(original)
  } finally { release(); mock.restore() }
}, 15000)
