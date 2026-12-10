import { expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getIsInteractive, getOriginalCwd, setIsInteractive, setOriginalCwd } from '../../src/bootstrap/state.js'
import { fileHistoryRewind, fileHistoryTrackEdit, type FileHistoryState } from '../../src/utils/fileHistory.js'

test('diagnose snapshot advancing during a file-history backup', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/history-turn-race-')
  const project = join(root, 'project'), file = join(project, 'fixture-gbk.txt')
  const originalCwd = getOriginalCwd(), interactive = getIsInteractive()
  const config = process.env.CLAUDE_CONFIG_DIR, disabled = process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  const first = randomUUID() as UUID, second = randomUUID() as UUID
  let state: FileHistoryState = { snapshots: [{ messageId: first, trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
  let updates = 0
  try {
    await mkdir(project, { recursive: true })
    await writeFile(file, Buffer.from([0xd6, 0xd0]))
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
    setOriginalCwd(project); setIsInteractive(true)
    // Another actor changes the not-yet-tracked file after the first turn began.
    await writeFile(file, Buffer.from([0xb9, 0xfa]))
    await fileHistoryTrackEdit(updater => {
      if (++updates === 2) {
        state = { ...state, snapshots: [...state.snapshots, { messageId: second, trackedFileBackups: {}, timestamp: new Date() }], snapshotSequence: 2 }
      }
      state = updater(state)
    }, file, first)
    const firstSnapshot = state.snapshots.find(item => item.messageId === first)!
    const secondSnapshot = state.snapshots.find(item => item.messageId === second)!
    expect(Object.keys(firstSnapshot.trackedFileBackups)).toHaveLength(0)
    expect(Object.keys(secondSnapshot.trackedFileBackups)).toHaveLength(1)
    await writeFile(file, Buffer.from([0xc4, 0xe3]))
    await fileHistoryRewind(updater => { state = updater(state) }, first)
    expect(await readFile(file)).toEqual(Buffer.from([0xb9, 0xfa]))
    await fileHistoryRewind(updater => { state = updater(state) }, second)
    expect(await readFile(file)).toEqual(Buffer.from([0xb9, 0xfa]))
    console.log(`Diagnostic baseline: backup attached to later snapshot; both rewinds use first tracked bytes, not first-turn bytes. Retained: ${root}`)
  } finally {
    setOriginalCwd(originalCwd); setIsInteractive(interactive)
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = config
    if (disabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING; else process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = disabled
  }
}, 30000)
