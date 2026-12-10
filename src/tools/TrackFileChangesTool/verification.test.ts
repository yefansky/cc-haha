import { afterEach, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { getIsInteractive, getOriginalCwd, getSessionId, setIsInteractive, setOriginalCwd, switchSession } from '../../bootstrap/state.js'
import { fileHistoryMakeSnapshot, fileHistoryTrackEdit, resolveBackupPath, type FileHistoryState } from '../../utils/fileHistory.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { beginShellChangeScan, finishShellChangeScan } from './shellScan.js'
import { verifyReportedPaths } from './verification.js'

const originalConfig = process.env.CLAUDE_CONFIG_DIR
const originalDisabled = process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
const originalInteractive = getIsInteractive()
const originalCwd = getOriginalCwd()
const originalSession = getSessionId()
let root: string
let state: FileHistoryState
let context: ToolUseContext

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'verify-report-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  setIsInteractive(true)
  setOriginalCwd(root)
  state = { snapshots: [], trackedFiles: new Set(), snapshotSequence: 0 }
  context = {
    updateFileHistoryState: updater => { state = updater(state) },
    getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
  } as ToolUseContext
  await fileHistoryMakeSnapshot(context.updateFileHistoryState, randomUUID())
})

afterEach(async () => {
  switchSession(originalSession)
  setOriginalCwd(originalCwd)
  setIsInteractive(originalInteractive)
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  if (originalDisabled === undefined) delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  else process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = originalDisabled
  await Bun.sleep(50)
  await rm(root, { recursive: true, force: true })
})

async function register(paths: string[]) {
  for (const path of paths) await fileHistoryTrackEdit(context.updateFileHistoryState, path, state.snapshots.at(-1)!.messageId)
}

test('history verification proves edits/additions/deletions, ignoring unchanged, touch and absent-to-absent', async () => {
  const names = ['edit', 'delete', 'touch', 'unchanged', 'new', 'absent'].map(name => join(root, name))
  for (const path of names.slice(0, 4)) await writeFile(path, 'before')
  await register(names)
  const before = await stat(names[0]!)
  await writeFile(names[0]!, 'AFTERS')
  await utimes(names[0]!, before.atime, before.mtime)
  await rm(names[1]!)
  await utimes(names[2]!, new Date(), new Date(Date.now() + 2000))
  await writeFile(names[4]!, 'new')
  const result = await verifyReportedPaths(names, context)
  expect(result.reported).toEqual([names[0]!, names[1]!, names[4]!])
  expect(result.unverified).toEqual([])
  expect(result.failed).toEqual([])
})

test('unbacked claims are unverified, including existing files and nonexistent deletion claims', async () => {
  const file = join(root, 'old.txt'), missing = join(root, 'missing.txt')
  await writeFile(file, 'existing')
  const result = await verifyReportedPaths([file, missing], context)
  expect(result.reported).toEqual([])
  expect(result.unverified.map(item => item.path)).toEqual([file, missing])
})

test('missing backups and unreadable non-file targets fail rather than becoming absence evidence', async () => {
  const file = join(root, 'file.txt'), nonFile = join(root, 'non-file')
  await writeFile(file, 'old')
  await register([file, nonFile])
  const backup = Object.values(state.snapshots.at(-1)!.trackedFileBackups).find(entry => entry.backupFileName !== null)!
  await rm(resolveBackupPath(backup.backupFileName!))
  await mkdir(nonFile)
  const result = await verifyReportedPaths([file, nonFile], context)
  expect(result.reported).toEqual([])
  expect(result.failed).toHaveLength(2)
})

test('empty scope supports delayed background report after context recreation', async () => {
  const out = join(root, 'out'), file = join(out, 'new.html')
  await mkdir(out)
  await runWithCwdOverride(root, () => beginShellChangeScan({ patterns: [{ base_dir: out, include: ['**/*.html'] }] }, [], context))
  await writeFile(file, 'new')
  const recreated = { ...context, updateFileHistoryState: (updater: Parameters<ToolUseContext['updateFileHistoryState']>[0]) => { state = updater(state) } } as ToolUseContext
  expect((await verifyReportedPaths([file], recreated)).reported).toEqual([file])
})

test('scope evidence does not leak to another session or later turn', async () => {
  const out = join(root, 'out'), file = join(out, 'new.txt')
  await mkdir(out)
  const scan = await runWithCwdOverride(root, () => beginShellChangeScan({ patterns: [{ base_dir: out, include: ['*.txt'] }] }, [], context))
  await writeFile(file, 'new')
  const session = getSessionId()
  switchSession(randomUUID() as ReturnType<typeof getSessionId>)
  expect((await verifyReportedPaths([file], context)).unverified).toHaveLength(1)
  switchSession(session)
  expect((await verifyReportedPaths([file], context)).reported).toEqual([file])
  await fileHistoryMakeSnapshot(context.updateFileHistoryState, randomUUID())
  await finishShellChangeScan(scan, true, context)
  expect((await verifyReportedPaths([file], context)).unverified).toHaveLength(1)
})

test('scope matching never invents additions for pre-existing files excluded by case or directory', async () => {
  const out = join(root, 'out'), upper = join(out, 'A.HTML'), excluded = join(out, 'cache', 'old.html')
  await mkdir(join(out, 'cache'), { recursive: true })
  await writeFile(upper, 'old')
  await writeFile(excluded, 'old')
  await runWithCwdOverride(root, () => beginShellChangeScan({ patterns: [{ base_dir: out, include: ['**/*.html'], exclude: ['cache/**'] }] }, [], context))
  const paths = [upper, excluded]
  if (process.platform === 'win32') paths.push(join(out, 'a.html'))
  const result = await verifyReportedPaths(paths, context)
  expect(result.reported).toEqual([])
  expect(result.unverified).toHaveLength(2)
})

test('scope begin rejects failed enumeration; partial scans cannot prove absence', async () => {
  const missing = join(root, 'no-directory')
  await expect(runWithCwdOverride(root, () => beginShellChangeScan({ patterns: [{ base_dir: missing, include: ['*.txt'] }] }, [], context))).rejects.toThrow('complete scope baseline')
  await mkdir(missing)
  const file = join(missing, 'after.txt')
  await writeFile(file, 'after')
  expect((await verifyReportedPaths([file], context)).unverified).toHaveLength(1)
})

test('foreground scan emits v1 evidence for actual changes only', async () => {
  const file = join(root, 'change.txt'), kept = join(root, 'kept.txt'), fresh = join(root, 'new.txt')
  await writeFile(file, 'before')
  await writeFile(kept, 'before')
  const scan = await runWithCwdOverride(root, () => beginShellChangeScan({ patterns: [{ base_dir: root, include: ['*.txt'] }] }, [file, kept], context))
  await writeFile(file, 'after')
  await writeFile(fresh, 'new')
  const report = await runWithCwdOverride(root, () => finishShellChangeScan(scan, false, context))
  const result = JSON.parse(report.slice('file_changes_report: '.length))
  expect(result.evidence_version).toBe(1)
  expect(result.reported.sort()).toEqual([file, fresh].sort())
  expect(result.unverified).toEqual([])
  expect(result.failed).toEqual([])
})

test('a foreground command can verify its own baseline without a session snapshot', async () => {
  state.snapshots = []
  const changed = join(root, 'changed.txt'), unchanged = join(root, 'same.txt'), outsider = join(root, 'outside.txt')
  await writeFile(changed, 'before'); await writeFile(unchanged, 'same'); await writeFile(outsider, 'old')
  const scan = await runWithCwdOverride(root, () => beginShellChangeScan({ file_paths: [changed, unchanged] }, [changed, unchanged], context, true))
  await writeFile(changed, 'after'); await writeFile(outsider, 'new')
  const result = await verifyReportedPaths([changed, unchanged, outsider], context, scan)
  expect(result.reported).toEqual([changed])
  expect(result.unverified.map(item => item.path)).toEqual([outsider])
  expect(result.failed).toEqual([])
  expect((await verifyReportedPaths([changed], context)).unverified).toHaveLength(1)
})

test.skipIf(process.platform !== 'win32')('foreground manifest cannot infer a new file through case-alias of an excluded existing file', async () => {
  state.snapshots = []
  const out = join(root, 'case-scope'), actual = join(out, 'A.HTML'), alias = join(out, 'a.html')
  await mkdir(out); await writeFile(actual, 'before')
  const scan = await beginShellChangeScan({ patterns: [{ base_dir: out, include: ['*.html'] }] }, [], context, true)
  await writeFile(actual, 'after')
  const result = await verifyReportedPaths([alias], context, scan)
  expect(result.reported).toEqual([])
  expect(result.unverified.map(item => item.path)).toEqual([alias])
})

test('foreground manifest compares the immediate command baseline before an older turn backup', async () => {
  const file = join(root, 'edited-twice.txt')
  await writeFile(file, 'original')
  await register([file])
  await writeFile(file, 'intermediate')
  const scan = await beginShellChangeScan({ file_paths: [file] }, [file], context, true)
  await writeFile(file, 'original')
  expect((await verifyReportedPaths([file], context, scan)).reported).toEqual([file])
  expect((await verifyReportedPaths([file], context)).reported).toEqual([])
})

test('foreground manifest verifies a declared creation without a session snapshot', async () => {
  state.snapshots = []
  const file = join(root, 'new.txt')
  const scan = await beginShellChangeScan({ file_paths: [file] }, [file], context, true)
  await writeFile(file, 'created')
  expect((await verifyReportedPaths([file], context, scan)).reported).toEqual([file])
  expect((await verifyReportedPaths([file], context)).unverified).toHaveLength(1)
})

test('a foreground manifest cannot borrow older baselines for paths outside its command scope', async () => {
  const current = join(root, 'current.txt'), earlier = join(root, 'earlier.txt')
  await writeFile(current, 'before'); await writeFile(earlier, 'old')
  await register([earlier])
  await writeFile(earlier, 'changed by earlier action')
  const scan = await beginShellChangeScan({ file_paths: [current] }, [current], context, true)
  await writeFile(current, 'after')
  const result = await verifyReportedPaths([current, earlier], context, scan)
  expect(result.reported).toEqual([current])
  expect(result.unverified.map(item => item.path)).toEqual([earlier])
  expect((await verifyReportedPaths([earlier], context)).reported).toEqual([earlier])
})

test('a foreground manifest cannot borrow another scan from the same turn', async () => {
  const current = join(root, 'current-scan.txt'), earlier = join(root, 'earlier-scan.txt')
  await writeFile(current, 'before'); await writeFile(earlier, 'old')
  await beginShellChangeScan({ file_paths: [earlier] }, [earlier], context, true)
  await writeFile(earlier, 'changed earlier')
  const scan = await beginShellChangeScan({ file_paths: [current] }, [current], context, true)
  await writeFile(current, 'after')
  const result = await verifyReportedPaths([current, earlier], context, scan)
  expect(result.reported).toEqual([current])
  expect(result.unverified.map(item => item.path)).toEqual([earlier])
  expect((await verifyReportedPaths([earlier], context)).reported).toEqual([earlier])
})
