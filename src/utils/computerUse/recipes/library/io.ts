import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parsePlanJson } from '../parse.js'
import { indexSchema, type LibraryIndex } from './schema.js'

const maxBytes = 262144
export const emptyIndex = (): LibraryIndex => ({ formatVersion: 1, generation: 0, sources: [], copies: [], repairVariants: [], restrictedDigests: [], repairs: [], practiceLessons: [], practiceFailures: [], practiceEnabled: false })

export function safeRelative(input: string): string[] {
  if (!input || path.isAbsolute(input) || input.includes('\\') || input.includes('\0') || input.includes(':')) throw new Error('Unsafe relative path')
  const parts = input.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe relative path')
  return parts
}

/** Reject reparse/symlink components; bind the read to a checked regular file handle. */
export async function readSourceFile(root: string, relative: string): Promise<Buffer> {
  const parts = safeRelative(relative)
  const rootInfo = await lstat(root, { bigint: true })
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Source root is not a directory')
  const base = await realpath(root)
  let current = base
  for (const part of parts) {
    current = path.join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink()) throw new Error('Linked source paths are not supported')
  }
  const finalPath = await realpath(current)
  const rel = path.relative(base, finalPath)
  if (!rel || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Source escapes its directory')
  const before = await lstat(current, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Source is not a regular file')
  const file = await open(current, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
  try {
    const opened = await file.stat({ bigint: true })
    if (!opened.isFile() || opened.ino <= 0n || before.dev !== opened.dev || before.ino !== opened.ino) throw new Error('Source identity unavailable or changed while opening')
    const buffer = Buffer.alloc(maxBytes + 1); let used = 0
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, null)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used > maxBytes) throw new Error('Source exceeds byte limit')
    const after = await file.stat({ bigint: true })
    const currentInfo = await lstat(current, { bigint: true })
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || currentInfo.isSymbolicLink() || currentInfo.dev !== opened.dev || currentInfo.ino !== opened.ino) throw new Error('Source changed while reading')
    const rootAfter = await lstat(root, { bigint: true })
    if (rootAfter.isSymbolicLink() || rootAfter.dev !== rootInfo.dev || rootAfter.ino !== rootInfo.ino || await realpath(root) !== base || await realpath(current) !== finalPath) throw new Error('Source path changed while reading')
    return buffer.subarray(0, used)
  } finally { await file.close() }
}

export async function readIndex(root: string): Promise<LibraryIndex> {
  try {
    const bytes = await readSourceFile(root, 'index.json')
    const index = indexSchema.parse(parsePlanJson(bytes))
    if (index.sources.some(source => source.id === 'repair')) throw new Error('Reserved source conflicts with existing link')
    return index
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyIndex()
    throw error
  }
}

/** Cross-process lock is fail-closed. Stale locks are not removed automatically. */
export async function updateIndex<T>(root: string, expectedGeneration: number, update: (current: LibraryIndex) => Promise<{ next: LibraryIndex; value: T }>, signal?: AbortSignal, beforeCommit?: () => Promise<boolean>): Promise<T> {
  const check = () => { if (signal?.aborted) throw new Error('Library write cancelled') }
  check()
  await mkdir(root, { recursive: true, mode: 0o700 })
  check()
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Library root is not a private directory')
  const lockPath = path.join(root, '.library.lock')
  const owner = randomUUID()
  const lock = await open(lockPath, 'wx', 0o600)
  const lockInfo = await lock.stat({ bigint: true })
  let temp: string | undefined
  try {
    await lock.writeFile(owner)
    check()
    const current = await readIndex(root)
    check()
    if (current.generation !== expectedGeneration) throw new Error('Library generation changed')
    const { next, value } = await update(current)
    check()
    if (next === current) return value
    const checked = indexSchema.parse({ ...next, generation: current.generation + 1 })
    const encoded = Buffer.from(JSON.stringify(checked, null, 2) + '\n', 'utf8')
    if (encoded.length > maxBytes) throw new Error('Library index exceeds byte limit')
    temp = path.join(root, `.index-${randomUUID()}.tmp`)
    const out = await open(temp, 'wx', 0o600)
    try { await out.writeFile(encoded); await out.sync() } finally { await out.close() }
    check()
    if (beforeCommit && await beforeCommit() !== true) throw new Error('Library write authority changed')
    check()
    await rename(temp, path.join(root, 'index.json'))
    temp = undefined
    return value
  } finally {
    if (temp) await rm(temp, { force: true }).catch(() => {})
    await lock.close()
    try {
      const current = await lstat(lockPath, { bigint: true })
      if (!current.isSymbolicLink() && current.dev === lockInfo.dev && current.ino === lockInfo.ino) await rm(lockPath)
    } catch { /* An independently changed or missing lock is never removed. */ }
  }
}

/** Publish one explicitly requested file without overwriting an existing destination. */
export async function writeExclusive(destination: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('Library write cancelled')
  const parent = await realpath(path.dirname(path.resolve(destination)))
  const finalPath = path.join(parent, path.basename(destination))
  const temporary = path.join(parent, `.export-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
    if (signal?.aborted) throw new Error('Library write cancelled')
    await link(temporary, finalPath)
  } finally { await rm(temporary, { force: true }).catch(() => {}) }
}
