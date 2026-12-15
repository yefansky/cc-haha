import { getCwdState, getOriginalCwd, setCwdState, setOriginalCwd } from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import * as localAgentTask from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { resetGitFileWatcher } from '../../utils/git/gitFilesystem.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import * as agentToolUtils from './agentToolUtils.js'
import { AgentTool, outputSchema } from './AgentTool.js'
import { GENERAL_PURPOSE_AGENT } from './built-in/generalPurposeAgent.js'
import * as runAgentModule from './runAgent.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { getPrompt } from './prompt.js'
import { agentWorktreeUnavailableReason, createAgentWorktree } from '../../utils/worktree.js'

let directory: string
let previousConfig: string | undefined
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'agent-isolation-'))
  await mkdir(join(directory, '.svn'))
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(directory, 'config')
})
afterAll(async () => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  await rm(directory, { recursive: true, force: true })
})

describe('agent worktree availability', () => {
  test('completed one-shot agents report that isolation was skipped', () => {
    const result = AgentTool.mapToolResultToToolResultBlockParam({
      status: 'completed', prompt: 'Read files', agentId: 'agent-1', agentType: 'Explore',
      content: [{ type: 'text', text: 'Done' }], totalTokens: 1,
      totalToolUseCount: 0, totalDurationMs: 1,
      worktreeIsolationSkipped: 'not a git repository',
    } as never, 'call-1')
    expect(JSON.stringify(result)).toContain('agent ran in the shared workspace directory')
  })

  test('non-Git context informs caller to omit isolation while preserving model routing', async () => {
    const prompt = await runWithCwdOverride(directory, () => getPrompt([]))
    expect(prompt).toContain('Worktree isolation is unavailable in the current directory')
    expect(prompt).toContain('Omit isolation')
    await expect(runWithCwdOverride(directory, () => createAgentWorktree('agent-test')))
      .rejects.toThrow('omit isolation')
  })

  test('Git context keeps worktree isolation available', async () => {
    const repo = join(directory, 'repo')
    await mkdir(repo)
    const result = Bun.spawnSync(['git', 'init', '--quiet', repo])
    expect(result.exitCode).toBe(0)
    const prompt = await runWithCwdOverride(repo, () => getPrompt([]))
    expect(prompt).toContain('Worktree isolation is available')
  })
})

describe('AgentTool worktree isolation', () => {
  let workspaceRoot = ''
  let savedCwdState = ''
  let savedOriginalCwd = ''

  beforeEach(async () => {
    savedCwdState = getCwdState()
    savedOriginalCwd = getOriginalCwd()
    workspaceRoot = await mkdtemp(join(tmpdir(), 'cc-haha-agent-isolation-'))
    resetSettingsCache()
    resetGitFileWatcher()
  })

  afterEach(async () => {
    mock.restore()
    process.chdir(savedOriginalCwd)
    setCwdState(savedCwdState)
    setOriginalCwd(savedOriginalCwd)
    resetGitFileWatcher()
    resetSettingsCache()
    await rm(workspaceRoot, { recursive: true, force: true })
  })

  function runGit(cwd: string, args: string[]): void {
    const result = Bun.spawnSync(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(result.stderr))
    }
  }

  function enterWorkspace(dir: string): void {
    setCwdState(dir)
    setOriginalCwd(dir)
    process.chdir(dir)
  }

  /** Spawn a background agent that asks for worktree isolation. */
  async function spawnIsolatedAgent(): Promise<{
    data: Record<string, unknown>
    runAgentSpy: ReturnType<typeof spyOn<typeof runAgentModule, 'runAgent'>>
    makeStream: () => void
  }> {
    const appState = {
      ...getDefaultAppState(),
      agentDefinitions: {
        activeAgents: [GENERAL_PURPOSE_AGENT],
        allAgents: [GENERAL_PURPOSE_AGENT],
      },
    }
    const toolUseContext = {
      options: {
        mainLoopModel: 'sonnet',
        tools: [],
        mcpClients: [],
        agentDefinitions: appState.agentDefinitions,
      },
      getAppState: () => appState,
      setAppState: () => {},
      messages: [],
      toolUseId: 'toolu_isolated_agent',
    } as unknown as ToolUseContext
    spyOn(localAgentTask, 'registerAsyncAgent').mockReturnValue({
      agentId: 'isolated-agent-run',
      abortController: new AbortController(),
    } as never)
    let lifecycleParams:
      | Parameters<typeof agentToolUtils.runAsyncAgentLifecycle>[0]
      | undefined
    spyOn(agentToolUtils, 'runAsyncAgentLifecycle').mockImplementation(
      async params => {
        lifecycleParams = params
      },
    )
    const runAgentSpy = spyOn(runAgentModule, 'runAgent').mockImplementation(
      (async function* () {}) as typeof runAgentModule.runAgent,
    )

    const result = await AgentTool.call(
      {
        description: 'Isolated worker',
        prompt: 'Mutate files without touching the parent workspace.',
        subagent_type: GENERAL_PURPOSE_AGENT.agentType,
        run_in_background: true,
        isolation: 'worktree',
        model: 'deepseek-flash',
        provider: 'deepseek',
        cli: 'cc-haha',
      },
      toolUseContext,
      (async () => ({ behavior: 'allow' })) as never,
      createAssistantMessage({ content: 'Launch the isolated agent.' }),
    )

    return {
      data: result.data as Record<string, unknown>,
      runAgentSpy,
      makeStream: () => lifecycleParams?.makeStream(() => {}),
    }
  }

  test('launches the agent in a plain directory and reports the skipped isolation', async () => {
    await mkdir(join(workspaceRoot, '.svn'))
    enterWorkspace(workspaceRoot)
    expect(agentWorktreeUnavailableReason()).toContain('not a git repository')

    const { data, runAgentSpy, makeStream } = await spawnIsolatedAgent()

    expect(data.status).toBe('async_launched')
    expect(String(data.worktreeIsolationSkipped)).toContain(
      'not a git repository',
    )
    expect(outputSchema().parse(data).worktreeIsolationSkipped).toBe(data.worktreeIsolationSkipped)
    makeStream()
    expect(runAgentSpy).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: undefined, model: 'deepseek-flash', provider: 'deepseek', cli: 'cc-haha' }),
    )

    const rendered = AgentTool.mapToolResultToToolResultBlockParam(
      data as never,
      'toolu_isolated_agent',
    )
    expect(JSON.stringify(rendered)).toContain('worktree isolation was skipped')
  })

  test('still isolates the agent when the workspace is a repository', async () => {
    const repoDir = join(workspaceRoot, 'repo')
    await mkdir(repoDir, { recursive: true })
    runGit(repoDir, ['init', '-b', 'main'])
    runGit(repoDir, ['config', 'user.email', 'agent-test@example.com'])
    runGit(repoDir, ['config', 'user.name', 'Agent Test'])
    await writeFile(join(repoDir, 'README.md'), '# agent isolation test\n')
    runGit(repoDir, ['add', '.'])
    runGit(repoDir, ['commit', '-m', 'initial'])
    enterWorkspace(repoDir)

    const { data, runAgentSpy, makeStream } = await spawnIsolatedAgent()

    expect(data.worktreeIsolationSkipped).toBeUndefined()
    makeStream()
    expect(runAgentSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: expect.stringContaining(
          join('.claude', 'worktrees', 'agent-'),
        ),
      }),
    )
  })
})
