import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describeShape, inspectToolbar } from './toolbar.js'
import { exportVisualHint, importVisualHint, locateVisualHint, type VisualHint } from './hintFile.js'
import type { Pixels } from './candidates.js'

function frame(w: number, h: number, invert = false): Pixels { const data = new Uint8Array(w * h * 4); for (let i = 0; i < w * h; i++) { const v = invert ? 0 : 255; data.set([v, v, v, 255], i * 4) } return { width: w, height: h, data } }
function icon(f: Pixels, x: number, y: number, variant = false) { const coords = variant ? [[0,0],[1,0],[0,1],[1,1]] : [[0,0],[0,1],[0,2],[1,2],[2,2]]; for (const [px, py] of coords) f.data.set([0,0,0,255], ((y + py!) * f.width + x + px!) * 4) }
function fixture() {
  const image = frame(40, 20); icon(image, 5, 5); icon(image, 20, 5, true)
  const observed = inspectToolbar(image); if (observed.kind !== 'observed') throw new Error('fixture')
  const descriptor = describeShape(observed.candidates, 1, 2)!
  const hint: VisualHint = { formatVersion: 1, kind: 'visual-position-hint', context: { app: 'app', version: 'v1', layout: 'layout', panel: 'panel', semantic: 'open' }, descriptor, matching: { maxPositionDelta: 1, allowWrap: true } }
  return { image, hint }
}

describe('portable visual position hint', () => {
  test('fresh process imports only the hint and relocates on a newly built image', async () => {
    const taskRoot = await realpath('G:/tmp/cc-haha-cu-p0'), root = await mkdtemp(path.join(taskRoot, 'visual-hint-'))
    try {
      const { hint } = fixture(), file = path.join(root, 'hint.json')
      await exportVisualHint(file, hint)
      const raw = (await readFile(file)).toString(); expect(raw).not.toContain('PRIVATE'); expect(raw).not.toContain('ref_id')
      await expect(exportVisualHint(file, hint)).rejects.toThrow()
      expect(await importVisualHint(file)).toEqual(hint)
      const worker = path.resolve('src/utils/computerUse/recipes/visual/fixtures/hint-worker.ts')
      const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'config'), TEMP: root, TMP: root, TMPDIR: root }
      const child = spawnSync(process.execPath, ['run', worker, file], { encoding: 'utf8', env })
      expect(child.status).toBe(0)
      const result = JSON.parse(child.stdout); expect(result.kind).toBe('candidate'); expect(result.x).toBeGreaterThan(0.7); expect(result.authority).toBe('hint_only')
      const duplicate = path.join(root, 'invalid.json'); await writeFile(duplicate, '{"formatVersion":1,"formatVersion":1}')
      await expect(importVisualHint(duplicate)).rejects.toThrow('Duplicate JSON key')
    } finally { const resolved = await realpath(root); if (!resolved.startsWith(taskRoot + path.sep)) throw new Error('Unsafe test cleanup'); await rm(resolved, { recursive: true, force: true }) }
  })
  test('mismatched scope, collision, occlusion and extra fields fail closed', () => {
    const { image, hint } = fixture()
    expect(locateVisualHint(hint, { ...hint.context, app: 'other' }, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'context_mismatch' })
    expect(locateVisualHint(hint, { ...hint.context, layout: 'other' }, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'context_mismatch' })
    expect(locateVisualHint(hint, { ...hint.context, version: 'other' }, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'context_mismatch' })
    expect(locateVisualHint(hint, { ...hint.context, panel: 'other' }, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'context_mismatch' })
    expect(locateVisualHint(hint, { ...hint.context, semantic: 'other' }, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'context_mismatch' })
    expect(locateVisualHint(hint, hint.context, image, 'unknown')).toMatchObject({ kind: 'unknown', reason: 'visibility_unknown' })
    const collision = frame(50, 20); icon(collision, 5, 5); icon(collision, 20, 5, true); icon(collision, 35, 5)
    expect(locateVisualHint(hint, hint.context, collision, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'ambiguous' })
    expect(locateVisualHint({ ...hint, screenshot: 'PRIVATE' }, hint.context, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'invalid_hint_or_context' })
    expect(locateVisualHint({ ...hint, descriptor: { ...hint.descriptor, position: { x: 100, y: 0 } } }, hint.context, image, 'confirmed')).toMatchObject({ kind: 'unknown', reason: 'invalid_hint_or_context' })
  })
})
