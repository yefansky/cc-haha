import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { ApiError } from '../middleware/errorHandler.js'

export type HistoryCutFields = {
  compactCount?: number
  removedToolUseIds?: string[]
  removedTaskIds?: string[]
}
export type CutRequest = {
  planDigest?: unknown
  operationId?: unknown
  expectedRevision?: unknown
  replacementMessageUuid?: unknown
  targetUserMessageId?: unknown
}
type CutState = {
  version: 1
  revision: number
  operations: string[]
  pending?: boolean
}
const statePath = (file: string) => file + '.rewind-state'

async function readState(file: string): Promise<CutState> {
  let raw: string
  try {
    raw = await readFile(statePath(file), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, revision: 0, operations: [] }
    throw error
  }
  const state = JSON.parse(raw)
  if (state?.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Array.isArray(state.operations) || !state.operations.every((v: unknown) => typeof v === 'string')) {
    throw ApiError.conflict('Invalid rewind state. Reload the session before retrying.')
  }
  return state
}

export async function readHistoryRevision(file: string): Promise<number> {
  return (await readState(file)).revision
}

async function store(file: string, state: CutState) {
  const path = statePath(file)
  const tmp = path + '.' + randomUUID() + '.tmp'
  const fd = await open(tmp, 'wx', 0o600)
  try {
    try {
      await fd.writeFile(JSON.stringify(state))
      await fd.sync()
    } finally { await fd.close() }
    await rename(tmp, path)
  } finally { await rm(tmp, { force: true }).catch(() => {}) }
}

// Called inside sessionMutationCoordinator. Reserve the revision before the
// cut so an interrupted request can never silently replay an edit/send pair.
// Only identifiers are hashed here. The journal never contains prompt text.
export async function runHistoryCut<T extends object>(
  file: string, request: CutRequest, execute: () => Promise<T>,
): Promise<T & { revision: number }> {
  const { operationId, expectedRevision, replacementMessageUuid } = request
  for (const id of [operationId, replacementMessageUuid]) {
    if (id !== undefined && (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))) {
      throw ApiError.badRequest('Invalid history operation identifier')
    }
  }
  const previous = await readState(file)
  const key = createHash('sha256').update(String(operationId ?? randomUUID())).digest('hex')
  const replacementKey = typeof replacementMessageUuid === 'string'
    ? createHash('sha256').update('replacement:' + replacementMessageUuid).digest('hex') : undefined
  if (previous.operations.includes(key) || (replacementKey && previous.operations.includes(replacementKey))) throw ApiError.conflict('This history operation was already processed. Reload before sending again.')
  if (expectedRevision !== undefined && expectedRevision !== previous.revision) throw ApiError.conflict('Session history changed. Reload before rewinding.')
  if (previous.pending && expectedRevision === undefined) throw ApiError.conflict('A prior rewind was interrupted. Preview the current history before retrying.')
  const next: CutState = { ...previous, revision: previous.revision + 1,
    operations: [...previous.operations.slice(replacementKey ? -126 : -127), key, ...(replacementKey ? [replacementKey] : [])], pending: true }
  await store(file, next)
  let result: T
  try {
    result = await execute()
  } catch (error) {
    await store(file, previous)
    throw error
  }
  // If finalization fails the reserved revision still fences off old clients.
  next.pending = false
  await store(file, next).catch(() => console.warn('[rewind] journal finalization pending'))
  return { ...result, revision: next.revision }
}
