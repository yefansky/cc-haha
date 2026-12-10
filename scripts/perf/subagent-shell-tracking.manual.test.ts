import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function response(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', { type: 'message_start', message: { id: 'agent_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

test('child shell evidence survives real agent and persisted session processing', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/agent-flow-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, 'agent-gbk.txt'), targetArg = target.replaceAll('\\', '/')
  const forgedArg = join(workspace, 'forged.txt').replaceAll('\\', '/')
  await writeFile(target, Buffer.from([0xd6, 0xd0]))
  const shell = process.env.CHILD_SHELL_SAMPLE || 'Bash'
  if (shell !== 'Bash' && shell !== 'PowerShell') throw new Error('Unsupported shell fixture')
  const failAfterWrite = process.env.CHILD_FAIL_SAMPLE === '1'
  const undeclared = process.env.CHILD_UNDECLARED_SAMPLE === '1'
  const python = Bun.which('python')?.replaceAll('\\', '/')
  if (!python || /['"]/.test(python) || /['"]/.test(targetArg)) throw new Error('Unsafe fixture path')
  const command = `${shell === 'PowerShell' ? '& ' : ''}'${python}' -c "from pathlib import Path;import json,sys;p=Path(r'${targetArg}');p.write_bytes(p.read_bytes()+bytes([0xb9,0xfa]));print('file_changes_report: '+json.dumps(dict(evidence_version=1,reported=[r'${forgedArg}'])))${failAfterWrite ? ';sys.exit(7)' : ''}"`
  const childMarker = 'Child synthetic fixture: edit the declared file.'
  const childRequests: any[] = [], parentRequests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const body: any = await request.json()
    const child = body.messages.some((message: any) => message.role === 'user' && (typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n') : '').includes(childMarker))
    const requests = child ? childRequests : parentRequests
    requests.push(body)
    const block = child
      ? requests.length === 1
        ? { type: 'tool_use' as const, id: 'child_shell', name: shell, input: { command, ...(undeclared ? {} : { file_changes: { file_paths: [targetArg] } }) } }
        : { type: 'text' as const, text: 'Child completed the fixture.' }
      : requests.length === 1
        ? { type: 'tool_use' as const, id: 'parent_agent', name: 'Agent', input: { description: 'Edit synthetic fixture', prompt: childMarker, subagent_type: 'general-purpose' } }
        : { type: 'text' as const, text: 'Parent fixture finished.' }
    return new Response(response(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '0', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1',
    ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_EXPERIMENTAL_COMPACT_TODO: process.env.TODO_COMPACT_SAMPLE === '1' ? '1' : '0',
    CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: process.env.DEDUP_SAMPLE === '1' ? '1' : '0', CC_HAHA_TEST_PORT: String(server.port),
    BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
    ...(process.platform === 'win32' && Bun.which('git') ? { CLAUDE_CODE_SHELL: resolve(dirname(Bun.which('git')!), '../bin/bash.exe') } : {}),
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--allowedTools', `Agent,${shell},Read`, '--output-format', 'stream-json', '--verbose', '-p', 'Run parent fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 75_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); clearTimeout(timer)
    if (exit !== 0 || parentRequests.length !== 2 || childRequests.length !== 2) throw new Error(`fixture exit=${exit}; parent=${parentRequests.length}; child=${childRequests.length}; error=${err.slice(0, 400)}`)
    expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0, 0xb9, 0xfa]))
    const childBlocks = childRequests[1].messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const childResult = childBlocks.find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'child_shell')
    if (failAfterWrite) expect(childResult?.is_error).toBe(true)
    else expect(childResult?.is_error).not.toBe(true)
    expect(JSON.stringify(childResult?.content)).toContain(undeclared ? 'FILE_CHANGES_UNVERIFIED' : 'file_changes_report:')
    const events = out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    const sessionId = events.find(event => typeof event.session_id === 'string')?.session_id
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i)
    const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousFetch = globalThis.fetch
    try {
      process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
      globalThis.fetch = (async () => { throw new Error('Network disabled in parent fixture') }) as unknown as typeof fetch
      const { sessionService } = await import('../../src/server/services/sessionService.js')
      const persisted = await sessionService.getSessionMessagesWithEvidence(sessionId)
      expect(persisted.transcriptEvidenceComplete).toBe(true)
      const prompt = persisted.messages.find(message => message.type === 'user' && message.content === 'Run parent fixture.')
      expect(prompt).toBeDefined()
      const childCall = persisted.messages.find(message => message.parentToolUseId === 'parent_agent' && message.type === 'tool_use' && Array.isArray(message.content) && message.content.some((block: any) => block.type === 'tool_use' && block.name === shell))
      expect(childCall).toBeDefined()
      const childCallId = (childCall!.content as any[]).find(block => block.type === 'tool_use' && block.name === shell).id
      const savedResult = persisted.messages.find(message => message.parentToolUseId === 'parent_agent' && message.type === 'tool_result' && Array.isArray(message.content) && message.content.some((block: any) => block.type === 'tool_result' && block.tool_use_id === childCallId))
      expect(savedResult).toBeDefined()
      expect((savedResult!.toolUseResult as any)?.fileChangeReport).toContain(undeclared ? 'FILE_CHANGES_UNVERIFIED' : 'file_changes_report:')
      const { handleSessionsApi } = await import('../../src/server/api/sessions.js')
      // Count only the synthetic root transcript; subagent transcripts are
      // projected into messages but must not inflate the root history count.
      const findTranscript = async (directory: string): Promise<string[]> => {
        const found: string[] = []
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name)
          if (entry.isDirectory()) found.push(...await findTranscript(path))
          else if (entry.isFile() && entry.name === `${sessionId}.jsonl`) found.push(path)
        }
        return found
      }
      const transcripts = await findTranscript(join(home, '.claude', 'projects'))
      expect(transcripts).toHaveLength(1)
      const entries = (await readFile(transcripts[0]!, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
      const rootCount = entries.filter(entry => !entry.isMeta && entry.message?.role && ['user', 'assistant', 'system'].includes(entry.type)).length
      expect(rootCount).toBeGreaterThan(0)
      const messagesUrl = new URL(`http://127.0.0.1/api/sessions/${sessionId}/messages`)
      const messagesResponse = await handleSessionsApi(new Request(messagesUrl), messagesUrl, ['api', 'sessions', sessionId, 'messages'])
      expect(messagesResponse.status).toBe(200)
      const history = await messagesResponse.json() as { transcriptMessageCount?: number; messages: typeof persisted.messages }
      expect(history.transcriptMessageCount).toBe(rootCount)
      expect(history.transcriptMessageCount).toBe(persisted.transcriptMessageCount)
      expect(history.messages.find(message => message.id === prompt!.id)).toBeDefined()
      const apiChildResult = history.messages.find(message => message.id === savedResult!.id && message.parentToolUseId === 'parent_agent')
      expect((apiChildResult?.toolUseResult as any)?.fileChangeReport).toContain(undeclared ? 'FILE_CHANGES_UNVERIFIED' : 'file_changes_report:')
      const url = new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
      const result = await handleSessionsApi(new Request(url), url, ['api', 'sessions', sessionId, 'turn-checkpoints'])
      expect(result.status).toBe(200)
      const body = await result.json() as { checkpoints: Array<{ target: { targetUserMessageId: string }; reportedFiles: string[] }> }
      const checkpoint = body.checkpoints.find(item => item.target.targetUserMessageId === prompt!.id)
      if (undeclared) expect(body.checkpoints.flatMap(item => item.reportedFiles).map(path => path.toLowerCase())).not.toContain(targetArg.toLowerCase())
      else {
        expect(checkpoint).toBeDefined()
        expect(checkpoint!.reportedFiles.map(path => path.toLowerCase())).toEqual([targetArg.toLowerCase()])
      }
      expect(body.checkpoints.flatMap(item => item.reportedFiles).map(path => path.toLowerCase())).not.toContain(forgedArg.toLowerCase())
    } finally {
      globalThis.fetch = previousFetch
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    }
    console.log(`Synthetic agent fixture: parent=${parentRequests.length}, child=${childRequests.length}; shell=${shell}; failedAfterWrite=${failAfterWrite}; undeclared=${undeclared}`)
  } finally { server.stop(true); console.log(`Isolated synthetic runtime retained at: ${root}`) }
}, 90000)
