import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let configDir: string
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
const originalSimpleMode = process.env.CLAUDE_CODE_SIMPLE

describe('analyzeContextUsage', () => {
  beforeAll(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'cc-haha-analyze-context-'))
    process.env.CLAUDE_CONFIG_DIR = configDir
    process.env.CLAUDE_CODE_SIMPLE = '1'
  })

  afterAll(async () => {
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    if (originalSimpleMode === undefined) {
      delete process.env.CLAUDE_CODE_SIMPLE
    } else {
      process.env.CLAUDE_CODE_SIMPLE = originalSimpleMode
    }
    await rm(configDir, { recursive: true, force: true })
  })

  test('returns locally estimated tool definitions for ordinary users', async () => {
    const { analyzeContextUsage } = await import('./analyzeContext.js')
    const { BashTool } = await import('../tools/BashTool/BashTool.js')
    const previous = process.env.ENABLE_TOOL_SEARCH
    const previousUser = process.env.USER_TYPE
    process.env.ENABLE_TOOL_SEARCH = 'false'
    process.env.USER_TYPE = 'external'
    try {
      const result = await analyzeContextUsage([], 'claude-sonnet-4-20250514', async () => ({ mode: 'default' }), [BashTool], { activeAgents: [], allAgents: [] }, undefined, undefined, undefined, undefined, { estimateOnly: true })
      expect(result.systemTools?.find(tool => tool.name === BashTool.name)?.tokens).toBeGreaterThan(100)
    } finally {
      if (previous === undefined) delete process.env.ENABLE_TOOL_SEARCH
      else process.env.ENABLE_TOOL_SEARCH = previous
      if (previousUser === undefined) delete process.env.USER_TYPE
      else process.env.USER_TYPE = previousUser
    }
  }, 30000)

  test('analyzes attachment messages for the context status view', async () => {
    const { analyzeContextUsage } = await import('./analyzeContext.js')

    const result = await analyzeContextUsage(
      [
        {
          type: 'attachment',
          attachment: { type: 'directory', path: configDir },
          uuid: 'issue-1022',
          timestamp: '2026-07-17T00:00:00.000Z',
        },
      ],
      'claude-sonnet-4-20250514',
      async () => ({ mode: 'default' }),
      [],
      { activeAgents: [], allAgents: [] },
      undefined,
      undefined,
      undefined,
      undefined,
      { estimateOnly: true },
    )

    expect(result.messageBreakdown?.attachmentTokens).toBeGreaterThan(0)
    expect(result.messageBreakdown?.attachmentsByType).toEqual([
      { name: 'directory', tokens: expect.any(Number) },
    ])
  })
})
