import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { resolveTrackingPaths } from './batchPaths.js'
const roots: string[] = []
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'track-batch-')); roots.push(root); return root }
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const allowed = { checkPath: async () => ({ allowed: true }) }
test('combines arrays and brace/glob expressions, excludes generated files and deduplicates', async () => {
  const root = await fixture()
  await mkdir(join(root, 'src/generated'), { recursive: true })
  for (const path of ['src/a.lua','src/b.ts','src/generated/skip.lua','README']) await writeFile(join(root,path), 'same')
  const result = await resolveTrackingPaths({ file_paths: [join(root,'src/a.lua'), join(root,'new.lua')], patterns: [{ base_dir: root, include: ['src/**/*.{lua,ts}', '!**/generated/**'] }] }, allowed)
  expect(result.filePaths.sort()).toEqual(['src/a.lua','src/b.ts','new.lua'].map(path => join(root,path)).sort())
  expect(result.failed).toEqual([])
  expect(result.truncated).toBe(false)
})
test('checks base permission before traversal and refuses denied descendants', async () => {
  const root = await fixture()
  await mkdir(join(root,'private'))
  await writeFile(join(root,'private/secret.lua'),'secret')
  await writeFile(join(root,'public.lua'),'public')
  const seen: string[] = []
  const result = await resolveTrackingPaths({ patterns: [{ base_dir: root, include: ['**/*.lua'] }] }, { checkPath: async path => { seen.push(path); return { allowed: path !== join(root,'private'), reason:'denied' } } })
  expect(result.filePaths).toEqual([join(root,'public.lua')])
  expect(seen).not.toContain(join(root,'private/secret.lua'))
  const blocked = await resolveTrackingPaths({ patterns: [{ base_dir: join(root,'missing'), include:['**'] }] }, { checkPath: async () => ({allowed:false,reason:'blocked before IO'}) })
  expect(blocked.failed[0]?.reason).toBe('blocked before IO')
})
test('enforces the 500-path limit independently of the temporary directory length', async () => {
  // Explicit candidate paths do not require filesystem existence. Keep the
  // fixture short so the byte limit cannot be reached before the count limit.
  const root = join(parse(tmpdir()).root, 't')
  const paths = Array.from({ length: 501 }, (_, i) => join(root, `${i}.txt`))
  expect(paths.slice(0, 500).reduce((n, path) => n + Buffer.byteLength(JSON.stringify(path), 'utf8'), 0)).toBeLessThan(48_000)

  const exact = await resolveTrackingPaths({ file_paths: paths.slice(0, 500) }, allowed)
  expect(exact.filePaths).toEqual(paths.slice(0, 500))
  expect(exact.failed).toEqual([])
  expect(exact.truncated).toBe(false)

  const overflow = await resolveTrackingPaths({ file_paths: paths }, allowed)
  expect(overflow.filePaths).toEqual(paths.slice(0, 500))
  expect(overflow.failed).toEqual([])
  expect(overflow.truncated).toBe(true)
})

test('reports byte-budget truncation even when fewer than 500 paths fit', async () => {
  const root = join(parse(tmpdir()).root, 't')
  const paths = Array.from({ length: 250 }, (_, i) => join(root, `${'中文'.repeat(50)}-${i}.txt`))
  const result = await resolveTrackingPaths({ file_paths: paths }, allowed)
  const total = (items: string[]) => items.reduce((n, path) => n + Buffer.byteLength(JSON.stringify(path), 'utf8'), 0)

  expect(result.filePaths.length).toBeGreaterThan(0)
  expect(result.filePaths.length).toBeLessThan(500)
  expect(result.filePaths).toEqual(paths.slice(0, result.filePaths.length))
  expect(total(result.filePaths)).toBeLessThanOrEqual(48_000)
  expect(total(paths.slice(0, result.filePaths.length + 1))).toBeGreaterThan(48_000)
  expect(result.failed).toEqual([])
  expect(result.truncated).toBe(true)

  const exact = await resolveTrackingPaths({ file_paths: result.filePaths }, allowed)
  expect(exact.filePaths).toEqual(result.filePaths)
  expect(exact.failed).toEqual([])
  expect(exact.truncated).toBe(false)
})

test('a narrow include never enumerates or asks permission for unrelated subtrees', async () => {
  const root = await fixture()
  await mkdir(join(root, 'unrelated/deep'), { recursive: true })
  await mkdir(join(root, '项目大脑/scripts'), { recursive: true })
  await writeFile(join(root, '项目大脑/scripts/check.py'), 'pass')
  const seen: string[] = []
  const result = await resolveTrackingPaths({ patterns: [{ base_dir: root, include: ['项目大脑/**'] }] }, {
    checkPath: async path => { seen.push(path); return { allowed: !path.includes('unrelated') } },
  })
  expect(result.filePaths).toEqual([join(root, '项目大脑/scripts/check.py')])
  expect(result.failed).toEqual([])
  expect(result.truncated).toBe(false)
  expect(seen.some(path => path.includes('unrelated'))).toBe(false)
})

test('pruning retains escaped literal directory names, dot prefixes and multiple includes', async () => {
  const root = await fixture()
  for (const name of ['src/[test]', 'other', 'tests']) {
    await mkdir(join(root, name), { recursive: true })
    await writeFile(join(root, name, 'a.txt'), 'data')
  }
  for (const include of [['src/\\[test\\]/**', './other/**'], ['{src,other,tests}/**']]) {
    const result = await resolveTrackingPaths({ patterns: [{ base_dir: root, include }] }, allowed)
    expect(result.filePaths).toContain(join(root, 'src/[test]/a.txt'))
    expect(result.filePaths).toContain(join(root, 'other/a.txt'))
    expect(result.failed).toEqual([])
    expect(result.truncated).toBe(false)
  }
})
test('rejects escaping patterns and never executes a for expression', async () => {
  const root=await fixture()
  const result=await resolveTrackingPaths({patterns:[{base_dir:root,include:['../*.lua']}]},allowed)
  expect(result.failed.length).toBe(1)
  const empty=await resolveTrackingPaths({patterns:[{base_dir:root,include:['for (const x of files) write(x)']}]},allowed)
  expect(empty.filePaths).toEqual([])
})


test('imports BOM JSON and line manifests; deduplicates deleted/new paths without requiring existence', async () => {
  const root = await fixture()
  const a = join(root, '中文 file.txt'), b = join(root, 'deleted.txt'), manifest = join(root, 'paths.json')
  for (const text of ['\uFEFF' + JSON.stringify([a, b, a]), a + '\r\n' + b + '\r\n']) {
    await writeFile(manifest, text)
    const result = await resolveTrackingPaths({ manifest_path: manifest, file_paths: [a] }, allowed)
    expect(result.filePaths).toEqual([a, b])
    expect(result.failed).toEqual([])
  }
})
test('manifest errors, relative paths, oversize and permission denial stay explicit', async () => {
  const root = await fixture(), manifest = join(root, 'paths.json')
  for (const text of ['["relative.txt"]', '{bad', JSON.stringify([12]), 'x'.repeat(1024 * 1024 + 1)]) {
    await writeFile(manifest, text)
    const result = await resolveTrackingPaths({ manifest_path: manifest }, allowed)
    expect(result.filePaths).toEqual([])
    expect(result.failed).toHaveLength(1)
  }
  const denied = await resolveTrackingPaths({ manifest_path: join(root, 'missing') }, { checkPath: async () => ({ allowed: false, reason: 'denied before IO' }) })
  expect(denied.failed[0]?.reason).toBe('denied before IO')
  await writeFile(manifest, JSON.stringify(Array.from({ length: 501 }, (_, i) => join(root, `${i}.txt`))))
  expect((await resolveTrackingPaths({ manifest_path: manifest }, allowed)).truncated).toBe(true)
})
