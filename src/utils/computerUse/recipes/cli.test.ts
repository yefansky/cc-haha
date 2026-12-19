import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./cli.ts', import.meta.url))
const example = fileURLToPath(new URL('./examples/preview-size.v1.json', import.meta.url))
const run = (args: string[], input?: string) => spawnSync(process.execPath, ['run', cli, ...args], { input, encoding: 'utf8' })

describe('read-only CLI', () => {
  test('file and standard input produce the same validation and explanation', () => {
    const content = readFileSync(example, 'utf8')
    for (const command of ['validate', 'explain']) {
      const file = run([command, '--input', example])
      const stdin = run([command, '--input', '-'], content)
      expect(file.status).toBe(0); expect(stdin.status).toBe(0)
      expect(JSON.parse(stdin.stdout)).toEqual(JSON.parse(file.stdout))
      if (command === 'explain') expect(JSON.parse(file.stdout).summary.some((node: { kind: string; target?: unknown }) => node.kind === 'click' && node.target)).toBe(true)
    }
  })
  test('duplicate keys are rejected with nonzero exit', () => {
    const result = run(['validate', '--input', '-'], '{"x":1,"x":2}')
    expect(result.status).toBe(1); expect(JSON.parse(result.stdout).ok).toBe(false)
  })
  test('outline selects one node and is identical for file and stdin', () => {
    const file = run(['outline', '--input', example, '--node', 'checkMore'])
    const stdin = run(['outline', '--input', '-', '--node', 'checkMore'], readFileSync(example, 'utf8'))
    expect(file.status).toBe(0); expect(stdin.status).toBe(0)
    expect(JSON.parse(file.stdout)).toEqual(JSON.parse(stdin.stdout))
    expect(JSON.parse(file.stdout)).toMatchObject({ items: [{ id: 'checkMore', kind: 'branch' }] })
    expect(run(['outline', '--input', example, '--node', 'checkMore', '--node', 'file']).status).toBe(1)
  })
})
