import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { makeDelta, previewDelta } from './delta.js'
import { readIndex, updateIndex, writeExclusive } from './io.js'
import { createPlanLibrary } from './index.js'
import { runLibraryCli } from './cli.js'
import { buildRepairVariant } from '../repair/variant.js'
import { reuseVerifiedRepair } from '../repair/memory.js'

const base = { source: 'local', id: 'demo', revision: 1, digest: 'a'.repeat(64) }
const target = { ...base, revision: 2, digest: 'b'.repeat(64) }

describe('offline library safeguards', () => {
  test('preview-import is a read-only, hashed external boundary with unknown failures', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const input = path.join(root, 'external.json')
      const sample = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
      sample.source = { name: 'C:\\private\\outside' }
      await writeFile(input, JSON.stringify(sample))
      const library = createPlanLibrary({ root: path.join(root, 'library') })
      const before = await library.inspectState()
      const preview = await library.previewImportFile(input, 'preview')
      expect(preview.status).toBe('ready')
      if (preview.status === 'ready') {
        expect(preview.kind).toBe('plan')
        expect(preview.digest).toMatch(/^[a-f0-9]{64}$/)
        expect(preview.suspiciousPaths).toContain('/source/name')
        expect(preview.scanIsComplete).toBe(false)
        expect(Object.keys(preview)).not.toContain('recipe')
        expect(Object.keys(preview)).not.toContain('source')
      }
      expect(await library.inspectState()).toEqual(before)
      const cli = await runLibraryCli(['preview-import', input, 'preview'], path.join(root, 'cli-library'))
      expect(cli.exitCode).toBe(0)
      expect((cli.body as { result: { status: string } }).result.status).toBe('ready')
      await writeFile(input, '{"formatVersion":2}')
      const invalid = await library.previewImportFile(input, 'preview')
      expect(invalid).toEqual({ status: 'unknown', reason: 'invalid_input' })
      expect(await library.inspectState()).toEqual(before)
      const malformed = path.join(root, 'malformed.json')
      await writeFile(malformed, '[]')
      expect(await library.previewImportFile(malformed, 'preview')).toEqual({ status: 'unknown', reason: 'invalid_input' })
      expect((await runLibraryCli(['preview-import', malformed, 'preview'], path.join(root, 'cli-library-2'))).exitCode).toBe(0)
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('delta verifies reconstructed target and merges independent edits', () => {
    const before = { id: 'demo', revision: 1, title: 'old', detail: 'old' }
    const after = { ...before, revision: 2, title: 'new' }
    const delta = makeDelta(base, target, before, after)
    const result = previewDelta(delta, base, before, { ...before, revision: 3, detail: 'local' })
    expect(result.merged).toEqual({ id: 'demo', revision: 3, title: 'new', detail: 'local' })
    expect(previewDelta(delta, base, before, { ...before, title: 'other' }).conflicts).toEqual(['/title'])
    expect(() => previewDelta({ ...delta, changes: [] }, base, before, before)).toThrow('target structure mismatch')
  })

  test('oversized index preserves prior generation and exclusive publish never overwrites', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      await updateIndex(root, 0, async index => ({ next: { ...index, sources: [{ id: 'one', directory: 'a' }] }, value: null }))
      const cancelled = new AbortController()
      await expect(updateIndex(root, 1, async index => { cancelled.abort(); return { next: { ...index, sources: [] }, value: null } }, cancelled.signal)).rejects.toThrow('cancelled')
      expect((await readIndex(root)).generation).toBe(1)
      await expect(updateIndex(root, 1, async index => ({ next: { ...index, sources: Array.from({ length: 64 }, (_, i) => ({ id: `source${i}`, directory: 'x'.repeat(2048) })), copies: Array.from({ length: 256 }, (_, i) => ({ kind: 'plan' as const, id: `item${i}`, revision: 1, digest: 'a'.repeat(64), app: 'a'.repeat(256), intent: 'i'.repeat(256), title: 't'.repeat(256), path: 'p'.repeat(512), source: 'local' as const, object: 'a'.repeat(64) })) }, value: null }))).rejects.toThrow('index exceeds byte limit')
      expect((await readIndex(root)).generation).toBe(1)
      const destination = path.join(root, 'export.json')
      await writeExclusive(destination, Buffer.from('first'))
      await expect(writeExclusive(destination, Buffer.from('second'))).rejects.toThrow()
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('explicit file import and full export survive removal of the original file', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const input = path.join(root, 'source.json')
      const sample = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
      sample.source = { name: 'C:\\Users\\private-example' }
      await writeFile(input, JSON.stringify(sample))
      const first = createPlanLibrary({ root: path.join(root, 'first') })
      const selection = await first.importFile(input, 'preview', 0)
      await rm(input)
      expect((await first.resolveSelection(selection)).kind).toBe('plan')
      const preview = await first.previewExport(selection)
      expect(preview.suspiciousPaths).toContain('/source/name')
      expect(JSON.stringify(preview)).not.toContain('private-example')
      expect((await first.previewExport(selection, { omitSource: true })).suspiciousPaths).not.toContain('/source/name')
      const exported = path.join(root, 'export.json')
      await first.exportFull(selection, exported, { omitSource: true })
      const second = createPlanLibrary({ root: path.join(root, 'second') })
      const copied = await second.importFile(exported, 'preview', 0)
      expect((await second.resolveSelection(copied)).kind).toBe('plan')
      await expect(second.removeDetachedObject(copied.digest, 1)).rejects.toThrow('still referenced')
      await second.select(copied, 1)
      await second.deleteCopy(copied, 2)
      expect((await second.inspectState()).selected).toBeUndefined()
      await expect(second.removeDetachedObject(copied.digest, 2)).rejects.toThrow('generation changed')
      expect((await second.removeDetachedObject(copied.digest, 3)).removed).toBe(true)
      expect((await second.removeDetachedObject(copied.digest, 3)).removed).toBe(false)
      expect((await readFile(exported)).length).toBeGreaterThan(0)
      const thirdRoot = path.join(root, 'third')
      const cliImport = await runLibraryCli(['import', exported, 'preview', '0'], thirdRoot)
      expect(cliImport.exitCode).toBe(0)
      const cliSelection = (cliImport.body as { result: typeof copied }).result
      const detached = await runLibraryCli(['delete-copy', JSON.stringify(cliSelection), '1'], thirdRoot)
      expect(detached.body).toEqual({ ok: true, result: { removedFromIndex: true, objectDeleted: false } })
      expect((await runLibraryCli(['remove-object', cliSelection.digest, '2'], thirdRoot)).body).toEqual({ ok: true, result: { removed: true } })
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('concurrent and stale writers cannot replace the committed index', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { entered = resolve })
      const first = updateIndex(root, 0, async index => {
        entered(); await gate
        return { next: { ...index, sources: [{ id: 'first', directory: 'first' }] }, value: null }
      })
      await started
      try {
        await expect(updateIndex(root, 0, async index => ({ next: index, value: null }))).rejects.toThrow()
      } finally { release() }
      await first
      await expect(updateIndex(root, 0, async index => ({ next: index, value: null }))).rejects.toThrow('generation changed')
      expect((await readIndex(root)).sources.map(source => source.id)).toEqual(['first'])
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('linked source changes and offline state fail closed; rollback and standalone experience stay separate', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const source = path.join(root, 'source'); await mkdir(source)
      const bytes = await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')
      const recipe = JSON.parse(bytes.toString())
      const hash = createHash('sha256').update(bytes).digest('hex')
      await writeFile(path.join(source, 'plan.json'), bytes)
      await writeFile(path.join(source, 'manifest.json'), JSON.stringify({ formatVersion: 1, source: 'shared', entries: [{ kind: 'plan', id: recipe.id, revision: recipe.revision, digest: hash, app: recipe.appliesTo.app, intent: 'preview', title: recipe.title, ...(recipe.appliesTo.layout ? { layout: recipe.appliesTo.layout } : {}), path: 'plan.json' }] }))
      const library = createPlanLibrary({ root: path.join(root, 'library') })
      await library.linkDirectory(source, 0)
      const selection = { source: 'shared', id: recipe.id, revision: recipe.revision, digest: hash }
      const local = await library.importCopy(selection, 1)
      expect(await library.checkSelection(selection)).toEqual({ ok: true, objectReads: 1, objectBytes: bytes.length })
      const aborted = new AbortController(); aborted.abort()
      await expect(library.checkSelection(selection, aborted.signal)).rejects.toThrow('cancelled')
      await library.select(selection, 2); await library.select(local, 3)
      expect(await library.checkSelection(local, undefined, { expectedGeneration: 4, requireSelected: true })).toEqual({ ok: true, objectReads: 1, objectBytes: bytes.length })
      expect(await library.checkSelection(selection, undefined, { expectedGeneration: 4 })).toEqual({ ok: true, objectReads: 1, objectBytes: bytes.length })
      await expect(library.checkSelection(selection, undefined, { expectedGeneration: 4, requireSelected: true })).rejects.toThrow('selected plan changed')
      await expect(library.checkSelection(local, undefined, { expectedGeneration: 3, requireSelected: true })).rejects.toThrow('generation')
      await expect(library.checkSelection(local, aborted.signal, { expectedGeneration: 4, requireSelected: true })).rejects.toThrow('cancelled')
      expect(await library.rollbackSelection(4)).toEqual(selection)
      expect(await library.checkSelection(selection, undefined, { expectedGeneration: 5, requireSelected: true })).toEqual({ ok: true, objectReads: 1, objectBytes: bytes.length })
      await writeFile(path.join(source, 'plan.json'), '{}')
      await expect(library.checkSelection(selection, undefined, { expectedGeneration: 5, requireSelected: true })).rejects.toThrow('digest changed')
      await expect(library.resolveSelection(selection)).rejects.toThrow('digest changed')
      await expect(library.checkSelection(selection)).rejects.toThrow('digest changed')
      expect((await library.resolveSelection(local)).kind).toBe('plan')
      await rename(source, path.join(root, 'offline'))
      expect((await library.listSummaries()).unavailable).toEqual(['shared'])
      const exp = path.join(root, 'experience.json')
      await writeFile(exp, await readFile('src/utils/computerUse/recipes/examples/collapsed-menu.experience.v1.json'))
      const experience = await library.importFile(exp, 'hint', 5)
      expect((await library.resolveSelection(experience)).kind).toBe('experience')
      await library.unlinkDirectory('shared', 6)
      expect((await library.inspectState()).selected).toBeUndefined()
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('linked summaries page past 100 and fingerprint changes when source contents or availability changes', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const source = path.join(root, 'source'); await mkdir(source)
      const entries = Array.from({ length: 110 }, (_, i) => ({ kind: 'plan', id: `plan${String(i).padStart(3, '0')}`, revision: 1, digest: 'a'.repeat(64), app: 'app', intent: 'preview', title: `Plan ${i}`, path: 'plan.json' }))
      const write = async () => writeFile(path.join(source, 'manifest.json'), JSON.stringify({ formatVersion: 1, source: 'shared', entries }))
      await write()
      const library = createPlanLibrary({ root: path.join(root, 'library') }); await library.linkDirectory(source, 0)
      const first = await library.listSummaries({ app: 'app' })
      expect(first.entries).toHaveLength(100); expect(first.nextOffset).toBe(100)
      const last = await library.listSummaries({ app: 'app' }, { offset: 100, limit: 20 })
      expect(last.entries).toHaveLength(10); expect(last.fingerprint).toBe(first.fingerprint); expect(last.nextOffset).toBeNull()
      entries[0]!.title = 'changed'; await write()
      expect((await library.listSummaries({ app: 'app' })).fingerprint).not.toBe(first.fingerprint)
      await rename(source, path.join(root, 'offline'))
      const offline = await library.listSummaries({ app: 'app' }); expect(offline.unavailable).toEqual(['shared']); expect(offline.fingerprint).not.toBe(first.fingerprint)
      await expect(library.listSummaries({}, { limit: 101 })).rejects.toThrow('pagination')
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('reserved repair source cannot be linked or silently accepted from an old index', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const source = path.join(root, 'source'); await mkdir(source)
      await writeFile(path.join(source, 'manifest.json'), JSON.stringify({ formatVersion: 1, source: 'repair', entries: [] }))
      const library = createPlanLibrary({ root: path.join(root, 'library') })
      await expect(library.linkDirectory(source, 0)).rejects.toThrow('identity mismatch')
      const old = path.join(root, 'old'); await mkdir(old)
      await writeFile(path.join(old, 'index.json'), JSON.stringify({ formatVersion: 1, generation: 1, sources: [{ id: 'repair', directory: source }], copies: [] }))
      await expect(readIndex(old)).rejects.toThrow('Reserved source')
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('repair memory is scoped, can be disabled or quarantined and keeps variant references', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const source = path.join(root, 'source.json')
      await writeFile(source, await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json'))
      const library = createPlanLibrary({ root: path.join(root, 'library') })
      const variant = await library.importFile(source, 'preview', 0)
      const record = { id: 'repair1', app: 'app', intent: 'preview', layout: 'layoutB', version: 'v1', baseDigest: 'a'.repeat(64), status: 'verified' as const, variant, relation: [{ parentContractId: 'toolbar', contractId: 'navigate' }], reason: 'confirmed' as const }
      expect((await library.recordRepair(record, 1, false)).recorded).toBe(false)
      expect((await library.listRepairs(record)).entries).toHaveLength(0)
      await expect(library.recordRepair(record, 1, true)).rejects.toThrow('atomic registration')
      await updateIndex(path.join(root, 'library'), 1, async index => ({ next: { ...index, repairs: [record] }, value: undefined }))
      expect((await library.listRepairs(record)).entries).toHaveLength(1)
      expect((await library.findVerifiedRepairs(record)).entries).toHaveLength(0)
      expect((await library.listSummaries()).entries).toHaveLength(0)
      await expect(library.resolveSelection(variant)).rejects.toThrow('restricted')
      expect((await library.findVerifiedRepairs({ ...record, baseDigest: 'b'.repeat(64) })).entries).toHaveLength(0)
      expect((await library.listRepairs({ ...record, layout: 'layoutA' })).entries).toHaveLength(0)
      await expect(library.deleteCopy(variant, 2)).rejects.toThrow('referenced by repair')
      const cliScope = path.join(root, 'library')
      expect((await runLibraryCli(['repairs', 'app', 'preview', 'layoutB', 'v1'], cliScope)).exitCode).toBe(0)
      expect((await runLibraryCli(['quarantine-repair', 'repair1', '2'], cliScope)).exitCode).toBe(0)
      expect((await library.listRepairs(record)).entries[0]?.status).toBe('quarantined')
      expect((await library.findVerifiedRepairs(record)).entries).toHaveLength(0)
      await library.removeRepair('repair1', 3)
      expect((await library.listSummaries()).entries).toHaveLength(0)
      await expect(library.resolveSelection(variant)).rejects.toThrow('restricted')
      await library.deleteCopy(variant, 4)
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('linked aliases cannot expose a disabled or removed repair digest', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const original = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
      const step = { target: { within: { role: 'toolbar', automationId: 'toolbarB' }, role: 'button', automationId: 'navigate' }, contractId: 'nav', effectTarget: { within: { role: 'window', automationId: 'windowB' }, role: 'pane', automationId: 'panelB' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } as const
      const variant = buildRepairVariant(original, 'more', [step], 'exportNarrow')!
      const library = createPlanLibrary({ root: path.join(root, 'library') })
      const record = { id: 'repairB', app: 'app', intent: 'preview', layout: 'layoutB', version: 'v1', baseDigest: 'a'.repeat(64), status: 'verified' as const, relation: [{ parentContractId: 'root', contractId: 'nav' }], reason: 'confirmed' as const }
      const saved = await library.storeVerifiedRepair(variant, original, record, 0)
      const source = path.join(root, 'source'); await mkdir(source)
      await library.exportRepair('repairB', path.join(source, 'plan.json'))
      const entry = { kind: 'plan', id: variant.id, revision: variant.revision, digest: saved.selection.digest, app: variant.appliesTo.app, intent: 'preview', title: variant.title, path: 'plan.json' }
      await writeFile(path.join(source, 'manifest.json'), JSON.stringify({ formatVersion: 1, source: 'alias', entries: [entry] }))
      await library.linkDirectory(source, 1)
      await library.setRepairStatus('repairB', 'disabled', 2)
      const alias = { ...saved.selection, source: 'alias' }
      const check = async (generation: number) => {
        expect((await library.listSummaries()).entries.some(item => item.digest === alias.digest)).toBe(false)
        await expect(library.resolveSelection(alias)).rejects.toThrow('restricted')
        await expect(library.checkSelection(alias)).rejects.toThrow('restricted')
        await expect(library.checkSelection(alias, undefined, { expectedGeneration: generation })).rejects.toThrow('restricted')
        await expect(library.select(alias, generation)).rejects.toThrow('restricted')
      }
      await check(3)
      await library.removeRepair('repairB', 3)
      await check(4)
      const firstLinked = createPlanLibrary({ root: path.join(root, 'first-linked') })
      await firstLinked.linkDirectory(source, 0)
      await firstLinked.select(alias, 1)
      expect((await firstLinked.resolveSelection(alias)).kind).toBe('plan')
      await firstLinked.storeVerifiedRepair(variant, original, record, 2)
      expect((await firstLinked.listSummaries()).entries).toHaveLength(0)
      await expect(firstLinked.resolveSelection(alias)).rejects.toThrow('restricted')
      await expect(firstLinked.checkSelection(alias)).rejects.toThrow('restricted')
      await expect(firstLinked.importCopy(alias, 3)).rejects.toThrow('restricted')
      await expect(firstLinked.select(alias, 3)).rejects.toThrow('restricted')
      const indexRoot = path.join(root, 'first-linked')
      await updateIndex(indexRoot, 3, async index => ({ next: { ...index, previous: alias }, value: undefined }))
      await expect(firstLinked.rollbackSelection(4)).rejects.toThrow('restricted')
    } finally {
      const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('a generated variant is exportable and reusable only in its exact verified scope', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    try {
      const original = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
      const step = { target: { within: { role: 'toolbar', automationId: 'toolbarB' }, role: 'button', automationId: 'navigate' }, contractId: 'nav', effectTarget: { within: { role: 'window', automationId: 'windowB' }, role: 'pane', automationId: 'panelB' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } as const
      const variant = buildRepairVariant(original, 'more', [step], 'exportNarrow')!
      const library = createPlanLibrary({ root: path.join(root, 'library') })
      const privateVariant = structuredClone(variant)
      const addedTarget = Object.keys(privateVariant.root.targets).find(key => !Object.hasOwn(original.root.targets, key))!
      privateVariant.root.targets[addedTarget].name = 'private-window-title'
      const recordInput = { id: 'repairB', app: 'app', intent: 'preview', layout: 'layoutB', version: 'v1', baseDigest: 'a'.repeat(64), status: 'verified' as const, relation: [{ parentContractId: 'root', contractId: 'nav' }], reason: 'confirmed' as const }
      const collisionLib = createPlanLibrary({ root: path.join(root, 'collision') })
      const collisionFile = path.join(root, 'normal-same-bytes.json'); await writeFile(collisionFile, JSON.stringify(variant, null, 2) + '\n')
      const existingNormal = await collisionLib.importFile(collisionFile, 'preview', 0)
      await collisionLib.select(existingNormal, 1)
      await expect(collisionLib.storeVerifiedRepair(variant, original, recordInput, 2)).rejects.toThrow('existing normal copy')
      expect((await collisionLib.inspectState()).selected).toEqual(existingNormal)
      expect((await collisionLib.resolveSelection(existingNormal)).kind).toBe('plan')
      await expect(library.storeVerifiedRepair(privateVariant, original, recordInput, 0)).rejects.toThrow('stable identifiers')
      const cancelled = new AbortController(); cancelled.abort()
      await expect(library.storeVerifiedRepair(variant, original, recordInput, 0, cancelled.signal)).rejects.toThrow('cancelled')
      expect((await library.listRepairs(recordInput)).entries).toHaveLength(0)
      const { selection } = await library.storeVerifiedRepair(variant, original, recordInput, 0)
      const record = { ...recordInput, variant: selection }
      const variantC = structuredClone(variant); variantC.root.targets[addedTarget].automationId = 'otherControl'
      const savedC = await library.storeVerifiedRepair(variantC, original, { ...recordInput, id: 'repairC', layout: 'layoutC' }, 1)
      expect(savedC.selection.revision).toBe(selection.revision)
      expect(savedC.selection.digest).not.toBe(selection.digest)
      expect((await library.listSummaries()).entries).toHaveLength(0)
      await expect(library.select(selection, 2)).rejects.toThrow('Restricted')
      const ordinary = path.join(root, 'ordinary.json'); await writeFile(ordinary, JSON.stringify(variant))
      const normal = await library.importFile(ordinary, 'preview', 2)
      expect(normal.revision).toBe(selection.revision)
      expect((await library.listSummaries()).entries).toHaveLength(1)
      expect((await library.findVerifiedRepairs(record)).entries[0]?.variant).toEqual(selection)
      expect((await library.findVerifiedRepairs({ ...record, layout: 'layoutA' })).entries).toHaveLength(0)
      let runs = 0
      const host = { signal: new AbortController().signal, now: () => performance.now(), deadline: performance.now() + 1000, verifyApplicable: async () => true, execute: async () => { runs++; return 'completed' as const }, verifyFinal: async () => true }
      expect((await reuseVerifiedRepair(library, record, host)).kind).toBe('success')
      expect((await reuseVerifiedRepair(library, { ...record, layout: 'layoutA' }, host)).kind).toBe('miss')
      expect(runs).toBe(1)
      expect((await reuseVerifiedRepair(library, record, { ...host, verifyApplicable: async () => false })).reason).toBe('applicability_unconfirmed')
      expect(runs).toBe(1)
      const exported = path.join(root, 'variant.json')
      await library.exportRepair('repairB', exported)
      const copied = createPlanLibrary({ root: path.join(root, 'other') })
      const selected = await copied.importFile(exported, 'preview', 0)
      const resolved = await copied.resolveSelection(selected)
      expect(resolved.kind === 'plan' && resolved.recipe.root.nodes.more).toEqual(variant.root.nodes.more)
      const changed = { ...host, verifyApplicable: async () => { await library.setRepairStatus('repairB', 'quarantined', 3); return true } }
      expect((await reuseVerifiedRepair(library, record, changed)).reason).toBe('memory_changed')
      expect(runs).toBe(1)
      await library.setRepairStatus('repairB', 'disabled', 4)
      expect((await library.findVerifiedRepairs(record)).entries).toHaveLength(0)
      expect((await reuseVerifiedRepair(library, record, host)).kind).toBe('miss')
      await expect(library.resolveVerifiedRepair('repairB', record, 5)).rejects.toThrow('unavailable')
      await expect(library.removeDetachedObject(selection.digest, 5)).rejects.toThrow('referenced')
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('separate processes serialize same-generation writes and interrupted lock preserves index', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'config'), TEMP: root, TMP: root, TMPDIR: root }
    const cli = path.resolve('src/utils/computerUse/recipes/library/cli.ts')
    const fixture = path.resolve('src/utils/computerUse/recipes/library/fixtures/lock-worker.ts')
    try {
      const input = path.join(root, 'source.json')
      await writeFile(input, await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json'))
      const invoke = () => new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [cli, 'import', input, 'preview', '0'], { env, stdio: 'ignore' })
        child.once('error', reject); child.once('exit', resolve)
      })
      const results = await Promise.all([invoke(), invoke()])
      expect(results.filter(code => code === 0)).toHaveLength(1)
      const libraryRoot = path.join(root, 'config', 'cc-haha', 'computer-use', 'plan-library')
      expect((await readIndex(libraryRoot)).generation).toBe(1)
      const worker = spawn(process.execPath, [fixture, libraryRoot], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      await new Promise<void>((resolve, reject) => {
        worker.stdout.once('data', chunk => String(chunk).includes('LOCKED') ? resolve() : reject(new Error('Worker did not lock')))
        worker.once('error', reject); worker.once('exit', () => reject(new Error('Worker exited before lock')))
      })
      const stopped = new Promise<void>(resolve => worker.once('exit', () => resolve()))
      worker.kill(); await stopped
      expect((await readIndex(libraryRoot)).generation).toBe(1)
      await expect(updateIndex(libraryRoot, 1, async index => ({ next: index, value: null }))).rejects.toThrow()
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
  test('isolated fresh CLI processes transfer a plan and experience and return an edited delta', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0')
    const root = await mkdtemp(path.join(taskRoot, 'library-test-'))
    const cli = path.resolve('src/utils/computerUse/recipes/library/cli.ts')
    const invoke = (machine: string, args: string[]) => new Promise<any>((resolve, reject) => {
      const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, machine), TEMP: root, TMP: root, TMPDIR: root }
      const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = '', err = ''
      child.stdout.on('data', chunk => { out += String(chunk) }); child.stderr.on('data', chunk => { err += String(chunk) })
      child.once('error', reject); child.once('exit', code => { if (code !== 0) reject(new Error(`CLI ${args[0]} failed: ${out} ${err}`)); else resolve(JSON.parse(out).result) })
    })
    try {
      const planPath = path.join(root, 'plan.json'), experiencePath = path.join(root, 'experience.json')
      const sample = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
      await writeFile(planPath, JSON.stringify(sample))
      await writeFile(experiencePath, await readFile('src/utils/computerUse/recipes/examples/collapsed-menu.experience.v1.json'))
      const planA = await invoke('a', ['import', planPath, 'preview', '0'])
      const experienceA = await invoke('a', ['import', experiencePath, 'hint', '1'])
      const transferredPlan = path.join(root, 'transfer-plan.json'), transferredExperience = path.join(root, 'transfer-experience.json')
      await invoke('a', ['preview-export', JSON.stringify(planA), '--omit-source', '--omit-experience'])
      await invoke('a', ['export', JSON.stringify(planA), path.join(root, 'filtered-plan.json'), '--omit-source', '--omit-experience'])
      await invoke('a', ['export', JSON.stringify(planA), transferredPlan])
      await invoke('a', ['export', JSON.stringify(experienceA), transferredExperience])
      const planB = await invoke('b', ['import', transferredPlan, 'preview', '0'])
      await invoke('b', ['import', transferredExperience, 'hint', '1'])
      sample.revision = 2; sample.title = 'Edited on B'
      const edited = path.join(root, 'edited.json'); await writeFile(edited, JSON.stringify(sample))
      const editedB = await invoke('b', ['import', edited, 'preview', '2'])
      const delta = path.join(root, 'delta.json')
      await invoke('b', ['export-delta', JSON.stringify(planB), JSON.stringify(editedB), delta])
      const result = await invoke('a', ['import-delta', delta, JSON.stringify(planA), JSON.stringify(planA), '3', '2'])
      expect(result.ok).toBe(true)
      expect(result.selection.revision).toBe(3)
      expect((await invoke('a', ['list'])).entries).toHaveLength(3)
      expect((await invoke('b', ['list'])).entries).toHaveLength(3)
    } finally {
      const resolved = await realpath(root)
      if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup')
      await rm(resolved, { recursive: true, force: true })
    }
  })
})
