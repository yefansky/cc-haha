import { importVisualHint, locateVisualHint } from '../hintFile.js'
import type { Pixels } from '../candidates.js'

const file = process.argv[2]
if (!file) throw new Error('Explicit isolated hint file required')
const image: Pixels = { width: 80, height: 40, data: new Uint8Array(80 * 40 * 4) }
for (let i = 0; i < 80 * 40; i++) image.data.set([0, 0, 0, 255], i * 4)
for (const [x, y, variant] of [[60, 22, 0], [9, 7, 1]]) {
  const points = variant ? [[0, 0], [1, 0], [0, 1], [1, 1]] : [[0, 0], [0, 1], [0, 2], [1, 2], [2, 2]]
  for (const [px, py] of points) for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) image.data.set([255, 255, 255, 255], ((y! + py! * 2 + j) * 80 + x! + px! * 2 + i) * 4)
}
const hint = await importVisualHint(file)
const result = locateVisualHint(hint, { app: 'app', version: 'v1', layout: 'layout', panel: 'panel', semantic: 'open' }, image, 'confirmed')
process.stdout.write(JSON.stringify(result.kind === 'candidate' ? { kind: result.kind, x: result.candidate.center.x, authority: result.authority } : result))
