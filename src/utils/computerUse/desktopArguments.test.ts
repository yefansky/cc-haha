import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { prepareAgentDesktopArguments } from './desktopArguments.js'

const scratchRoot = tmpdir()
async function withArtifacts(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(scratchRoot, 'cc-haha-arguments-'))
  try { await run(root) } finally {
    if (!path.resolve(root).startsWith(path.resolve(scratchRoot) + path.sep)) throw Error('Unexpected fixture cleanup path')
    await rm(root, { recursive: true, force: true })
  }
}

test('the real right-screen display selector survives host screenshot output preparation', async () => withArtifacts(async root => {
  // Captured from 17db...: the previous host replaced monitor-3546828 with its PNG path.
  const input = { command: 'screenshot', args: ['--display-id', 'monitor-3546828', '--target-window-id', 'w-402128'] }
  const args = await prepareAgentDesktopArguments(input, 'host-session', root)
  expect(args.slice(0, 4)).toEqual(input.args)
  expect(args).toHaveLength(5)
  expect(path.dirname(args[4]!)).toBe(root)
  expect(path.extname(args[4]!)).toBe('.png')
  expect(input.args).toEqual(['--display-id', 'monitor-3546828', '--target-window-id', 'w-402128'])
}))

test('replacing an explicit screenshot filename preserves display and target values in either order', async () => withArtifacts(async root => {
  for (const args of [
    ['--display-id', 'monitor-other', '--target-window-id', 'w-2', 'caller.png'],
    ['--target-window-id', 'w-2', '--display-id', 'monitor-other', 'caller.png'],
    ['caller.png', '--display-id', 'monitor-other', '--target-window-id', 'w-2'],
  ]) {
    const prepared = await prepareAgentDesktopArguments({ command: 'screenshot', args }, 'host-session', root)
    expect(prepared[prepared.indexOf('--display-id') + 1]).toBe('monitor-other')
    expect(prepared[prepared.indexOf('--target-window-id') + 1]).toBe('w-2')
    expect(prepared).not.toContain('caller.png')
    const output = prepared.find(arg => path.dirname(arg) === root)
    expect(output).toBeDefined()
    expect(path.extname(output!)).toBe('.png')
  }
}))

test('equals-form selectors and the legacy screen selector retain their values', async () => withArtifacts(async root => {
  for (const args of [
    ['--display-id=monitor-equals', '--target-window-id=w-3'],
    ['--screen', '1', '--target-window-id', 'w-3'],
    ['--screen=1', '--target-window-id=w-3'],
  ]) {
    const prepared = await prepareAgentDesktopArguments({ command: 'screenshot', args }, 'host-session', root)
    expect(prepared.slice(0, args.length)).toEqual(args)
    expect(prepared).toHaveLength(args.length + 1)
    expect(path.dirname(prepared.at(-1)!)).toBe(root)
  }
}))

test('the screenshot argument terminator still places the managed output after the literal separator', async () => withArtifacts(async root => {
  const args = await prepareAgentDesktopArguments({ command: 'screenshot', args: ['--display-id', 'monitor-right', '--', 'caller.png'] }, 'host-session', root)
  expect(args.slice(0, 3)).toEqual(['--display-id', 'monitor-right', '--'])
  expect(args).toHaveLength(4)
  expect(path.dirname(args[3]!)).toBe(root)
}))
