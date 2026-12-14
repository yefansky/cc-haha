import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAgentDesktopInput } from './agentDesktopProtocol.js'
import { prepareAgentDesktopArguments, validateAgentDesktopInput } from '../../utils/computerUse/desktopArguments.js'

test('unknown native command names identify the actual command and available window actions', () => {
  for (const parse of [parseAgentDesktopInput, validateAgentDesktopInput]) {
    try {
      parse({ command: 'minimize-window', args: [] })
      throw new Error('unknown command was accepted')
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toContain('Unknown desktop command "minimize-window"')
      for (const command of ['minimize', 'maximize', 'restore']) expect(message).toContain(command)
      expect(message).not.toContain('args must be an array')
    }
  }
})

test('known commands with wrong argument shapes still report argument errors', () => {
  expect(() => parseAgentDesktopInput({ command: 'minimize', args: 'wrong' })).toThrow('args must be an array')
  expect(() => validateAgentDesktopInput({ command: 'minimize', args: [123] as unknown as string[] })).toThrow('args must be an array')
})

test('window command discovery does not silently alias or rewrite commands', () => {
  for (const command of ['minimize', 'maximize', 'restore']) {
    const input = { command, args: ['1234'] }
    expect(parseAgentDesktopInput(input)).toEqual(input)
    expect(() => validateAgentDesktopInput(input)).not.toThrow()
  }
})


test('unknown batch commands report their index and command name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cc-haha-protocol-'))
  try {
    await expect(prepareAgentDesktopArguments({ command: 'batch', args: [JSON.stringify([
      { command: 'minimize-window', args: { window_id: '1234' } },
    ])] }, 'owned-session', directory)).rejects.toThrow('Batch entry 0: Unknown desktop command "minimize-window"')
  } finally { await rm(directory, { recursive: true, force: true }) }
})
