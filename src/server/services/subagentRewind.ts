import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

type Row = {
  uuid?: string
  ccHahaRootTurn?: string
  timestamp?: string
  type?: string
  taskNotification?: { toolUseId?: string; status?: string }
  message?: { content?: Array<{ type: string; id?: string; name?: string; tool_use_id?: string; content?: unknown }> }
}
type Change = {
  path: string
  before: string | null
  after: string | null
  preserve: boolean
  backup?: string
  installed?: boolean
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'

async function readLocal(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe subagent history file')
    return await readFile(path, 'utf8')
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

function agentCalls(rows: readonly Row[]) {
  const calls = new Set<string>()
  for (const row of rows) {
    const blocks = row.message?.content
    if (!Array.isArray(blocks)) continue
    for (const b of blocks) {
      if (b?.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.id) calls.add(b.id)
    }
  }
  return calls
}

// Called under the same writer quiescence and mutation slot as the main trim.
// Never descend into workflow-owned transcript directories. Hidden, ambiguous
// legacy records are retained outside the agent-*.jsonl lookup namespace.
export async function prepareSubagentRewind(
  transcriptPath: string,
  targetUserMessageId: string,
  retainedEntries?: readonly unknown[],
  allEntries?: readonly unknown[],
) {
  const changes: Change[] = []
  const session = join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'))
  const dir = join(session, 'subagents')
  const prepare = async () => {
    for (const path of [session, dir]) {
      try {
        if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe subagent history directory')
      } catch (error) {
        if (missing(error)) return
        throw error
      }
    }
    const names = await readdir(dir)
    const ids = new Set(names.flatMap(name => {
      const m = /^agent-([A-Za-z0-9_-]+)\.(jsonl|meta\.json)$/.exec(name)
      return m ? [m[1]!] : []
    }))
    if (!ids.size) return
    const root = (allEntries ?? (await readFile(transcriptPath, 'utf8')).split(/\r?\n/).filter(l => l.trim())
      .map(l => JSON.parse(l))) as readonly Row[]
    const index = root.findIndex(row => row.uuid === targetUserMessageId)
    if (index < 0) throw new Error('Missing subagent rewind target')
    const kept = (retainedEntries ?? root.slice(0, index)) as readonly Row[]
    const keptIds = new Set(kept.map(m => m.uuid).filter(Boolean))
    const retainedCalls = agentCalls(kept)
    const discardedCalls = agentCalls(root.slice(index))
    const finished = new Set<string>()
    for (const row of kept) {
      const notice = row.taskNotification
      if (notice?.toolUseId && ['completed', 'failed', 'stopped', 'killed'].includes(notice.status ?? '')) {
        finished.add(notice.toolUseId)
      }
      const blocks = row.message?.content
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (block?.type === 'tool_result' && block.tool_use_id &&
          !JSON.stringify(block.content ?? '').includes('Async agent launched successfully.')) {
          finished.add(block.tool_use_id)
        }
      }
    }
    const cutoff = Date.parse(root[index]!.timestamp ?? '')
    for (const id of ids) {
      const path = join(dir, 'agent-' + id + '.jsonl')
      const metaPath = join(dir, 'agent-' + id + '.meta.json')
      const metaRaw = await readLocal(metaPath)
      const meta = metaRaw ? JSON.parse(metaRaw) : {}
      const raw = await readLocal(path)
      const removedCall = discardedCalls.has(meta.toolUseId) && !retainedCalls.has(meta.toolUseId)
      let prefix = ''
      let compactCount = 0
      let ambiguous = false
      if (!removedCall && raw) {
        // Fork prompts can predate their own invocation. New rows are anchored
        // at write time to the root turn, including replacements and forks.
        for (const line of raw.split(/(?<=\n)/)) {
          if (!line.trim()) { prefix += line; continue }
          let row: Row
          try { row = JSON.parse(line) } catch { ambiguous = true; break }
          if (row.ccHahaRootTurn) {
            if (!keptIds.has(row.ccHahaRootTurn)) {
              ambiguous = !root.some(m => m.uuid === row.ccHahaRootTurn)
              break
            }
          } else {
            // Unstamped older sessions need a verified parent tool link.
            // A timestamp alone cannot authorize a detached fork or summary.
            const at = Date.parse(row.timestamp ?? '')
            if (!retainedCalls.has(meta.toolUseId) || !Number.isFinite(at) || !Number.isFinite(cutoff) || at >= cutoff) {
              ambiguous = true
              break
            }
          }
          if (row.type === 'system' && 'subtype' in row && row.subtype === 'compact_boundary') compactCount++
          prefix += line
        }
      }
      // A child may have been waiting on its first token at the cut. With
      // no tail yet, absence of a terminal receipt still means interrupted.
      const wasRunning = retainedCalls.has(meta.toolUseId) && !finished.has(meta.toolUseId)
      if (!removedCall && (!raw || prefix === raw) && !wasRunning) continue
      if (raw !== null && raw !== prefix) changes.push({ path, before: digest(raw), after: prefix || null, preserve: ambiguous })
      if (prefix || metaRaw !== null) {
        changes.push({
          path: metaPath, before: metaRaw === null ? null : digest(metaRaw), preserve: ambiguous,
          after: (prefix || wasRunning) ? JSON.stringify({ ...meta, compactCount, historyMode: 'interrupted' }) : null,
        })
      }
    }
  }
  await prepare()
  const rollback = async () => {
    for (const change of [...changes].reverse()) {
      if (change.installed) {
        if (await readLocal(change.path) !== change.after) throw new Error('Subagent history changed during rollback')
        await unlink(change.path)
        change.installed = false
      }
      if (change.backup) {
        if (await readLocal(change.path) !== null) throw new Error('Subagent history recreated during rollback')
        await rename(change.backup, change.path)
        change.backup = undefined
      }
    }
  }
  return {
    async apply() {
      try {
        for (const change of changes) {
          const current = await readLocal(change.path)
          if ((current === null ? null : digest(current)) !== change.before) throw new Error('Subagent history changed during rewind')
          if (current !== null) {
            const backup = join(dir, '.rewind-' + randomUUID() + '-' + basename(change.path) + '.bak')
            await rename(change.path, backup)
            change.backup = backup
          }
          if (change.after !== null) {
            const handle = await open(change.path, 'wx', 0o600)
            try {
              await handle.writeFile(change.after)
              await handle.sync()
              change.installed = true
            } finally {
              await handle.close()
              if (!change.installed) await unlink(change.path)
            }
          }
        }
      } catch (error) {
        await rollback()
        throw error
      }
    },
    rollback,
    async commit() {
      for (const change of changes) {
        if (change.backup && !change.preserve) {
          await unlink(change.backup).catch(() => undefined)
        }
        change.backup = undefined
        change.installed = false
      }
    },
  }
}
