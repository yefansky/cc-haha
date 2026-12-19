import { expect, test } from 'bun:test'
import { trySessionMemoryCompaction } from './sessionMemoryCompact.js'
import { createUserMessage } from '../../utils/messages.js'

test('child agents do not compact using the main session memory', async () => {
  const previous = process.env.ENABLE_CLAUDE_CODE_SM_COMPACT
  process.env.ENABLE_CLAUDE_CODE_SM_COMPACT = '1'
  try {
    expect(await trySessionMemoryCompaction([createUserMessage({ content: 'child assignment' })], 'child' as never)).toBeNull()
  } finally {
    if (previous === undefined) delete process.env.ENABLE_CLAUDE_CODE_SM_COMPACT
    else process.env.ENABLE_CLAUDE_CODE_SM_COMPACT = previous
  }
})
