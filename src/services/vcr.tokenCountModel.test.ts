import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { withTokenCountVCR } from './vcr.js'

test('token-count fixtures distinguish explicit models while retaining default reuse', async () => {
  const dir = await mkdtemp('G:/tmp/cc-haha-upstream-tools-test/token-vcr-')
  const previous = { root: process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT, node: process.env.NODE_ENV, record: process.env.VCR_RECORD }
  try {
    process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT = dir
    process.env.NODE_ENV = 'test'
    process.env.VCR_RECORD = '1'
    let count = 0
    const makeCount = (value: number) => async () => { count++; return value }
    expect(await withTokenCountVCR([], [], makeCount(111), 'fixture-model-a')).toBe(111)
    expect(await withTokenCountVCR([], [], makeCount(222), 'fixture-model-b')).toBe(222)
    expect(await withTokenCountVCR([], [], makeCount(333), 'fixture-model-a')).toBe(111)
    expect(await withTokenCountVCR([], [], makeCount(444))).toBe(444)
    expect(await withTokenCountVCR([], [], makeCount(555))).toBe(444)
    expect(count).toBe(3)
    const legacyInput = JSON.stringify({ messages: [], tools: [] })
    const legacyHash = createHash('sha1').update(JSON.stringify(legacyInput)).digest('hex').slice(0, 12)
    expect(await readdir(join(dir, 'fixtures'))).toContain(`token-count-${legacyHash}.json`)
  } finally {
    if (previous.root === undefined) delete process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT; else process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT = previous.root
    if (previous.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.node
    if (previous.record === undefined) delete process.env.VCR_RECORD; else process.env.VCR_RECORD = previous.record
    await rm(dir, { recursive: true, force: true })
  }
})
