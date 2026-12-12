import { afterAll, afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ToolUseContext } from '../Tool.js'
import { parseAgentDesktopInput } from '../vendor/computer-use-mcp/agentDesktopProtocol.js'

const configRoot = mkdtempSync(join(tmpdir(), 'cu-hook-compat-'))
const previousConfig = process.env.CLAUDE_CONFIG_DIR
process.env.CLAUDE_CONFIG_DIR = configRoot
const { registerHookCallbacks, clearRegisteredHooks, getIsInteractive, setIsInteractive } = await import('../bootstrap/state.js')
const { getMatchingHooks, executePreToolHooks } = await import('./hooks.js')
type HookInput = Parameters<typeof getMatchingHooks>[3]
const desktop = 'mcp__computer-use__desktop'
const old = (name: string) => `mcp__computer-use__${name}`
const input = (command: string, args: string[] = [], event = 'PreToolUse', tool = desktop) => ({
  hook_event_name: event, tool_name: tool, tool_input: { command, args }, tool_use_id: 'owned-test',
  session_id: 'owned-test', cwd: configRoot, transcript_path: join(configRoot, 'empty.jsonl'),
}) as HookInput
const hook = { type: 'command' as const, command: 'echo owned-hook' }
function register(matcher: string, ifCondition?: string, event = 'PreToolUse') {
  registerHookCallbacks({ [event]: [{ matcher, pluginRoot: configRoot, pluginName: 'owned-test', pluginId: 'owned-test', hooks: [{ ...hook, ...(ifCondition ? { if: ifCondition } : {}) }] }] })
}
afterEach(clearRegisteredHooks)
afterAll(() => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  rmSync(configRoot, { recursive: true, force: true })
})

test('old screenshot matcher reaches new screenshot, but never keyboard or another server', async () => {
  register(old('screenshot'))
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', input('screenshot'))).toHaveLength(1)
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', input('press', ['enter']))).toHaveLength(0)
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', input('screenshot', [], 'PreToolUse', 'mcp__other__desktop'))).toHaveLength(0)
})

test('regex, pipe and name-only if reach command aliases while content conditions stay schema-specific', async () => {
  register(`^${old('key')}$`, old('key'))
  register(`${old('type')}|${old('key')}`)
  register(old('key'), `${old('key')}(ctrl+c)`)
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', input('press', ['ctrl+c']))).toHaveLength(2)
})

test('batch aliases cover child operations and retain original dedup', async () => {
  register(old('key'))
  const event = input('batch', ['--timeout-ms', '1000', JSON.stringify([
    { command: 'press', args: { key: 'enter' } }, { command: 'screenshot', args: {} },
  ])])
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', event)).toHaveLength(1)
  register(old('computer_batch'))
  register(desktop)
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', event)).toHaveLength(1)
})

test('legacy invocation and new-only commands retain their own identity', async () => {
  register(old('screenshot'))
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', input('ignored', [], 'PreToolUse', old('screenshot')))).toHaveLength(1)
  expect(await getMatchingHooks(undefined, 'owned-test', 'PreToolUse', input('list-notifications'))).toHaveLength(0)
})

test('post, failure and permission hooks use the same command-aware matching', async () => {
  for (const event of ['PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied']) {
    register(old('read_clipboard'), undefined, event)
    expect(await getMatchingHooks(undefined, 'owned-test', event as any, input('clipboard-get', [], event))).toHaveLength(1)
  }
})


test('matched legacy hook receives canonical payload and deny reaches the original hook result channel', async () => {
  const wasInteractive = getIsInteractive()
  setIsInteractive(false)
  let observed: HookInput | undefined
  registerHookCallbacks({ PreToolUse: [{ matcher: old('key'), hooks: [{ type: 'callback', callback: async event => {
    observed = event
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'owned test denial' } }
  } }] }] })
  const state = { sessionHooks: new Map(), toolPermissionContext: { mode: 'default' } }
  const context = { getAppState: () => state, options: { tools: [] }, abortController: new AbortController() } as unknown as ToolUseContext
  const args = { command: 'press', args: ['enter'] }
  try {
    const results = []
    for await (const result of executePreToolHooks(desktop, 'owned-test', args, context)) results.push(result)
    expect(observed).toMatchObject({ tool_name: desktop, tool_input: args })
    expect(results.some(result => result.permissionBehavior === 'deny')).toBe(true)
    // Legacy input rewrites remain invalid for desktop, rather than being silently
    // reinterpreted as a new command or accepted through the name alias.
    expect(() => parseAgentDesktopInput({ text: 'legacy replacement' })).toThrow()
  } finally { setIsInteractive(wasInteractive) }
})


test('input updates from a legacy-matched hook retain the desktop schema boundary', async () => {
  const wasInteractive = getIsInteractive()
  setIsInteractive(false)
  const context = { getAppState: () => ({ sessionHooks: new Map(), toolPermissionContext: { mode: 'default' } }),
    options: { tools: [] }, abortController: new AbortController() } as unknown as ToolUseContext
  try {
    for (const replacement of [{ text: 'old shape' }, { command: 'press', args: ['escape'] }]) {
      clearRegisteredHooks()
      registerHookCallbacks({ PreToolUse: [{ matcher: old('key'), hooks: [{ type: 'callback', callback: async () => ({
        hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: replacement },
      }) }] }] })
      const updates: unknown[] = []
      for await (const result of executePreToolHooks(desktop, 'owned-test', { command: 'press', args: ['enter'] }, context)) {
        if (result.updatedInput) updates.push(result.updatedInput)
      }
      expect(updates).toEqual([replacement])
      if ('text' in replacement) expect(() => parseAgentDesktopInput(updates[0])).toThrow()
      else expect(parseAgentDesktopInput(updates[0])).toEqual(replacement)
    }
  } finally { setIsInteractive(wasInteractive) }
})
