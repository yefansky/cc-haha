import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Exercise the production discovery path outside NODE_ENV=test, where skill
// attachments are deliberately suppressed. All state belongs to this child.
const discoveryScript = String.raw`
import { strict as assert } from 'node:assert'
import { mkdir, writeFile } from 'node:fs/promises'
const root = process.env.OWN_SOURCE_ROOT
const cwd = process.env.OWN_WORKSPACE
let networkCalls = 0
globalThis.fetch = async () => { networkCalls++; throw Error('network forbidden') }
const { setCwdState, setOriginalCwd } = await import(root + '/src/bootstrap/state.ts')
setCwdState(cwd)
setOriginalCwd(cwd)
const { enableConfigs } = await import(root + '/src/utils/config.ts')
enableConfigs()
const { initBundledSkills } = await import(root + '/src/skills/bundled/index.ts')
const { registerBundledSkill, getBundledSkills } = await import(root + '/src/skills/bundledSkills.ts')
const { getCommands, getSkillToolCommands } = await import(root + '/src/commands.ts')
const { getAttachments } = await import(root + '/src/utils/attachments.ts')
const { normalizeAttachmentForAPI, createAssistantMessage } = await import(root + '/src/utils/messages.ts')
const { SkillTool } = await import(root + '/src/tools/SkillTool/SkillTool.ts')
const { getEmptyToolPermissionContext } = await import(root + '/src/Tool.ts')
const { MCPTool } = await import(root + '/src/tools/MCPTool/MCPTool.ts')
const { hasPermissionsToUseTool } = await import(root + '/src/utils/permissions/permissions.ts')
const { getComputerUseMCPToolOverrides } = await import(root + '/src/utils/computerUse/wrapper.tsx')
const { buildUnifiedComputerUseTools, isUnifiedToolName, parseUnifiedToolInput } = await import(root + '/src/utils/computerUse/unifiedProtocol.ts')
const config = process.env.CLAUDE_CONFIG_DIR + '/cc-haha/computer-use-config.json'
await mkdir(process.env.CLAUDE_CONFIG_DIR + '/cc-haha', { recursive: true })
const save = enabled => writeFile(config, JSON.stringify({ enabled, authorizedApps: [], grantFlags: {} }))
await save(false)
initBundledSkills({ computerUseEnabledForSession: process.env.OWN_SESSION_ENABLED === '1' })
if (process.env.OWN_PLATFORM) Object.defineProperty(process, 'platform', { value: process.env.OWN_PLATFORM, configurable: true })
registerBundledSkill({ name: 'stable-control', description: 'Stable control skill', async getPromptForCommand() { return [{ type: 'text', text: 'stable' }] } })
let state = { mcp: { commands: [], clients: [], tools: [] }, tasks: {}, todos: {}, toolPermissionContext: getEmptyToolPermissionContext() }
const context = {
  agentId: 'computer-use-discovery', messages: [], readFileState: new Map(),
  abortController: new AbortController(), dynamicSkillDirTriggers: new Set(),
  getAppState: () => state, setAppState: update => { state = update(state) },
  setResponseLength() {},
  options: { tools: [SkillTool], commands: [], mainLoopModel: 'claude-sonnet-4-6', mcpClients: [], agentDefinitions: { activeAgents: [], allAgents: [] } },
}
const names = async () => (await getSkillToolCommands(cwd)).map(command => command.name)
const listing = async () => {
  const attachments = (await getAttachments(null, context, null, [], [])).filter(item => item.type === 'skill_listing')
  return attachments.flatMap(item => normalizeAttachmentForAPI(item)).map(item => JSON.stringify(item.message.content)).join('\n')
}
assert.equal((await names()).includes('computer-use'), false)
assert.match(await listing(), /stable-control/)
assert.equal(await listing(), '')
await save(true)
const expected = process.platform === 'win32' && process.env.OWN_SESSION_ENABLED === '1'
assert.equal((await names()).includes('computer-use'), expected, 'newly enabled skill must pass the model-facing memo boundary')
const first = await listing()
if (!expected) {
  assert.doesNotMatch(first, /computer-use/)
  assert.equal((await SkillTool.validateInput({ skill: 'computer-use' }, context)).result, false)
  console.log(JSON.stringify({ platform: process.platform, enabledForSession: false, absent: true, networkCalls }))
  process.exit(0)
}
assert.match(first, /computer-use/)
assert.match(first, /system-reminder/)
assert.doesNotMatch(first, /stable-control/)
assert.equal(await listing(), '')
const command = (await getCommands(cwd)).find(item => item.name === 'computer-use')
assert.deepEqual(command.allowedTools, [])
assert.equal(command.source, 'bundled')
assert.equal((await SkillTool.validateInput({ skill: 'computer-use' }, context)).result, true)
const beforePermission = JSON.stringify(state.toolPermissionContext)
const otherMcp = { ...MCPTool, name: 'mcp__unrelated-service__action', mcpInfo: { serverName: 'unrelated-service', toolName: 'action' } }
assert.equal((await hasPermissionsToUseTool(otherMcp, {}, context, {}, 'before-skill')).behavior, 'ask')
const permission = await SkillTool.checkPermissions({ skill: 'computer-use' }, context)
assert.equal(permission.behavior, 'allow')
const parent = createAssistantMessage({ content: [{ type: 'tool_use', id: 'skill-call', name: 'Skill', input: { skill: 'computer-use' } }] })
const result = await SkillTool.call({ skill: 'computer-use', args: 'Type only into an owned fixture' }, context, async () => { throw Error('no action authorization expected') }, parent)
const expanded = JSON.stringify(result.newMessages)
assert.match(expanded, /observation_id/)
assert.match(expanded, /Type only into an owned fixture/)
assert.doesNotMatch(expanded, /mcp__computer-use__desktop/)
assert.match(expanded, /at most 2 recovery attempts/)
assert.match(expanded, /10 seconds and a 500 ms observation interval/)
assert.match(expanded, /Native condition wait already polls internally every 100 ms/)
assert.match(expanded, /activate or restore the target once/)
assert.match(expanded, /unknown.*inspect current state before choosing whether an alternate route or bounded retry is safe/)
assert.match(expanded, /Do not require a screenshot, process launch, app permission or authorization prompt for every action/)
const body = result.newMessages.filter(message => message.type === 'user' && Array.isArray(message.message.content))
  .flatMap(message => message.message.content).filter(block => block.type === 'text').map(block => block.text)
  .find(text => text.startsWith('# Windows computer use'))
assert.ok(body, 'rules must come from the real SkillTool.call message')
const fence = String.fromCharCode(96).repeat(3)
const examples = body.split(fence + 'json').slice(1).map(part => JSON.parse(part.split(fence)[0].trim()))
assert.deepEqual([...new Set(examples.map(example => example.tool))].sort(), buildUnifiedComputerUseTools().map(tool => tool.name).sort())
for (const example of examples) {
  assert.ok(isUnifiedToolName(example.tool))
  parseUnifiedToolInput(example.tool, example.input)
}
if (process.env.OWN_RULES_EXPORT) await writeFile(process.env.OWN_RULES_EXPORT, body)
const modifiedContext = result.contextModifier(context)
assert.equal(JSON.stringify(modifiedContext.getAppState().toolPermissionContext), beforePermission, 'loading the skill must not add allow rules')
assert.equal((await hasPermissionsToUseTool(otherMcp, {}, modifiedContext, {}, 'after-skill')).behavior, 'ask')
await save(false)
assert.equal((await names()).includes('computer-use'), false)
assert.doesNotMatch(await listing(), /computer-use|stable-control/)
assert.equal((await SkillTool.validateInput({ skill: 'computer-use' }, context)).result, false)
await assert.rejects(() => SkillTool.call({ skill: 'computer-use' }, context, async () => {}, parent), /Unknown command/)
await save(true)
assert.equal((await names()).includes('computer-use'), true)
const reopened = await listing()
assert.match(reopened, /computer-use/, 'reopening must cross sentSkillNames, not only the command registry')
assert.doesNotMatch(reopened, /stable-control/)
assert.equal(await listing(), '')
process.env.CLAUDE_COMPUTER_USE_ENABLED = '0'
assert.equal((await names()).includes('computer-use'), false)
await listing()
delete process.env.CLAUDE_COMPUTER_USE_ENABLED
assert.match(await listing(), /computer-use/)
await writeFile(config, '{invalid')
assert.equal((await names()).includes('computer-use'), false)
await listing()
await save(true)
assert.match(await listing(), /computer-use/)
state.toolPermissionContext.alwaysDenyRules = { session: ['Skill(computer-use)'] }
assert.equal((await SkillTool.checkPermissions({ skill: 'computer-use' }, context)).behavior, 'deny')
assert.equal((await hasPermissionsToUseTool(SkillTool, { skill: 'computer-use' }, context, {}, 'skill-denied')).behavior, 'deny')
state.toolPermissionContext.alwaysDenyRules = {}
state.toolPermissionContext.alwaysAskRules = { session: ['Skill'] }
assert.equal((await hasPermissionsToUseTool(SkillTool, { skill: 'computer-use' }, context, {}, 'skill-asked')).behavior, 'ask')
// Permission checks only: never invoke this desktop tool or launch its backend.
const cuTool = { ...MCPTool, name: 'mcp__computer-use__computer_key', mcpInfo: { serverName: 'computer-use', toolName: 'computer_key' }, ...getComputerUseMCPToolOverrides('computer_key') }
state.toolPermissionContext.alwaysAskRules = {}
state.toolPermissionContext.alwaysDenyRules = { session: ['mcp__computer-use__computer_key'] }
assert.equal((await hasPermissionsToUseTool(cuTool, { keys: 'Return' }, context, {}, 'cu-denied')).behavior, 'deny')
state.toolPermissionContext.alwaysDenyRules = {}
state.toolPermissionContext.alwaysAskRules = { session: ['mcp__computer-use__computer_key'] }
assert.equal((await hasPermissionsToUseTool(cuTool, { keys: 'Return' }, context, {}, 'cu-asked')).behavior, 'ask')
assert.equal(networkCalls, 0)
console.log(JSON.stringify({ platform: process.platform, enabledForSession: true, discovered: true, reopened: true, bodyLoaded: true, allowRulesAdded: false, explicitDeny: true, wholeToolAsk: true, cuAsk: true, cuDeny: true, stableControlRepeated: false, networkCalls }))
`

const cliScript = String.raw`
import { mock } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
const root = process.env.OWN_SOURCE_ROOT
globalThis.fetch = async () => { throw Error('network forbidden') }
await mkdir(process.env.CLAUDE_CONFIG_DIR + '/cc-haha', { recursive: true })
await writeFile(process.env.CLAUDE_CONFIG_DIR + '/cc-haha/computer-use-config.json', JSON.stringify({ enabled: true }))
const { initBundledSkills: initialize } = await import(root + '/src/skills/bundled/index.ts')
const { getBundledSkills } = await import(root + '/src/skills/bundledSkills.ts')
// Stop after the real CLI has decided enablement and registered real skills;
// later startup would connect desktop tools, which this test must never do.
mock.module(root + '/src/skills/bundled/index.ts', () => ({ initBundledSkills(options) {
  initialize(options)
  const skill = getBundledSkills().find(command => command.name === 'computer-use')
  console.log(JSON.stringify({ configured: options.computerUseEnabledForSession, visible: skill.isEnabled() }))
  process.exit(0)
} }))
process.argv = [process.execPath, root + '/src/main.tsx', '--print', '--init-only', '--bare', ...(process.env.OWN_NO_COMPUTER_USE === '1' ? ['--no-computer-use'] : [])]
const { main } = await import(root + '/src/main.tsx')
await main()
`

async function runIsolated(script: string, variables: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'computer-use-skill-'))
  const root = resolve(import.meta.dir, '../../..')
  const workspace = join(directory, 'workspace')
  await mkdir(join(workspace, '.git'), { recursive: true })
  const env: Record<string, string> = {
    OWN_SOURCE_ROOT: root,
    OWN_WORKSPACE: workspace,
    NODE_ENV: 'development',
    HOME: join(directory, 'home'),
    USERPROFILE: join(directory, 'home'),
    CLAUDE_CONFIG_DIR: join(directory, 'config'),
    TEMP: directory, TMP: directory, TMPDIR: directory,
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_LOCAL_SKIP_REMOTE_PREFETCH: '1',
    CLAUDE_CODE_LOCAL_RECOVERY: '1',
    CALLER_DIR: workspace,
    OWN_RULES_EXPORT: process.env.CC_HAHA_COMPUTER_USE_RULES_EXPORT ?? '',
    ...variables,
  }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key]!
  }
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--preload', join(root, 'preload.ts'), '-e', script], {
      cwd: root, env, stdout: 'pipe', stderr: 'pipe', windowsHide: true,
    })
    const timer = setTimeout(() => child.kill(), 20_000)
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]).finally(() => clearTimeout(timer))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    return JSON.parse(stdout)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('enabled computer use reaches model discovery, reopens, and loads rules without adding permissions', async () => {
  const result = await runIsolated(discoveryScript, { OWN_SESSION_ENABLED: '1' })
  if (process.platform !== 'win32') expect(result.absent).toBe(true)
  else expect(result).toMatchObject({ discovered: true, reopened: true, bodyLoaded: true, allowRulesAdded: false, explicitDeny: true, wholeToolAsk: true, cuAsk: true, cuDeny: true, stableControlRepeated: false, networkCalls: 0 })
}, 30_000)

test('a session without computer use does not discover or invoke its skill', async () => {
  expect(await runIsolated(discoveryScript)).toMatchObject({ absent: true, networkCalls: 0 })
}, 30_000)

test('macOS does not discover or invoke the Windows skill', async () => {
  expect(await runIsolated(discoveryScript, { OWN_SESSION_ENABLED: '1', OWN_PLATFORM: 'darwin' }))
    .toMatchObject({ platform: 'darwin', absent: true, networkCalls: 0 })
}, 30_000)

test.skipIf(process.platform !== 'win32')('the real CLI passes --no-computer-use into bundled discovery', async () => {
  expect(await runIsolated(cliScript, { OWN_NO_COMPUTER_USE: '1' })).toEqual({ configured: false, visible: false })
  expect(await runIsolated(cliScript)).toEqual({ configured: true, visible: true })
}, 50_000)
