import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { planTaskLedgerRewind, type TaskLedgerEntry } from './taskRewind.js'
import * as lockfile from './lockfile.js'

type LegacyMarker = { name: string; token: string }
type Ledger = { version: 1; pending?: { kind?: 'mutation' | 'rewind'; toolUseId: string; before: Record<string, string>; after?: Record<string, string | null>; removed?: string[]; history?: { before: string; after: string }; legacyMarkers?: LegacyMarker[] }; entries: TaskLedgerEntry[] }

function validLegacyMarker(marker: LegacyMarker): boolean {
  return /^\.rewound-legacy-[0-9a-f]{64}$/.test(marker.name) && /^[0-9a-f-]{36}$/i.test(marker.token)
}

/** The server must use the actual session's task directory, not its own session ID. */
export async function withTaskDirectoryLock<T>(dir: string, action: () => Promise<T>): Promise<T> {
  if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe task-list directory')
  const lockPath = join(dir, '.lock')
  try { await writeFile(lockPath, '', { flag: 'wx', mode: 0o600 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = await lstat(lockPath)
  if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe task-list lock')
  const release = await lockfile.lock(lockPath, { retries: { retries: 30, minTimeout: 5, maxTimeout: 100 } })
  try { return await action() } finally { await release() }
}

async function readLedger(path: string): Promise<Ledger> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe task ledger')
    const value = JSON.parse(await readFile(path, 'utf8')) as Ledger
    if (value.version !== 1 || !Array.isArray(value.entries)) throw new Error('Invalid task ledger')
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, entries: [] }
    throw error
  }
}

export async function taskLedgerPending(dir: string): Promise<boolean> {
  return Boolean((await readLedger(join(dir, '.rewind-ledger'))).pending)
}

export async function taskLedgerPendingKind(dir: string): Promise<'mutation' | 'rewind' | undefined> {
  const pending = (await readLedger(join(dir, '.rewind-ledger'))).pending
  return pending ? pending.kind ?? 'mutation' : undefined
}

async function writeLedger(path: string, ledger: Ledger): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(ledger), { flag: 'wx', mode: 0o600, flush: true })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe task-list directory')
  const files = (await readdir(dir)).filter(name => /^\d+\.json$/.test(name)).sort()
  const result: Record<string, string> = {}
  for (const name of files) {
    const path = join(dir, name)
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe task file')
    result[name.slice(0, -5)] = await readFile(path, 'utf8')
  }
  return result
}

/** Caller holds the list lock for the entire operation. */
export async function recordTaskMutation<T>(dir: string, toolUseId: string, action: () => Promise<T>): Promise<T> {
  if (!toolUseId || toolUseId.length > 1024 || /[\u0000-\u001f]/.test(toolUseId)) throw new Error('Invalid task operation identifier')
  if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe task-list directory')
  const path = join(dir, '.rewind-ledger')
  const ledger = await readLedger(path)
  if (ledger.pending) throw new Error('A task mutation was interrupted; recovery is required')
  const before = await snapshot(dir)
  ledger.pending = { kind: 'mutation', toolUseId, before }
  await writeLedger(path, ledger)
  let result: T
  try {
    result = await action()
  } catch (error) {
    const afterFailure = await snapshot(dir)
    if (JSON.stringify(before) === JSON.stringify(afterFailure)) {
      delete ledger.pending
      await writeLedger(path, ledger)
    }
    throw error
  }
  const after = await snapshot(dir)
  const ids = new Set([...Object.keys(before), ...Object.keys(after)])
  const changes = Array.from(ids, id => ({ id, before: before[id] ?? null, after: after[id] ?? null }))
    .filter(change => change.before !== change.after)
  // A successful no-op is evidence too: otherwise a later cut cannot
  // distinguish it from an older update whose previous value was never saved.
  ledger.entries.push({ toolUseId, changes })
  delete ledger.pending
  await writeLedger(path, ledger)
  return result
}

/** Caller holds the same task-list lock until commit or rollback. */
export async function prepareTaskLedgerRewind(dir: string, removed: ReadonlySet<string>, ambiguous: ReadonlySet<string> = new Set(), history?: { before: string; after: string }) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe task-list directory')
  const path = join(dir, '.rewind-ledger')
  const ledger = await readLedger(path)
  if (ledger.pending) throw new Error('A task mutation was interrupted; recovery is required')
  if (ledger.entries.some(entry => ambiguous.has(entry.toolUseId))) throw new Error('Ambiguous task operation identity')
  const recorded = new Set(ledger.entries.map(entry => entry.toolUseId))
  const before = await snapshot(dir)
  const changes = planTaskLedgerRewind(new Map(Object.entries(before)), ledger.entries, removed)
  const hasRemovedEntries = ledger.entries.some(entry => removed.has(entry.toolUseId))
  const written: string[] = []
  let journaled = false
  async function replace(id: string, content: string | null) {
    if (!/^\d+$/.test(id)) throw new Error('Invalid task identifier')
    const target = join(dir, `${id}.json`)
    if (content === null) {
      await rm(target, { force: true })
      return
    }
    const temporary = join(dir, `.rewind-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true })
      await rename(temporary, target)
    } finally { await rm(temporary, { force: true }) }
  }
  return {
    recordedToolIds: recorded,
    async apply() {
      if (changes.size === 0) return
      ledger.pending = { kind: 'rewind', toolUseId: '', before, after: Object.fromEntries(changes), removed: [...removed], history }
      await writeLedger(path, ledger)
      journaled = true
      for (const [id, content] of changes) {
        const live = await snapshot(dir)
        if ((live[id] ?? null) !== (before[id] ?? null)) throw new Error('Task list changed during rewind')
        await replace(id, content)
        written.push(id)
      }
    },
    async prepareLegacyMarkers(markers: LegacyMarker[]) {
      if (markers.length === 0) return
      if (!markers.every(validLegacyMarker)) throw new Error('Invalid legacy task marker')
      ledger.pending ??= { kind: 'rewind', toolUseId: '', before, after: Object.fromEntries(changes), removed: [...removed], history }
      ledger.pending.legacyMarkers = markers
      await writeLedger(path, ledger)
      journaled = true
    },
    async rollback(options?: { preservePending?: boolean }) {
      if (!journaled) return
      for (const id of written.reverse()) {
        const live = await snapshot(dir)
        if ((live[id] ?? null) !== changes.get(id)) throw new Error('Task list changed during rewind rollback')
        await replace(id, before[id] ?? null)
      }
      if (options?.preservePending) return
      delete ledger.pending
      await writeLedger(path, ledger)
    },
    async commit() {
      if (!hasRemovedEntries && !journaled) return
      ledger.entries = ledger.entries.filter(entry => !removed.has(entry.toolUseId))
      delete ledger.pending
      await writeLedger(path, ledger)
    },
  }
}

/** Recover a cut only when the transcript matches one of the two recorded versions. */
export async function recoverTaskLedgerRewind(dir: string, transcriptDigest: string): Promise<'published' | 'rolledback' | 'none'> {
  const path = join(dir, '.rewind-ledger')
  const ledger = await readLedger(path)
  const pending = ledger.pending
  if (!pending) return 'none'
  if (pending.kind !== 'rewind' || !pending.history || !pending.after || !pending.removed) {
    throw new Error('A task mutation was interrupted; recovery is required')
  }
  const keepAfter = transcriptDigest === pending.history.after
  if (!keepAfter && transcriptDigest !== pending.history.before) throw new Error('Transcript changed during task recovery')
  const live = await snapshot(dir)
  const legacyMarkers = pending.legacyMarkers ?? []
  if (!Array.isArray(legacyMarkers) || !legacyMarkers.every(validLegacyMarker)) throw new Error('Invalid legacy task marker')
  for (const [id, after] of Object.entries(pending.after)) {
    if (!/^\d+$/.test(id)) throw new Error('Invalid task identifier')
    const before = pending.before[id] ?? null
    const current = live[id] ?? null
    if (current !== before && current !== after) throw new Error('Task list changed during recovery')
  }
  for (const marker of legacyMarkers) {
    const target = join(dir, marker.name)
    try {
      const info = await lstat(target)
      if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe legacy task marker')
      const content = await readFile(target, 'utf8')
      if (keepAfter) {
        if (content !== marker.token) throw new Error('Legacy task marker changed during recovery')
      } else {
        if (content !== marker.token) throw new Error('Legacy task marker changed during recovery')
        await rm(target)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (keepAfter) throw new Error('Legacy task marker missing during recovery')
    }
  }
  for (const [id, after] of Object.entries(pending.after)) {
    const desired = keepAfter ? after : pending.before[id] ?? null
    const target = join(dir, `${id}.json`)
    if (desired === null) await rm(target, { force: true })
    else {
      const temporary = join(dir, `.rewind-${randomUUID()}.tmp`)
      try {
        await writeFile(temporary, desired, { flag: 'wx', mode: 0o600, flush: true })
        await rename(temporary, target)
      } finally { await rm(temporary, { force: true }) }
    }
  }
  if (keepAfter) ledger.entries = ledger.entries.filter(entry => !pending.removed!.includes(entry.toolUseId))
  delete ledger.pending
  await writeLedger(path, ledger)
  return keepAfter ? 'published' : 'rolledback'
}
