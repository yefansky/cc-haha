import { expect, test } from 'bun:test'
import { BashTool } from '../tools/BashTool/BashTool.js'
import { normalizeToolInput } from './api.js'
import { normalizeContentFromAPI } from './messages.js'

const targets = { file_paths: ['G:/fixture/文件.txt'] }
const manifest = 'G:/fixture/writes.json'

test.each([targets, JSON.stringify(targets)])('Bash normalization preserves declared tracking and manifest', declaration => {
  const input = { command: 'python fixture.py', file_changes: declaration, file_changes_manifest: manifest, timeout: 1234, run_in_background: true }
  const normalized = normalizeToolInput(BashTool, input as any) as any
  expect(normalized.file_changes).toEqual(targets)
  expect(normalized.file_changes_manifest).toBe(manifest)
  expect(normalized.timeout).toBe(1234)
  expect(normalized.run_in_background).toBe(true)
})

test('API stream normalization preserves explicit read-only declaration', () => {
  const blocks = normalizeContentFromAPI([{ type: 'tool_use', id: 'fixture', name: 'Bash', input: JSON.stringify({ command: 'python fixture.py', file_changes: { read_only: true } }) } as any], [BashTool])
  expect((blocks[0] as any).input.file_changes).toEqual({ read_only: true })
})

test('internal-only simulated edits remain rejected', () => {
  const input = { command: 'echo fixture', file_changes: targets, _simulatedSedEdit: { filePath: 'G:/fixture/x', newContent: 'x' } }
  expect(BashTool.inputSchema.safeParse(input).success).toBe(false)
  expect(() => normalizeToolInput(BashTool, input as any)).toThrow()
})
