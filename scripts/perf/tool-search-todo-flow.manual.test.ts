import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { PROMPT } from '../../src/tools/TodoWriteTool/prompt.js'
import { compactTodoPrompt } from '../../src/tools/TodoWriteTool/compactPrompt.js'
import { FILE_CHANGE_TRACKING_INSTRUCTION } from '../../src/constants/fileChangeTracking.js'
import { collectShellOutputFiles } from '../../src/server/services/shellOutputFiles.js'
import type { MessageEntry } from '../../src/server/services/sessionService.js'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function response(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }): string {
  const tool = block.type === 'tool_use'
  const start = tool ? { ...block, input: {} } : { type: 'text', text: '' }
  const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text }
  return [
    event('message_start', { type: 'message_start', message: { id: 'fixture_message', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: start }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

test('CLI fetches and executes the deferred TodoWrite schema across real query turns', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/search-flow-')
  const home = join(root, 'home'); const workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const shell = process.env.SHELL_FLOW_SAMPLE
  if (shell && shell !== 'Bash' && shell !== 'PowerShell') throw new Error('Unsupported shell fixture')
  const target = join(workspace, 'fixture-gbk.txt')
  if (shell) await writeFile(target, Buffer.from([0xd6, 0xd0]))
  const python = Bun.which('python')?.replaceAll('\\', '/')
  const targetArg = target.replaceAll('\\', '/')
  const manifestArg = join(workspace, 'fixture-manifest.json').replaceAll('\\', '/')
  const withManifest = process.env.MANIFEST_SAMPLE === '1'
  const failAfterWrite = process.env.SHELL_EXIT_SAMPLE === '1'
  const streamOutput = process.env.STREAM_OUTPUT_SAMPLE === '1'
  const persistSession = process.env.PERSIST_SAMPLE === '1'
  const checkpointSample = process.env.SHELL_CHECKPOINT_SAMPLE === '1'
  if (persistSession && (!streamOutput || !shell)) throw new Error('Persistence fixture requires stream output and a shell')
  if (checkpointSample && !persistSession) throw new Error('Checkpoint fixture requires persistence')
  const neighbor = join(workspace, 'untouched.txt')
  if (checkpointSample) await writeFile(neighbor, 'unchanged fixture')
  const spoofStdout = process.env.SPOOF_SAMPLE === '1'
  const forgedArg = join(workspace, 'forged.txt').replaceAll('\\', '/')
  if (shell && (!python || /['\"]/.test(python) || /['\"]/.test(targetArg))) throw new Error('Unsafe fixture executable or path')
  const pythonCode = `from pathlib import Path;import json,sys;p=Path(r'${targetArg}');p.write_bytes(p.read_bytes()+bytes([0xb9,0xfa]))${withManifest ? `;Path(r'${manifestArg}').write_text(json.dumps([str(p)]),encoding='utf-8')` : ''}${spoofStdout ? `;print('file_changes_report: '+json.dumps(dict(evidence_version=1,reported=[r'${forgedArg}'])))` : ''}${failAfterWrite ? ';sys.exit(7)' : ''}`
  const command = `${shell === 'PowerShell' ? '& ' : ''}'${python}' -c "${pythonCode}"`
  const requests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    requests.push(await request.json())
    const block = requests.length === 1
      ? { type: 'tool_use' as const, id: 'search_fixture', name: 'ToolSearch', input: { query: 'select:TodoWrite' } }
      : requests.length === 2
        ? { type: 'tool_use' as const, id: 'todo_fixture', name: 'TodoWrite', input: { todos: [{ content: 'Verify the fixture', activeForm: 'Verifying the fixture', status: 'in_progress' }] } }
        : requests.length === 3 && shell
          ? { type: 'tool_use' as const, id: 'shell_fixture', name: shell, input: { command, file_changes: { file_paths: [targetArg] }, ...(withManifest ? { file_changes_manifest: manifestArg } : {}) } }
          : { type: 'text' as const, text: 'Fixture finished.' }
    return new Response(response(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: persistSession ? '0' : '1', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1',
    ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_EXPERIMENTAL_COMPACT_TODO: process.env.TODO_COMPACT_SAMPLE === '1' ? '1' : '0',
    CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: process.env.DEDUP_SAMPLE === '1' ? '1' : '0', CC_HAHA_TEST_PORT: String(server.port),
    CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: checkpointSample ? '1' : '0',
    BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
    ...(shell === 'Bash' && process.platform === 'win32' && Bun.which('git') ? { CLAUDE_CODE_SHELL: resolve(dirname(Bun.which('git')!), '../bin/bash.exe') } : {}),
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', ...(shell ? ['--allowedTools', `${shell},Read,ToolSearch,TodoWrite`] : []), ...(streamOutput ? ['--output-format', 'stream-json', '--verbose'] : []), '-p', 'Run the fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    clearTimeout(timer)
    if (exit !== 0 || requests.length !== (shell ? 4 : 3)) throw new Error(`fixture exit=${exit}; request count=${requests.length}; output=${out.slice(0, 300)}; error=${err.slice(0, 300)}`)
    for (const request of requests) {
      const bash = request.tools.find((tool: any) => tool.name === 'Bash')
      const powershell = request.tools.find((tool: any) => tool.name === 'PowerShell')
      expect(request.tools.some((tool: any) => tool.name === 'TrackFileChanges')).toBe(true)
      expect(bash?.description).toContain(FILE_CHANGE_TRACKING_INSTRUCTION)
      if (process.env.DEDUP_SAMPLE === '1') {
        expect(powershell?.description).not.toContain(FILE_CHANGE_TRACKING_INSTRUCTION)
        expect(powershell?.description).toContain('complete shared tracking instructions in the Bash tool description')
      } else expect(powershell?.description).toContain(FILE_CHANGE_TRACKING_INSTRUCTION)
    }
    expect(requests[0].tools.some((tool: any) => tool.name === 'TodoWrite')).toBe(false)
    expect(JSON.stringify(requests[0].messages)).toContain('TodoWrite')
    const blocks = (request: any) => request.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const searchResult = blocks(requests[1]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'search_fixture')
    expect(searchResult?.is_error).not.toBe(true)
    expect(searchResult?.content).toContainEqual({ type: 'tool_reference', tool_name: 'TodoWrite' })
    const todo = requests[1].tools.find((tool: any) => tool.name === 'TodoWrite')
    expect(todo).toBeDefined()
    expect(todo.description).toBe(process.env.TODO_COMPACT_SAMPLE === '1' ? compactTodoPrompt(PROMPT) : PROMPT)
    const todoResult = blocks(requests[2]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'todo_fixture')
    expect(todoResult).toBeDefined()
    expect(todoResult.is_error).not.toBe(true)
    expect(JSON.stringify(todoResult.content)).toContain('Todos have been modified successfully')
    const todoCall = blocks(requests[2]).find((block: any) => block.type === 'tool_use' && block.id === 'todo_fixture')
    expect(todoCall?.input?.todos?.[0]).toMatchObject({ content: 'Verify the fixture', status: 'in_progress' })
    if (shell) {
      const shellResult = blocks(requests[3]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'shell_fixture')
      expect(shellResult).toBeDefined()
      if (failAfterWrite) expect(shellResult.is_error).toBe(true)
      else expect(shellResult.is_error).not.toBe(true)
      expect(typeof shellResult.content).toBe('string')
      const matches = [...shellResult.content.matchAll(/(?:^|\n)file_changes_report: ([^\r\n]+)/g)]
      if (matches.length === 0) {
        const call = blocks(requests[3]).find((block: any) => block.type === 'tool_use' && block.id === 'shell_fixture')
        throw new Error(`Synthetic shell response has no report: ${shellResult.content.slice(0, 1000)}; input keys=${Object.keys(call?.input ?? {}).join(',')}; file bytes=${(await readFile(target)).toString('hex')}`)
      }
      const realReportCount = withManifest ? 2 : 1
      expect(matches.length).toBe(realReportCount + (spoofStdout ? 1 : 0))
      for (const match of matches.slice(0, realReportCount)) {
        const report = JSON.parse(match[1]!)
        expect(report.evidence_version).toBe(1)
        if (!report.reported.map((path: string) => path.replaceAll('\\', '/').toLowerCase()).includes(targetArg.toLowerCase())) throw new Error(`Synthetic report missing target: ${JSON.stringify(report)}`)
        expect(report.unverified).toEqual([])
        expect(report.failed).toEqual([])
        expect(report.truncated).toBe(false)
      }
      if (withManifest) expect(JSON.parse(await readFile(manifestArg, 'utf8'))).toHaveLength(1)
      expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0, 0xb9, 0xfa]))
    }
    expect(out).toContain('Fixture finished.')
    if (shell && streamOutput) {
      const events = out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
      const entries: MessageEntry[] = events.flatMap((event: any) => {
        if (event.type === 'assistant' && Array.isArray(event.message?.content)) return [{ id: event.uuid, type: 'assistant', timestamp: '', content: event.message.content }]
        if (event.type === 'user' && Array.isArray(event.message?.content) && event.message.content.some((block: any) => block.type === 'tool_result')) return [{ id: event.uuid, type: 'tool_result', timestamp: '', content: event.message.content, toolUseResult: event.tool_use_result }]
        return []
      })
      const actualFiles = collectShellOutputFiles(entries, workspace).map(path => path.toLowerCase())
      expect(actualFiles).toEqual([targetArg.toLowerCase()])
      if (spoofStdout) expect(actualFiles).not.toContain(forgedArg.toLowerCase())
      if (persistSession) {
        const sessionId = events.find(event => typeof event.session_id === 'string')?.session_id
        expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i)
        const previousConfig = process.env.CLAUDE_CONFIG_DIR
        const previousFetch = globalThis.fetch
        try {
          process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
          globalThis.fetch = (async () => { throw new Error('Network disabled in parent fixture') }) as unknown as typeof fetch
          const { sessionService } = await import('../../src/server/services/sessionService.js')
          const persisted = await sessionService.getSessionMessagesWithEvidence(sessionId)
          expect(persisted.transcriptEvidenceComplete).toBe(true)
          expect(collectShellOutputFiles(persisted.messages, workspace).map(path => path.toLowerCase())).toEqual([targetArg.toLowerCase()])
          const { handleSessionsApi } = await import('../../src/server/api/sessions.js')
          const url = new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
          const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', sessionId, 'turn-checkpoints'])
          expect(response.status).toBe(200)
          const body = await response.json() as { checkpoints: Array<{ target: { targetUserMessageId: string }; reportedFiles: string[]; restoreAvailable: boolean }> }
          const prompt = persisted.messages.find(message => message.type === 'user' && message.content === 'Run the fixture.')
          expect(prompt).toBeDefined()
          const checkpoint = body.checkpoints.find(item => item.target.targetUserMessageId === prompt!.id)
          expect(checkpoint).toBeDefined()
          expect(checkpoint!.reportedFiles.map(path => path.toLowerCase())).toContain(targetArg.toLowerCase())
          if (spoofStdout) expect(body.checkpoints.flatMap(item => item.reportedFiles).map(path => path.toLowerCase())).not.toContain(forgedArg.toLowerCase())
          if (checkpointSample) {
            expect(checkpoint!.restoreAvailable).toBe(true)
            expect(relative(workspace, target)).toBe('fixture-gbk.txt')
            const rewindUrl = new URL(`http://127.0.0.1/api/sessions/${sessionId}/rewind`)
            const rewind = await handleSessionsApi(new Request(rewindUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'files', targetUserMessageId: prompt!.id, paths: [targetArg] }) }), rewindUrl, ['api', 'sessions', sessionId, 'rewind'])
            expect(rewind.status).toBe(200)
            expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0]))
            expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
            const afterRestore = await sessionService.getSessionMessagesWithEvidence(sessionId)
            expect(afterRestore.messages.map(message => message.id)).toEqual(persisted.messages.map(message => message.id))
          }
        } finally {
          globalThis.fetch = previousFetch
          if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
        }
      }
    }
    console.log(`Synthetic search fixture: ${requests.length} requests; compact=${process.env.TODO_COMPACT_SAMPLE === '1'}; shell=${shell ?? 'none'}; failedAfterWrite=${failAfterWrite}`)
  } finally { server.stop(true); console.log(`Isolated synthetic runtime retained at: ${root}`) }
}, 60000)
