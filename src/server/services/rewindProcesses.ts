import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ApiError } from '../middleware/errorHandler.js'

const exec = promisify(execFile)
type Owner = { pid: number; parent: number; birth: number }
type Snapshot = () => Promise<Owner[]>

// Only collect numeric identities. No command lines. A sampled PID is never
// used as authority to kill a process; cancellation belongs to the task owner.
export async function snapshotProcesses(): Promise<Owner[]> {
  const opts = { windowsHide: true, timeout: 5000, maxBuffer: 4_000_000 }
  if (process.platform === 'win32') {
    const code = '$ErrorActionPreference="Stop"; Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { "{0} {1} {2}" -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }'
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], opts)
    return stdout.trim().split(/\r?\n/).map(line => {
      const [pid, parent, birth] = line.trim().split(/\s+/).map(Number)
      if (pid == null || parent == null || birth == null || ![pid, parent, birth].every(Number.isFinite)) throw Error('Invalid process identity')
      return { pid, parent, birth }
    })
  }
  const { stdout } = await exec('ps', ['-A', '-o', 'pid=,ppid=,lstart=,stat='], { ...opts, env: { ...process.env, LC_ALL: 'C' } })
  return stdout.trim().split('\n').flatMap(line => {
    const [id, ppid, ...parts] = line.trim().split(/\s+/)
    const state = parts.pop()
    const birth = Date.parse(parts.join(' '))
    if (!Number.isFinite(birth)) throw Error('Invalid process birth')
    return state?.startsWith('Z') ? [] : [{ pid: Number(id), parent: Number(ppid), birth }]
  })
}

export function descendants(root: number, rows: Owner[]): Owner[] {
  const parent = rows.find(row => row.pid === root)
  if (!parent) throw ApiError.conflict('无法核对会话进程身份，请刷新后重试。')
  const owned = new Map([[root, parent.birth]])
  const result: Owner[] = []
  for (let changed = true; changed;) {
    changed = false
    for (const row of rows) {
      const birth = owned.get(row.parent)
      if (birth === undefined || row.birth < birth || owned.has(row.pid)) continue
      owned.set(row.pid, row.birth)
      result.push(row)
      changed = true
    }
  }
  return result
}

export class RewindProcessGuard {
  private readonly pending = new Map<string, Owner[]>()
  constructor(private readonly snapshot: Snapshot = snapshotProcesses) {}

  async capture(sessionId: string, pid?: number) {
    await this.confirm(sessionId)
    if (!pid) return
    const rows = descendants(pid, await this.snapshot())
    if (rows.length) this.pending.set(sessionId, rows)
  }

  async confirm(sessionId: string) {
    const previous = this.pending.get(sessionId)
    if (!previous) return
    const current = new Map((await this.snapshot()).map(row => [row.pid, row.birth]))
    if (previous.some(row => current.get(row.pid) === row.birth)) {
      throw ApiError.conflict('会话仍有子进程未退出，请先停止相关任务后再撤回。')
    }
    this.pending.delete(sessionId)
  }
  forget(sessionId: string) { this.pending.delete(sessionId) }
}
