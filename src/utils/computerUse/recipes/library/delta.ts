import { deltaSchema, type Delta, type Selection } from './schema.js'
import { createHash } from 'node:crypto'

type Change = Delta['changes'][number]
const dangerous = new Set(['__proto__', 'prototype', 'constructor'])
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (!isObject(v)) return v
  return Object.fromEntries(Object.keys(v).sort().map(key => [key, canonical(v[key])]))
}
const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const structuralDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')

/** Structural changes only. Arrays are compared as indivisible values. */
export function makeDelta(base: Selection, target: Selection, before: unknown, after: unknown): Delta {
  if (base.id !== target.id || target.revision <= base.revision || !isObject(before) || !isObject(after) || before.id !== base.id || before.revision !== base.revision || after.id !== target.id || after.revision !== target.revision) throw new Error('Delta needs a newer revision of the same document')
  const changes: Change[] = []
  const walk = (a: Record<string, unknown>, b: Record<string, unknown>, path: string[]) => {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (path.length === 0 && key === 'revision') continue
      if (dangerous.has(key)) throw new Error('Unsafe delta path')
      const next = [...path, key]; const hasA = Object.hasOwn(a, key), hasB = Object.hasOwn(b, key)
      if (!hasA) changes.push({ op: 'add', path: next, after: b[key] })
      else if (!hasB) changes.push({ op: 'remove', path: next, before: a[key] })
      else if (isObject(a[key]) && isObject(b[key])) walk(a[key], b[key], next)
      else if (!equal(a[key], b[key])) changes.push({ op: 'replace', path: next, before: a[key], after: b[key] })
      if (changes.length > 1024) throw new Error('Delta exceeds change limit')
    }
  }
  walk(before, after, [])
  return deltaSchema.parse({ formatVersion: 1, kind: 'delta', base, target: { id: target.id, revision: target.revision, digest: target.digest, structuralDigest: structuralDigest(after) }, changes })
}

type ValueAt = { exists: boolean; value?: unknown }
function at(root: Record<string, unknown>, segments: string[]): ValueAt {
  let current: unknown = root
  for (const key of segments) {
    if (!isObject(current) || !Object.hasOwn(current, key)) return { exists: false }
    current = current[key]
  }
  return { exists: true, value: current }
}
const matches = (a: ValueAt, b: ValueAt) => a.exists === b.exists && (!a.exists || equal(a.value, b.value))

/** Three-way preview. Never modifies the provided base or current document. */
export function previewDelta(deltaInput: unknown, base: Selection, baseDocument: unknown, currentDocument: unknown): { merged?: Record<string, unknown>; conflicts: string[] } {
  const delta = deltaSchema.parse(deltaInput)
  // An independently imported base has a different source name but identical content identity.
  if (delta.base.id !== base.id || delta.base.revision !== base.revision || delta.base.digest !== base.digest) throw new Error('Delta base mismatch')
  if (delta.target.id !== base.id || delta.target.revision <= base.revision || !isObject(baseDocument) || !isObject(currentDocument) || baseDocument.id !== base.id || baseDocument.revision !== base.revision || currentDocument.id !== base.id) throw new Error('Delta document mismatch')
  const seen: string[][] = []; const merged = structuredClone(currentDocument); const reconstructed = structuredClone(baseDocument); const conflicts: string[] = []
  for (const change of delta.changes) {
    if (change.path.some(part => dangerous.has(part)) || change.path[0] === 'revision' || change.path[0] === 'id') throw new Error('Unsafe delta path')
    if (seen.some(previous => previous.every((part, i) => change.path[i] === part) || change.path.every((part, i) => previous[i] === part))) throw new Error('Overlapping delta paths')
    seen.push(change.path)
    const expected: ValueAt = change.op === 'add' ? { exists: false } : { exists: true, value: change.before }
    const desired: ValueAt = change.op === 'remove' ? { exists: false } : { exists: true, value: change.after }
    if (!matches(at(baseDocument, change.path), expected)) throw new Error('Delta does not match its base')
    let reconstructedParent: Record<string, unknown> = reconstructed
    for (const part of change.path.slice(0, -1)) {
      const next = reconstructedParent[part]
      if (!isObject(next)) throw new Error('Delta parent missing')
      reconstructedParent = next
    }
    const reconstructedLast = change.path.at(-1)!
    if (change.op === 'remove') delete reconstructedParent[reconstructedLast]
    else reconstructedParent[reconstructedLast] = structuredClone(change.after)
    const actual = at(currentDocument, change.path)
    if (matches(actual, desired)) continue
    if (!matches(actual, expected)) { conflicts.push('/' + change.path.map(p => p.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')); continue }
    let parent: Record<string, unknown> = merged
    for (const part of change.path.slice(0, -1)) {
      const next = parent[part]
      if (!isObject(next)) throw new Error('Delta parent missing')
      parent = next
    }
    const last = change.path.at(-1)!
    if (change.op === 'remove') delete parent[last]
    else parent[last] = structuredClone(change.after)
  }
  reconstructed.revision = delta.target.revision
  if (structuralDigest(reconstructed) !== delta.target.structuralDigest) throw new Error('Delta target structure mismatch')
  return conflicts.length ? { conflicts } : { merged, conflicts: [] }
}
