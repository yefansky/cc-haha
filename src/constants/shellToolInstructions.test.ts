import { expect, test } from 'bun:test'
import { getSimplePrompt } from '../tools/BashTool/prompt.js'
import { getPrompt } from '../tools/PowerShellTool/prompt.js'
import { BashTool } from '../tools/BashTool/BashTool.js'
import { PowerShellTool } from '../tools/PowerShellTool/PowerShellTool.js'
import { SHELL_TOOL_INPUT_INSTRUCTION } from './shellToolInstructions.js'
import { TOOL_INPUT_CONTRACT_INSTRUCTION } from './toolInputContract.js'

test('both shell prompts carry the shared input and multiline command contract', async () => {
  const bashPrompt = getSimplePrompt()
  const powershellPrompt = await getPrompt()

  for (const prompt of [bashPrompt, powershellPrompt]) {
    expect(prompt).toContain(SHELL_TOOL_INPUT_INSTRUCTION)
    expect(prompt).toContain(TOOL_INPUT_CONTRACT_INSTRUCTION)
    expect(prompt).toContain('unknown top-level fields are rejected')
    expect(prompt).toContain('Never flatten the body onto the opener line')
  }
})

test('shell schemas keep file-tool fields from being silently accepted', () => {
  for (const tool of [BashTool, PowerShellTool]) {
    expect(
      tool.inputSchema.safeParse({ command: 'echo ok', file_path: 'notes.txt' }).success,
    ).toBe(false)
  }
})
