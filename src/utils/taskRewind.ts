import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type TaskVersion = { sessionId: string; toolUseId: string; instance: string; digest: string }
type TaskFile = {
  id: string
  owner?: string
  blocks: string[]
  blockedBy: string[]
  _ccHahaOrigin?: TaskVersion
}

function digest(task: TaskFile): string {
  const { _ccHahaOrigin, ...payload } = task
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function independent(task: TaskFile): boolean {
  return !task.owner && task.blocks?.length === 0 && task.blockedBy?.length === 0
}

// Only the CLI stamps a standalone TaskCreate. Never infer ownership from the
// list name, displayed text or task number. A transfer invalidates the stamp.
export function ownedTaskFile(task: TaskFile, sessionId: string, toolUseId: string, instance: string = randomUUID()) {
  if (!independent(task)) return task
  return { ...task, _ccHahaOrigin: { sessionId, toolUseId, instance, digest: digest(task) } }
}

function version(task: TaskFile, list: string): TaskVersion | undefined {
  const stamp = task?._ccHahaOrigin
  if (stamp?.sessionId !== list || typeof stamp.toolUseId !== 'string' ||
      typeof stamp.instance !== 'string' || !independent(task) || digest(task) !== stamp.digest) return
  return stamp
}

export function carryTaskOwnership(prior: TaskFile, next: TaskFile, list: string): TaskFile {
  const stamp = version(prior, list)
  return stamp ? ownedTaskFile(next, list, stamp.toolUseId, stamp.instance) : next
}

function marker(dir: string, stamp: TaskVersion) {
  const key = createHash('sha256').update(JSON.stringify(stamp)).digest('hex')
  return join(dir, '.rewound-' + key)
}

export async function taskVersionHidden(dir: string, list: string, task: TaskFile) {
  const stamp = version(task, list)
  if (!stamp) return false
  try {
    return (await lstat(marker(dir, stamp))).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Version-scoped tombstones are shared by GET and runtime task reads. Leave
// original files, other writers, and ID allocation entirely untouched.
export async function maskRewoundTasks(configDir: string, sessionId: string, removedTools: string[]) {
  const created: string[] = []
  const undo = async () => {
    for (const file of created) await unlink(file)
  }
  if (!removedTools.length || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return undo
  const root = join(configDir, 'tasks')
  const dir = join(root, sessionId)
  for (const path of [root, dir]) {
    try {
      if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe task-list directory.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undo
      throw error
    }
  }
  const removed = new Set(removedTools)
  try {
    for (const file of await readdir(dir)) {
      if (!/^\d+\.json$/.test(file)) continue
      const path = join(dir, file)
      const info = await lstat(path)
      if (!info.isFile() || info.nlink !== 1) continue
      const raw = await readFile(path, 'utf8')
      let task: TaskFile
      try { task = JSON.parse(raw) } catch { continue }
      const stamp = version(task, sessionId)
      if (!stamp || !removed.has(stamp.toolUseId) || file !== task.id + '.json') continue
      const dest = marker(dir, stamp)
      try {
        await writeFile(dest, '', { flag: 'wx', mode: 0o600 })
        created.push(dest)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    return undo
  } catch (error) {
    await undo()
    throw error
  }
}
