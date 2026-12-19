import { createHash } from 'node:crypto'
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import { parsePlanJson } from '../parse.js'
import { validateExperience, validateRecipe } from '../validate.js'
import type { Recipe, StandaloneExperience } from '../schema.js'
import { importPreviewSchema, manifestSchema, repairMemorySchema, selectionSchema, type ImportPreview, type LibraryEntry, type LibraryIndex, type RepairMemory, type Selection } from './schema.js'
import { readIndex, readSourceFile, safeRelative, updateIndex, writeExclusive } from './io.js'
import { makeDelta, previewDelta } from './delta.js'

export type LibrarySummary = Omit<LibraryEntry, 'path'> & { source: string; availability: 'hint' | 'imported' }
export type ResolvedDocument = { kind: 'plan'; recipe: Recipe; selection: Selection } | { kind: 'experience'; experience: StandaloneExperience; selection: Selection }
export type RepairScope = { app: string; intent: string; layout: string; version: string; baseDigest: string }
type Raw = { selection: Selection; entry: LibraryEntry; bytes: Buffer; document: ResolvedDocument }
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
type ExportOptions = { omitSource?: boolean; omitExperience?: boolean }
function prepareExport(raw: Raw, options: ExportOptions) {
  const document = structuredClone(parsePlanJson(raw.bytes)) as Record<string, unknown>
  if (options.omitSource) delete document.source
  if (options.omitExperience && raw.entry.kind === 'plan') delete document.experience
  const valid = raw.entry.kind === 'plan' ? validateRecipe(document).ok : validateExperience(document).ok
  if (!valid) throw new Error('Filtered export is invalid')
  const bytes = options.omitSource || options.omitExperience ? Buffer.from(JSON.stringify(document, null, 2) + '\n', 'utf8') : raw.bytes
  if (bytes.length > 262144) throw new Error('Export exceeds byte limit')
  const suspiciousPaths: string[] = []
  const walk = (value: unknown, segments: string[]) => {
    if (suspiciousPaths.length >= 100) return
    const last = segments.at(-1) ?? ''
    if (/password|secret|token|credential|clipboard|screenshot/i.test(last) || (typeof value === 'string' && (/\b[A-Z]:\\|\\\\|\/Users\/|\/home\//i.test(value) || /\b(?:password|secret|token)\s*[:=]/i.test(value)))) {
      suspiciousPaths.push('/' + segments.map(part => part.replaceAll('~', '~0').replaceAll('/', '~1')).join('/'))
    }
    if (Array.isArray(value)) value.forEach((item, i) => walk(item, [...segments, String(i)]))
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, [...segments, key])
  }
  walk(document, [])
  return { bytes, suspiciousPaths }
}
const same = (a: Selection, b: Selection) => a.source === b.source && a.id === b.id && a.revision === b.revision && a.digest === b.digest
const keyOf = (source: string, entry: LibraryEntry): Selection => ({ source, id: entry.id, revision: entry.revision, digest: entry.digest })
const restrictedDigest = (index: LibraryIndex, value: string) => index.restrictedDigests.includes(value) || index.repairVariants.some(item => item.object === value) || index.repairs.some(item => item.variant?.digest === value)
const validRelation = (relation: RepairMemory['relation']) => relation.length > 0 && relation[0]?.parentContractId === 'root' && new Set(relation.map(item => item.contractId)).size === relation.length && relation.every((item, i) => i === 0 || item.parentContractId === relation[i - 1]?.contractId)
const summary = (source: string, entry: LibraryEntry, availability: LibrarySummary['availability']): LibrarySummary => {
  return { kind: entry.kind, id: entry.id, revision: entry.revision, digest: entry.digest, app: entry.app,
    intent: entry.intent, title: entry.title, ...(entry.layout ? { layout: entry.layout } : {}), source, availability }
}

async function manifest(root: string, expectedSource?: string) {
  const value = manifestSchema.parse(parsePlanJson(await readSourceFile(root, 'manifest.json')))
  if (value.source === 'local' || value.source === 'repair' || (expectedSource && value.source !== expectedSource)) throw new Error('Source identity mismatch')
  const ids = new Set<string>()
  for (const entry of value.entries) {
    safeRelative(entry.path)
    const key = `${entry.id}\0${entry.revision}\0${entry.digest}`
    if (ids.has(key)) throw new Error('Duplicate source entry')
    ids.add(key)
  }
  return value
}

function checkedDocument(entry: LibraryEntry, bytes: Buffer, selection: Selection): ResolvedDocument {
  if (digest(bytes) !== entry.digest) throw new Error('Content digest changed')
  const value = parsePlanJson(bytes)
  if (entry.kind === 'plan') {
    const result = validateRecipe(value)
    if (!result.ok) throw new Error('Invalid plan content')
    if (result.recipe.id !== entry.id || result.recipe.revision !== entry.revision || result.recipe.appliesTo.app !== entry.app) throw new Error('Plan identity mismatch')
    if (entry.layout !== undefined && result.recipe.appliesTo.layout !== entry.layout) throw new Error('Plan layout mismatch')
    return { kind: 'plan', recipe: result.recipe, selection }
  }
  const result = validateExperience(value)
  if (!result.ok) throw new Error('Invalid experience content')
  if (result.experience.id !== entry.id || result.experience.revision !== entry.revision || result.experience.appliesTo.app !== entry.app) throw new Error('Experience identity mismatch')
  if (entry.layout !== undefined && result.experience.when.toolbarLayout !== entry.layout) throw new Error('Experience layout mismatch')
  return { kind: 'experience', experience: result.experience, selection }
}

/** root is chosen by trusted host/user, never by an untrusted model tool. */
export function createPlanLibrary(options: { root: string }) {
  const root = path.resolve(options.root)
  async function listSummaries(filter: { app?: string; intent?: string; layout?: string } = {}, page: { offset?: number; limit?: number } = {}) {
    const offset = page.offset ?? 0, limit = page.limit ?? 100
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid pagination')
    const index = await readIndex(root)
    const entries: LibrarySummary[] = index.copies.filter(entry => !restrictedDigest(index, entry.object)).map(entry => summary('local', entry, 'imported'))
    const unavailable: string[] = []
    for (const source of index.sources) {
      try { entries.push(...(await manifest(source.directory, source.id)).entries.filter(entry => !restrictedDigest(index, entry.digest)).map(entry => summary(source.id, entry, 'hint'))) }
      catch { unavailable.push(source.id) }
    }
    const matches = entries.filter(entry => (!filter.app || entry.app === filter.app) && (!filter.intent || entry.intent === filter.intent) && (!filter.layout || entry.layout === filter.layout))
      .sort((a, b) => JSON.stringify([a.source, a.id, a.revision, a.digest]).localeCompare(JSON.stringify([b.source, b.id, b.revision, b.digest]), 'en'))
    unavailable.sort()
    const current = await readIndex(root)
    if (current.generation !== index.generation) throw new Error('Library generation changed during listing')
    const fingerprint = digest(Buffer.from(JSON.stringify({ filter: { app: filter.app ?? null, intent: filter.intent ?? null, layout: filter.layout ?? null }, entries: matches, unavailable })))
    const result = matches.slice(offset, offset + limit), next = offset + result.length
    return { generation: index.generation, entries: result, truncated: next < matches.length, nextOffset: next < matches.length ? next : null, fingerprint, unavailable }
  }
  async function readSelected(selectionInput: Selection, signal?: AbortSignal, options?: { expectedGeneration: number; requireSelected?: boolean }): Promise<Omit<Raw, 'document'>> {
    if (signal?.aborted) throw new Error('Selection check cancelled')
    const selection = selectionSchema.parse(selectionInput)
    if (selection.source === 'repair') throw new Error('Restricted repair variant is not a normal selection')
    if (options && (!Number.isSafeInteger(options.expectedGeneration) || options.expectedGeneration < 0 || (options.requireSelected !== undefined && typeof options.requireSelected !== 'boolean'))) throw new Error('Invalid selection check options')
    const checkIndex = (index: LibraryIndex) => {
      if (signal?.aborted) throw new Error('Selection check cancelled')
      if (options && (index.generation !== options.expectedGeneration || (options.requireSelected && (!index.selected || !same(index.selected, selection))))) throw new Error('Selection generation or selected plan changed')
      if (restrictedDigest(index, selection.digest)) throw new Error('Repair variant digest is restricted')
    }
    const index = await readIndex(root)
    checkIndex(index)
    let entries: LibraryEntry[]; let base: string
    if (selection.source === 'local') {
      const matches = index.copies.filter(entry => same(keyOf('local', entry), selection))
      if (matches.length !== 1) throw new Error('Local selection not found or ambiguous')
      const item = matches[0]!
      entries = [{ ...item, path: `${item.object}.json` }]
      base = path.join(root, 'objects')
    } else {
      const sources = index.sources.filter(source => source.id === selection.source)
      if (sources.length !== 1) throw new Error('Source not linked or ambiguous')
      base = sources[0]!.directory
      entries = (await manifest(base, selection.source)).entries.filter(entry => same(keyOf(selection.source, entry), selection))
      if (entries.length !== 1) throw new Error('Source selection changed or ambiguous')
    }
    const entry = entries[0]!
    if (signal?.aborted) throw new Error('Selection check cancelled')
    const bytes = await readSourceFile(base, entry.path)
    if (signal?.aborted) throw new Error('Selection check cancelled')
    if (digest(bytes) !== entry.digest) throw new Error('Content digest changed')
    const current = await readIndex(root)
    checkIndex(current)
    if (current.generation !== index.generation) throw new Error('Selection generation changed or digest restricted')
    if (options) {
      if (selection.source === 'local') {
        const matches = current.copies.filter(item => same(keyOf('local', item), selection))
        if (matches.length !== 1 || matches[0]!.object !== selection.digest) throw new Error('Local selection changed or ambiguous')
      } else {
        const sources = current.sources.filter(item => item.id === selection.source)
        if (sources.length !== 1 || sources[0]!.directory !== base) throw new Error('Source changed or ambiguous')
      }
    }
    return { selection, entry, bytes }
  }
  async function getRaw(selectionInput: Selection): Promise<Raw> {
    const raw = await readSelected(selectionInput)
    return { ...raw, document: checkedDocument(raw.entry, raw.bytes, raw.selection) }
  }
  async function saveCopy(entry: LibraryEntry, bytes: Buffer, expectedGeneration: number, signal?: AbortSignal) {
    return updateIndex(root, expectedGeneration, async index => {
      if (restrictedDigest(index, entry.digest)) throw new Error('Restricted repair object cannot be imported as a normal copy')
      const conflict = index.copies.find(item => item.id === entry.id && item.revision === entry.revision)
      if (conflict) {
        if (conflict.digest !== entry.digest) throw new Error('Same ID and revision have different content')
        return { next: index, value: keyOf('local', conflict) }
      }
      const objects = path.join(root, 'objects')
      await mkdir(objects, { recursive: true, mode: 0o700 })
      const info = await lstat(objects)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Object directory is unsafe')
      const name = `${entry.digest}.json`; const filePath = path.join(objects, name)
      try {
        await writeExclusive(filePath, bytes, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (digest(await readSourceFile(objects, name)) !== entry.digest) throw new Error('Stored object differs from digest')
      }
      const copy = { ...entry, source: 'local' as const, object: entry.digest }
      return { next: { ...index, copies: [...index.copies, copy] }, value: keyOf('local', copy) }
    }, signal)
  }
  async function restricted(index: LibraryIndex, id: string, scope: RepairScope | undefined, active: boolean, signal?: AbortSignal) {
    if (signal?.aborted) throw new Error('Repair check cancelled')
    const matches = index.repairs.filter(item => item.id === id)
    if (matches.length !== 1) throw new Error('Repair not found or ambiguous')
    const record = matches[0]!
    if ((active && (record.status !== 'verified' || !validRelation(record.relation))) || (scope && (record.app !== scope.app || record.intent !== scope.intent || record.layout !== scope.layout || record.version !== scope.version || record.baseDigest !== scope.baseDigest)) || !record.variant || record.variant.source !== 'repair') throw new Error('Repair unavailable')
    const variants = index.repairVariants.filter(item => same(keyOf('repair', item), record.variant!))
    if (variants.length !== 1) throw new Error('Repair variant unavailable')
    const entry = variants[0]!, bytes = await readSourceFile(path.join(root, 'objects'), `${entry.object}.json`)
    if (signal?.aborted) throw new Error('Repair check cancelled')
    if (digest(bytes) !== entry.digest) throw new Error('Repair content changed')
    return { record, entry, bytes, selection: record.variant }
  }
  return {
    listSummaries,
    async inspectState() { const index = await readIndex(root); return { generation: index.generation, selected: index.selected, previous: index.previous } },
    async listRepairs(filter: { app: string; intent: string; layout: string; version: string }) {
      const index = await readIndex(root)
      return { generation: index.generation, entries: index.repairs.filter(item => item.app === filter.app && item.intent === filter.intent && item.layout === filter.layout && item.version === filter.version) }
    },
    async findVerifiedRepairs(filter: { app: string; intent: string; layout: string; version: string; baseDigest: string }) {
      const index = await readIndex(root)
      const entries = index.repairs.filter(item => item.status === 'verified' && item.app === filter.app && item.intent === filter.intent && item.layout === filter.layout && item.version === filter.version && item.baseDigest === filter.baseDigest && item.variant?.source === 'repair')
      const available: RepairMemory[] = []
      let unavailable = 0
      for (const item of entries) {
        try { if ((await restricted(index, item.id, filter, true)).entry.kind === 'plan') available.push(item); else unavailable++ } catch { unavailable++ }
      }
      return { generation: index.generation, entries: available, unavailable }
    },
    /** Trusted host only, after independent final confirmation and privacy checks. */
    async storeVerifiedRepair(variant: Recipe, original: Recipe, input: Omit<RepairMemory, 'variant'>, expectedGeneration: number, signal?: AbortSignal) {
      const checked = validateRecipe(variant), baseline = validateRecipe(original)
      if (!checked.ok || !baseline.ok || checked.recipe.id !== baseline.recipe.id || checked.recipe.revision <= baseline.recipe.revision || input.status !== 'verified' || input.reason !== 'confirmed') throw new Error('Invalid repair variant')
      if (!validRelation(input.relation)) throw new Error('Invalid repair relation chain')
      for (const [key, target] of Object.entries(checked.recipe.root.targets)) {
        if (JSON.stringify(target) === JSON.stringify(baseline.recipe.root.targets[key])) continue
        const stableId = (value: unknown) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value)
        if (!stableId(target.automationId) || target.name !== undefined || !stableId(target.within.automationId) || target.within.name !== undefined) throw new Error('Repair persistence requires stable identifiers')
      }
      if (JSON.stringify(checked.recipe.subplans) !== JSON.stringify(baseline.recipe.subplans)) throw new Error('Repair subplan persistence requires separate approval')
      const bytes = Buffer.from(JSON.stringify(checked.recipe, null, 2) + '\n', 'utf8')
      if (bytes.length > 262144) throw new Error('Repair variant exceeds byte limit')
      const value = checked.recipe
      const entry: LibraryEntry = { kind: 'plan', id: value.id, revision: value.revision, digest: digest(bytes), app: value.appliesTo.app, intent: input.intent, title: value.title, ...(value.appliesTo.layout ? { layout: value.appliesTo.layout } : {}), path: 'repair.json' }
      const selection = keyOf('repair', entry), record = repairMemorySchema.parse({ ...input, variant: selection })
      return updateIndex(root, expectedGeneration, async index => {
        if (index.repairs.some(item => item.id === record.id)) throw new Error('Repair ID already exists')
        if (index.copies.some(item => item.object === entry.digest)) throw new Error('Repair conflicts with an existing normal copy')
        const objects = path.join(root, 'objects'); await mkdir(objects, { recursive: true, mode: 0o700 })
        const info = await lstat(objects)
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Object directory is unsafe')
        const name = `${entry.digest}.json`
        try { await writeExclusive(path.join(objects, name), bytes, signal) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || digest(await readSourceFile(objects, name)) !== entry.digest) throw error }
        const existing = index.repairVariants.some(item => same(keyOf('repair', item), selection))
        const item = { ...entry, source: 'repair' as const, object: entry.digest }
        return { next: { ...index, repairVariants: existing ? index.repairVariants : [...index.repairVariants, item], repairs: [...index.repairs, record] }, value: { selection, generation: index.generation + 1 } }
      }, signal)
    },
    async recordRepair(input: RepairMemory, expectedGeneration: number, learning: boolean, signal?: AbortSignal) {
      if (!learning) return { recorded: false as const }
      const record = repairMemorySchema.parse(input)
      if (record.status === 'verified' || record.variant) throw new Error('Verified variants require atomic registration')
      return updateIndex(root, expectedGeneration, async index => {
        if (index.repairs.some(item => item.id === record.id)) throw new Error('Repair ID already exists')
        return { next: { ...index, repairs: [...index.repairs, record] }, value: { recorded: true as const } }
      }, signal)
    },
    async resolveVerifiedRepair(id: string, scope: RepairScope, expectedGeneration: number, signal?: AbortSignal) {
      const index = await readIndex(root)
      if (index.generation !== expectedGeneration) throw new Error('Library generation changed')
      const value = await restricted(index, id, scope, true, signal)
      if ((await readIndex(root)).generation !== expectedGeneration || signal?.aborted) throw new Error('Library generation changed')
      const document = checkedDocument(value.entry, value.bytes, value.selection)
      if (document.kind !== 'plan') throw new Error('Repair is not a plan')
      return { recipe: document.recipe, selection: value.selection, relation: value.record.relation }
    },
    async checkVerifiedRepair(id: string, scope: RepairScope, expectedGeneration: number, signal?: AbortSignal) {
      const index = await readIndex(root)
      if (index.generation !== expectedGeneration) throw new Error('Library generation changed')
      const value = await restricted(index, id, scope, true, signal)
      if ((await readIndex(root)).generation !== expectedGeneration || signal?.aborted) throw new Error('Library generation changed')
      return { ok: true as const, selection: value.selection, relation: value.record.relation, objectReads: 1, objectBytes: value.bytes.length }
    },
    async exportRepair(id: string, destination: string) {
      const index = await readIndex(root), value = await restricted(index, id, undefined, false)
      checkedDocument(value.entry, value.bytes, value.selection)
      await writeExclusive(destination, value.bytes)
      return { status: value.record.status, selection: value.selection, digest: value.entry.digest, bytes: value.bytes.length }
    },
    async previewRepairExport(id: string) {
      const index = await readIndex(root), value = await restricted(index, id, undefined, false)
      const document = checkedDocument(value.entry, value.bytes, value.selection)
      const prepared = prepareExport({ ...value, document }, {})
      return { status: value.record.status, selection: value.selection, bytes: prepared.bytes.length, digest: digest(prepared.bytes), suspiciousPaths: prepared.suspiciousPaths, scanIsComplete: false }
    },
    async setRepairStatus(id: string, status: 'disabled' | 'quarantined', expectedGeneration: number) {
      return updateIndex(root, expectedGeneration, async index => {
        if (!index.repairs.some(item => item.id === id)) throw new Error('Repair not found')
        return { next: { ...index, repairs: index.repairs.map(item => item.id === id ? { ...item, status } : item) }, value: { status } }
      })
    },
    async removeRepair(id: string, expectedGeneration: number) {
      return updateIndex(root, expectedGeneration, async index => {
        if (!index.repairs.some(item => item.id === id)) throw new Error('Repair not found')
        const removed = index.repairs.find(item => item.id === id)!
        const remaining = index.repairs.filter(item => item.id !== id)
        const restrictedDigests = removed.variant ? [...new Set([...index.restrictedDigests, removed.variant.digest])] : index.restrictedDigests
        return { next: { ...index, repairs: remaining, restrictedDigests, repairVariants: index.repairVariants.filter(item => remaining.some(record => record.variant && same(record.variant, keyOf('repair', item)))) }, value: { removed: true } }
      })
    },
    async linkDirectory(directory: string, expectedGeneration: number) {
      const resolved = await realpath(directory)
      const contents = await manifest(resolved)
      return updateIndex(root, expectedGeneration, async index => {
        const existing = index.sources.find(item => item.id === contents.source)
        if (existing && existing.directory !== resolved) throw new Error('Source ID already linked to another directory')
        if (existing) return { next: index, value: contents.source }
        return { next: { ...index, sources: [...index.sources, { id: contents.source, directory: resolved }] }, value: contents.source }
      })
    },
    async unlinkDirectory(source: string, expectedGeneration: number) {
      return updateIndex(root, expectedGeneration, async index => {
        if (!index.sources.some(item => item.id === source)) throw new Error('Source not linked')
        return { next: { ...index, sources: index.sources.filter(item => item.id !== source), selected: index.selected?.source === source ? undefined : index.selected, previous: index.previous?.source === source ? undefined : index.previous }, value: undefined }
      })
    },
    async select(input: Selection, expectedGeneration: number) {
      const selection = selectionSchema.parse(input)
      await getRaw(selection)
      return updateIndex(root, expectedGeneration, async index => {
        if (restrictedDigest(index, selection.digest)) throw new Error('Repair variant digest is restricted')
        return { next: { ...index, previous: index.selected, selected: selection }, value: selection }
      })
    },
    async rollbackSelection(expectedGeneration: number) {
      const state = await readIndex(root)
      if (!state.previous) throw new Error('No previous selection')
      await getRaw(state.previous)
      return updateIndex(root, expectedGeneration, async index => {
        if (!index.previous || restrictedDigest(index, index.previous.digest)) throw new Error('Repair variant digest is restricted')
        return { next: { ...index, selected: index.previous, previous: index.selected }, value: index.previous }
      })
    },
    async resolveSelection(selection: Selection): Promise<ResolvedDocument> { return (await getRaw(selection)).document },
    /** Verify current identity and original bytes, without re-parsing document contents. */
    async checkSelection(selection: Selection, signal?: AbortSignal, options?: { expectedGeneration: number; requireSelected?: boolean }) {
      const raw = await readSelected(selection, signal, options)
      return { ok: true as const, objectReads: 1, objectBytes: raw.bytes.length }
    },
    async importCopy(selection: Selection, expectedGeneration: number) {
      const raw = await getRaw(selection)
      return saveCopy(raw.entry, raw.bytes, expectedGeneration)
    },
    /** Read-only external exchange preflight. It never writes the library or grants execution authority. */
    async previewImportFile(filePath: string, intent: string): Promise<ImportPreview> {
      try {
        if (!intent || intent.length > 256) return { status: 'unknown', reason: 'invalid_input' }
        const absolute = path.resolve(filePath)
        const bytes = await readSourceFile(path.dirname(absolute), path.basename(absolute))
        const parsed = parsePlanJson(bytes)
        const recipe = validateRecipe(parsed)
        const experience = recipe.ok ? undefined : validateExperience(parsed)
        let entry: LibraryEntry
        if (recipe.ok) {
          const value = recipe.recipe
          entry = { kind: 'plan', id: value.id, revision: value.revision, digest: digest(bytes), app: value.appliesTo.app, intent, title: value.title, ...(value.appliesTo.layout ? { layout: value.appliesTo.layout } : {}), path: 'preview.json' }
        } else if (experience?.ok) {
          const value = experience.experience
          entry = { kind: 'experience', id: value.id, revision: value.revision, digest: digest(bytes), app: value.appliesTo.app, intent, title: value.id, layout: value.when.toolbarLayout, path: 'preview.json' }
        } else return { status: 'unknown', reason: 'invalid_input' }
        const selection = keyOf('preview', entry)
        const document = checkedDocument(entry, bytes, selection)
        const prepared = prepareExport({ selection, entry, bytes, document }, {})
        return importPreviewSchema.parse({ status: 'ready', formatVersion: 1, kind: entry.kind, id: entry.id, revision: entry.revision, digest: entry.digest, bytes: prepared.bytes.length, app: entry.app, intent: entry.intent, title: entry.title, ...(entry.layout ? { layout: entry.layout } : {}), suspiciousPaths: prepared.suspiciousPaths, scanIsComplete: false })
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (/changed while reading|identity unavailable|path changed while reading/i.test(message)) return { status: 'unknown', reason: 'source_changed' }
        if (/unsafe relative path|source escapes|source root|linked source paths/i.test(message)) return { status: 'unknown', reason: 'unsafe_path' }
        if (/version|formatVersion/i.test(message)) return { status: 'unknown', reason: 'unsupported_version' }
        return { status: 'unknown', reason: 'invalid_input' }
      }
    },
    /** Trusted user-selected file only; this path must never come from model input. */
    async importFile(filePath: string, intent: string, expectedGeneration: number) {
      if (!intent || intent.length > 256) throw new Error('Intent is required')
      const absolute = path.resolve(filePath)
      const bytes = await readSourceFile(path.dirname(absolute), path.basename(absolute))
      const parsed = parsePlanJson(bytes)
      const recipe = validateRecipe(parsed)
      const experience = recipe.ok ? undefined : validateExperience(parsed)
      let entry: LibraryEntry
      if (recipe.ok) {
        const value = recipe.recipe
        entry = { kind: 'plan', id: value.id, revision: value.revision, digest: digest(bytes), app: value.appliesTo.app, intent, title: value.title, ...(value.appliesTo.layout ? { layout: value.appliesTo.layout } : {}), path: 'import.json' }
      } else if (experience?.ok) {
        const value = experience.experience
        entry = { kind: 'experience', id: value.id, revision: value.revision, digest: digest(bytes), app: value.appliesTo.app, intent, title: value.id, layout: value.when.toolbarLayout, path: 'import.json' }
      } else throw new Error('Invalid imported document')
      return saveCopy(entry, bytes, expectedGeneration)
    },
    async deleteCopy(selectionInput: Selection, expectedGeneration: number) {
      const selection = selectionSchema.parse(selectionInput)
      if (selection.source !== 'local') throw new Error('Only a local copy can be deleted')
      return updateIndex(root, expectedGeneration, async index => {
        if (!index.copies.some(item => same(keyOf('local', item), selection))) throw new Error('Local copy not found')
        if (index.repairs.some(item => item.variant && same(item.variant, selection))) throw new Error('Copy is referenced by repair memory')
        return { next: { ...index, copies: index.copies.filter(item => !same(keyOf('local', item), selection)), selected: index.selected && same(index.selected, selection) ? undefined : index.selected, previous: index.previous && same(index.previous, selection) ? undefined : index.previous }, value: undefined }
      })
    },
    /** Explicitly remove a detached private object; never follows or deletes a source file. */
    async removeDetachedObject(objectDigest: string, expectedGeneration: number) {
      if (!/^[a-f0-9]{64}$/.test(objectDigest)) throw new Error('Invalid object digest')
      return updateIndex(root, expectedGeneration, async index => {
        if (index.copies.some(item => item.object === objectDigest) || index.repairVariants.some(item => item.object === objectDigest) || index.repairs.some(item => item.variant?.digest === objectDigest)) throw new Error('Object is still referenced')
        const objects = path.join(root, 'objects')
        const info = await lstat(objects, { bigint: true })
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Object directory is unsafe')
        const name = `${objectDigest}.json`
        try {
          const bytes = await readSourceFile(objects, name)
          if (digest(bytes) !== objectDigest) throw new Error('Stored object differs from digest')
          const after = await lstat(objects, { bigint: true })
          if (after.isSymbolicLink() || after.dev !== info.dev || after.ino !== info.ino) throw new Error('Object directory changed')
          await unlink(path.join(objects, name))
          return { next: index, value: { removed: true } }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { next: index, value: { removed: false } }
          throw error
        }
      })
    },
    async clearCache() { return { removed: 0, reason: 'no_derived_cache' as const } },
    async previewExport(selection: Selection, options: ExportOptions = {}) {
      const raw = await getRaw(selection)
      const prepared = prepareExport(raw, options)
      return { selection: raw.selection, kind: raw.entry.kind, bytes: prepared.bytes.length, digest: digest(prepared.bytes), suspiciousPaths: prepared.suspiciousPaths, scanIsComplete: false }
    },
    async exportFull(selection: Selection, destination: string, options: ExportOptions = {}) {
      const raw = await getRaw(selection)
      const prepared = prepareExport(raw, options)
      await writeExclusive(destination, prepared.bytes)
      return { selection: raw.selection, digest: digest(prepared.bytes), bytes: prepared.bytes.length }
    },
    async previewDelta(base: Selection, target: Selection) {
      const before = await getRaw(base), after = await getRaw(target)
      if (before.entry.kind !== after.entry.kind) throw new Error('Document kinds differ')
      return makeDelta(base, target, parsePlanJson(before.bytes), parsePlanJson(after.bytes))
    },
    async exportDelta(base: Selection, target: Selection, destination: string) {
      const before = await getRaw(base), after = await getRaw(target)
      if (before.entry.kind !== after.entry.kind) throw new Error('Document kinds differ')
      const delta = makeDelta(base, target, parsePlanJson(before.bytes), parsePlanJson(after.bytes))
      const bytes = Buffer.from(JSON.stringify(delta, null, 2) + '\n', 'utf8')
      if (bytes.length > 262144) throw new Error('Delta exceeds byte limit')
      await writeExclusive(destination, bytes)
      return { base, target, changes: delta.changes.length, bytes: bytes.length }
    },
    async previewDeltaImport(delta: unknown, base: Selection, current: Selection) {
      const old = await getRaw(base), live = await getRaw(current)
      if (old.entry.kind !== live.entry.kind || old.entry.id !== live.entry.id) throw new Error('Current document does not match base')
      return previewDelta(delta, base, parsePlanJson(old.bytes), parsePlanJson(live.bytes))
    },
    async importDelta(delta: unknown, base: Selection, current: Selection, newRevision: number, expectedGeneration: number) {
      const old = await getRaw(base), live = await getRaw(current)
      if (old.entry.kind !== live.entry.kind || old.entry.id !== live.entry.id) throw new Error('Current document does not match base')
      const preview = previewDelta(delta, base, parsePlanJson(old.bytes), parsePlanJson(live.bytes))
      if (!preview.merged) return { ok: false as const, conflicts: preview.conflicts }
      if (!Number.isSafeInteger(newRevision) || newRevision <= Math.max(base.revision, current.revision, Number(preview.merged.revision))) throw new Error('Merged revision must be newer')
      preview.merged.revision = newRevision
      const bytes = Buffer.from(JSON.stringify(preview.merged, null, 2) + '\n', 'utf8')
      if (bytes.length > 262144) throw new Error('Merged document exceeds byte limit')
      const entry: LibraryEntry = { ...live.entry, revision: newRevision, digest: digest(bytes), path: 'derived.json' }
      if (typeof preview.merged.title === 'string' && entry.kind === 'plan') entry.title = preview.merged.title
      const app = (preview.merged.appliesTo as Record<string, unknown> | undefined)?.app
      if (typeof app !== 'string') throw new Error('Merged app is missing')
      entry.app = app
      if (entry.kind === 'plan') {
        const layout = (preview.merged.appliesTo as Record<string, unknown>).layout
        if (typeof layout === 'string') entry.layout = layout
        else delete entry.layout
      }
      checkedDocument(entry, bytes, keyOf('local', entry))
      const selection = await saveCopy(entry, bytes, expectedGeneration)
      return { ok: true as const, selection }
    },
  }
}
