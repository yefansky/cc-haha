import { expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { setIsInteractive, setOriginalCwd } from '../../src/bootstrap/state.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../src/Tool.js'
import { runWithCwdOverride } from '../../src/utils/cwd.js'
import type { FileHistoryState } from '../../src/utils/fileHistory.js'
import { TrackFileChangesTool } from '../../src/tools/TrackFileChangesTool/TrackFileChangesTool.js'

test('registration reports a truncated batch as an error without claiming omitted paths', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/truncation-')
  const project = join(root, 'project')
  await mkdir(project)
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  ;(globalThis as typeof globalThis & { MACRO: { VERSION: string } }).MACRO = { VERSION: 'test' }
  setIsInteractive(true)
  setOriginalCwd(project)
  const gbkPath = join(project, 'gbk.txt')
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xb9, 0xfa])
  await writeFile(gbkPath, gbkBytes)
  const paths = [gbkPath, ...Array.from({ length: 500 }, (_, i) => join(project, `missing-${i}.txt`))]
  expect(paths.slice(0, 500).reduce((sum, path) => sum + Buffer.byteLength(JSON.stringify(path)), 0)).toBeLessThan(48_000)

  for (const count of [500, 501]) {
    const id = randomUUID() as UUID
    let state: FileHistoryState = { snapshots: [{ messageId: id, trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
    const context = {
      updateFileHistoryState: updater => { state = updater(state) },
      getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
    } as ToolUseContext
    const result = await runWithCwdOverride(project, () => TrackFileChangesTool.call({ file_paths: paths.slice(0, count) }, context))
    expect(result.data.failed).toEqual([])
    expect(result.data.registered).toEqual(paths.slice(0, 500))
    expect(result.data.truncated).toBe(count === 501)
    const expectedKeys = paths.slice(0, 500).map(path => relative(project, path)).sort()
    expect(Object.keys(state.snapshots[0]!.trackedFileBackups).sort()).toEqual(expectedKeys)
    expect([...state.trackedFiles].sort()).toEqual(expectedKeys)
    expect(result.data.registered).not.toContain(paths[500]!)
    const mapped = TrackFileChangesTool.mapToolResultToToolResultBlockParam(result.data, 'test')
    expect(mapped.is_error).toBe(count === 501)
    expect(JSON.parse(mapped.content as string)).toEqual(result.data)
    expect(await readFile(gbkPath)).toEqual(gbkBytes)
  }
  console.log(`Fixture retained: ${root}`)
})

test('glob overflow reports incomplete tracking and preserves GBK bytes', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/truncation-glob-')
  const project = join(root, 'project')
  await mkdir(project)
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  ;(globalThis as typeof globalThis & { MACRO: { VERSION: string } }).MACRO = { VERSION: 'test' }
  setIsInteractive(true)
  setOriginalCwd(project)
  const gbkPath = join(project, 'gbk.txt')
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xb9, 0xfa])
  const paths = [gbkPath, ...Array.from({ length: 500 }, (_, i) => join(project, `file-${i}.txt`))]
  expect(paths.reduce((sum, path) => sum + Buffer.byteLength(JSON.stringify(path)), 0)).toBeLessThan(48_000)
  for (const path of paths) await writeFile(path, path === gbkPath ? gbkBytes : 'fixture')

  const id = randomUUID() as UUID
  let state: FileHistoryState = { snapshots: [{ messageId: id, trackedFileBackups: {}, timestamp: new Date() }], trackedFiles: new Set(), snapshotSequence: 1 }
  const context = {
    updateFileHistoryState: updater => { state = updater(state) },
    getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
  } as ToolUseContext
  // Register the GBK file explicitly first so the glob's unspecified directory
  // order cannot leave it as the single omitted path.
  const result = await runWithCwdOverride(project, () => TrackFileChangesTool.call({ file_paths: [gbkPath], patterns: [{ base_dir: project, include: ['*.txt'] }] }, context))
  expect(result.data.failed).toEqual([])
  expect(result.data.truncated).toBe(true)
  expect(result.data.registered).toHaveLength(500)
  expect(new Set(result.data.registered).size).toBe(500)
  expect(result.data.registered).toContain(gbkPath)
  expect(result.data.registered.every(path => paths.includes(path))).toBe(true)
  const omitted = paths.filter(path => !result.data.registered.includes(path))
  expect(omitted).toHaveLength(1)
  const expectedKeys = result.data.registered.map(path => relative(project, path)).sort()
  expect(Object.keys(state.snapshots[0]!.trackedFileBackups).sort()).toEqual(expectedKeys)
  expect([...state.trackedFiles].sort()).toEqual(expectedKeys)
  const mapped = TrackFileChangesTool.mapToolResultToToolResultBlockParam(result.data, 'glob')
  expect(mapped.is_error).toBe(true)
  expect(JSON.parse(mapped.content as string)).toEqual(result.data)
  expect(await readFile(gbkPath)).toEqual(gbkBytes)
  expect(await readFile(omitted[0]!)).toEqual(omitted[0] === gbkPath ? gbkBytes : Buffer.from('fixture'))
  console.log(`Fixture retained: ${root}; omitted: ${omitted[0]}`)
}, 120_000)
