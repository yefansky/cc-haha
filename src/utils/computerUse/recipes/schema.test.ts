import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { experienceJsonSchema, recipeJsonSchema, recipeSchema } from './schema.js'
import { recipeContractStatus, recipeNodeCatalog } from './catalog.js'
import { validateExperience, validateRecipe } from './validate.js'

const example = JSON.parse(readFileSync(new URL('./examples/preview-size.v1.json', import.meta.url), 'utf8'))
const experience = JSON.parse(readFileSync(new URL('./examples/collapsed-menu.experience.v1.json', import.meta.url), 'utf8'))

describe('portable computer plan contract', () => {
  test('ten-click example is a valid contract, not an execution claim', () => {
    const result = validateRecipe(example)
    expect(result.ok).toBe(true)
    // The normal path has ten clicks; conservative cost also counts the two narrow-layout alternatives.
    if (result.ok) expect(result.cost.actions).toBe(12)
    expect(recipeContractStatus).toBe('proposed_not_connected')
    expect(recipeNodeCatalog.map(item => item.kind)).toEqual(['observe', 'branch', 'click', 'independentGroup', 'wait', 'read', 'call', 'finish'])
  })
  test('example describes normal, already-open and narrow paths without executing them', () => {
    const walk = (choices: Record<string, 'whenTrue' | 'whenFalse'>) => {
      const clicked: string[] = []
      let id = example.root.entry
      for (let n = 0; n < 80; n++) {
        const node = example.root.nodes[id]
        if (node.kind === 'finish') return { clicked, outcome: node.outcome }
        if (node.kind === 'click') clicked.push(node.target)
        id = node.kind === 'branch' ? node[choices[id]!] : node.kind === 'wait' ? node.onReady : node.next
      }
      throw new Error('Example did not terminate')
    }
    const normal = { panelOpen: 'whenFalse', checkMore: 'whenFalse', checkScale: 'whenFalse' } as const
    const narrow = { ...normal, checkMore: 'whenTrue' } as const
    const open = { panelOpen: 'whenTrue', checkCanvas: 'whenTrue', checkScale: 'whenFalse' } as const
    expect(walk(normal).clicked).toEqual(['file', 'export', 'image', 'png', 'range', 'canvas', 'scale', 'scaleOption', 'preview', 'info'])
    expect(walk(narrow).clicked).toContain('more')
    expect(walk(open).clicked).toEqual(['scale', 'scaleOption', 'preview', 'info'])
    expect(walk(open).outcome).toBe('success')
  })
  test('JSON Schema describes the same top-level strict contract', () => {
    const schema = recipeJsonSchema()
    const validate = new Ajv2020({ strict: false }).compile(schema)
    expect(validate(example)).toBe(true)
    expect(validate({ ...example, extra: true })).toBe(false)
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toContain('formatVersion')
    expect(recipeSchema.safeParse({ ...example, extra: true }).success).toBe(false)
  })
  test('a standalone experience is a hint, not an executable plan', () => {
    const validate = new Ajv2020({ strict: false }).compile(experienceJsonSchema())
    expect(validate(experience)).toBe(true)
    expect(validateExperience(experience).ok).toBe(true)
    expect(validateRecipe(experience).ok).toBe(false)
    const forged = { ...experience, authorize: true, action: 'click' }
    expect(validate(forged)).toBe(false)
    expect(validateExperience(forged).ok).toBe(false)
  })
  test('rejects unknown properties, versions, unsafe keys and non-JSON objects', () => {
    for (const value of [
      { ...example, formatVersion: 2 }, { ...example, code: 'alert(1)' },
      JSON.parse('{"__proto__":{"x":1}}'), { ...example, dangerous: Infinity },
      Object.defineProperty({}, 'root', { get() { throw new Error('must not run') }, enumerable: true }),
    ]) expect(validateRecipe(value).ok).toBe(false)
  })
})
