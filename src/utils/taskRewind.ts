import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

type TaskVersion = { sessionId: string; toolUseId: string; instance: string; digest: string }
export class LegacyTaskIsolationConflict extends Error {}
type TaskFile = {
  id: string
  owner?: string
  blocks: string[]
  blockedBy: string[]
  _ccHahaOrigin?: TaskVersion
}

/** Exact file snapshots are private task data and must stay beside the task list. */
export type TaskLedgerEntry = {
  toolUseId: string
  changes: Array<{ id: string; before: string | null; after: string | null }>
}

/** Prepare the inverse without touching disk; an unexpected version is a conflict. */
export function planTaskLedgerRewind(
  current: ReadonlyMap<string, string>,
  entries: readonly TaskLedgerEntry[],
  removedToolUseIds: ReadonlySet<string>,
): Map<string, string | null> {
  const working = new Map<string, string | null>(current)
  const changed = new Map<string, string | null>()
  const operations = new Set<string>()
  for (const entry of [...entries].reverse()) {
    if (!removedToolUseIds.has(entry.toolUseId)) continue
    if (operations.has(entry.toolUseId)) throw new Error('Ambiguous task operation identity')
    operations.add(entry.toolUseId)
    const ids = new Set<string>()
    for (const change of entry.changes) {
      if (!/^\d+$/.test(change.id) || ids.has(change.id)) throw new Error('Invalid task ledger entry')
      ids.add(change.id)
      if ((working.get(change.id) ?? null) !== change.after) throw new Error('Task list changed outside the recorded operation')
    }
    for (const change of entry.changes) {
      working.set(change.id, change.before)
      changed.set(change.id, change.before)
    }
  }
  return changed
}

function digest(task: TaskFile): string {
  const { _ccHahaOrigin, ...payload } = task
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function independent(task: TaskFile): boolean {
  return !task.owner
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

export function verifiedTaskOriginToolUseId(task: TaskFile, list: string): string | undefined {
  return version(task, list)?.toolUseId
}

export function carryTaskOwnership(prior: TaskFile, next: TaskFile, list: string): TaskFile {
  const stamp = version(prior, list)
  return stamp ? ownedTaskFile(next, list, stamp.toolUseId, stamp.instance) : next
}

function marker(dir: string, stamp: TaskVersion) {
  const key = createHash('sha256').update(JSON.stringify(stamp)).digest('hex')
  return join(dir, '.rewound-' + key)
}

function legacyMarker(dir: string, list: string, id: string, raw: string) {
  const digest = createHash('sha256').update(raw).digest('hex')
  return join(dir, '.rewound-legacy-' + createHash('sha256').update(JSON.stringify([list, id, digest])).digest('hex'))
}

export async function taskVersionHidden(dir: string, list: string, task: TaskFile, legacy?: { raw: string; sessionOwned: boolean }) {
  if (legacy?.sessionOwned && typeof task.id === 'string') {
    try {
      if ((await lstat(legacyMarker(dir, list, task.id, legacy.raw))).isFile()) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const stamp = version(task, list)
  if (!stamp) return false
  try {
    return (await lstat(marker(dir, stamp))).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Isolate only exact legacy versions touched by removed calls; never rewrite them. */
export async function prepareLegacyTaskIsolation(
  configDir: string, sessionId: string, updates: readonly { toolUseId: string; taskId: string }[],
  recorded: ReadonlySet<string>, removed: ReadonlySet<string>,
) {
  const dir = join(configDir, 'tasks', sessionId)
  const markers: Array<{ name: string; token: string }> = []
  const created: Array<{ name: string; token: string }> = []
  const targets = [...new Set(updates.filter(update => !recorded.has(update.toolUseId)).map(update => update.taskId))]
  if (!targets.length) return { markers, apply: async () => {}, rollback: async () => {} }
  if (targets.some(id => !/^\d+$/.test(id))) throw new LegacyTaskIsolationConflict('无法安全撤回：旧任务更新缺少可核实的任务编号。')
  const files = (await readdir(dir)).filter(name => /^\d+\.json$/.test(name))
  const tasks = new Map<string, { task: TaskFile; raw: string }>()
  for (const name of files) {
    const file = join(dir, name)
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1) continue
    const raw = await readFile(file, 'utf8')
    try {
      const task = JSON.parse(raw) as TaskFile
      if (task.id === name.slice(0, -5)) tasks.set(task.id, { task, raw })
    } catch { /* An unparseable file is never claimed as an independent task. */ }
  }
  for (const id of targets) {
      const item = tasks.get(id)
      if (item?.task.owner || (item?.task._ccHahaOrigin && !version(item.task, sessionId))) continue
      if (item && version(item.task, sessionId) && removed.has(version(item.task, sessionId)!.toolUseId)) continue
      const referenced = [...tasks.values()].some(({ task }) => task.id !== id &&
        (task.blocks?.includes(id) || task.blockedBy?.includes(id)))
      if (referenced || (item && ((item.task.blocks?.length ?? 0) > 0 || (item.task.blockedBy?.length ?? 0) > 0))) {
        throw new LegacyTaskIsolationConflict('无法安全撤回：旧任务仍有未恢复的依赖关系。')
      }
      if (!item) continue
      const dest = legacyMarker(dir, sessionId, id, item.raw)
      try {
        const info = await lstat(dest)
        if (!info.isFile() || info.nlink !== 1) throw new LegacyTaskIsolationConflict('无法安全撤回：旧任务隔离标记不可用。')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        markers.push({ name: basename(dest), token: randomUUID() })
      }
  }
  return {
    markers,
    async apply() {
      for (const item of markers) {
        await writeFile(join(dir, item.name), item.token, { flag: 'wx', mode: 0o600, flush: true })
        created.push(item)
      }
    },
    async rollback() {
      for (const item of created) {
        const file = join(dir, item.name)
        try {
          const info = await lstat(file)
          if (!info.isFile() || info.nlink !== 1 || await readFile(file, 'utf8') !== item.token) {
            throw new Error('旧任务隔离标记已变化，需核对后恢复。')
          }
          await unlink(file)
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      }
    },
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
      if (task.blocks.length > 0 || task.blockedBy.length > 0) {
        throw new Error('Cannot rewind a task while its dependencies are not restored')
      }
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
