import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function response(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', { type: 'message_start', message: { id: 'background_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}
const deferred = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Synthetic fixture deadline exceeded')), ms) })]) }
  finally { if (timer) clearTimeout(timer) }
}

test('background child file evidence and snapshot-enabled diagnostic baseline', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/background-agent-flow-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, 'background-gbk.txt'), targetArg = target.replaceAll('\\', '/')
  const forgedArg = join(workspace, 'forged.txt').replaceAll('\\', '/')
  await writeFile(target, Buffer.from([0xd6, 0xd0]))
  const neighbor = join(workspace, 'neighbor.txt')
  await writeFile(neighbor, 'unchanged fixture')
  const python = Bun.which('python')?.replaceAll('\\', '/')
  if (!python || /['"]/.test(python) || /['"]/.test(targetArg)) throw new Error('Unsafe fixture path')
  const shell = process.env.CHILD_SHELL_SAMPLE || 'Bash'
  if (shell !== 'Bash' && shell !== 'PowerShell') throw new Error('Unsupported shell fixture')
  const failAfterWrite = process.env.CHILD_FAIL_SAMPLE === '1'
  const undeclared = process.env.CHILD_UNDECLARED_SAMPLE === '1'
  // Diagnostic baseline: snapshot-enabled child registration is currently blocked.
  const snapshotBlockedSample = process.env.CHILD_CHECKPOINT_SAMPLE === '1'
  if (snapshotBlockedSample && (undeclared || failAfterWrite)) throw new Error('Snapshot diagnostic requires a declared, successful command')
  const command = `${shell === 'PowerShell' ? '& ' : ''}'${python}' -c "from pathlib import Path;import json,sys;p=Path(r'${targetArg}');p.write_bytes(p.read_bytes()+bytes([0xb9,0xfa]));print('file_changes_report: '+json.dumps(dict(evidence_version=1,reported=[r'${forgedArg}'])))${failAfterWrite ? ';sys.exit(7)' : ''}"`
  const childMarker = 'Background synthetic fixture: edit the declared file.'
  const childArrived = deferred(), parentArrived = deferred(), allowChild = deferred(), allowParent = deferred()
  const childRequests: any[] = [], parentRequests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const body: any = await request.json()
    const child = body.messages.some((message: any) => message.role === 'user' && (typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n') : '').includes(childMarker))
    const requests = child ? childRequests : parentRequests
    requests.push(body)
    let block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }
    if (child && requests.length === 1) {
      childArrived.release(); await allowChild.promise
      block = { type: 'tool_use', id: 'child_shell', name: shell, input: { command, ...(undeclared ? {} : { file_changes: { file_paths: [targetArg] } }) } }
    } else if (child) block = { type: 'text', text: 'Background child completed.' }
    else if (requests.length === 1) block = { type: 'tool_use', id: 'parent_agent', name: 'Agent', input: { description: 'Edit background fixture', prompt: childMarker, subagent_type: 'general-purpose', run_in_background: true } }
    else { parentArrived.release(); await allowParent.promise; block = { type: 'text', text: 'Parent fixture finished.' } }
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
    CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: process.env.CHILD_CHECKPOINT_SAMPLE === '1' ? '1' : '0',
    CC_HAHA_EXPERIMENTAL_COMPACT_TODO: process.env.TODO_COMPACT_SAMPLE === '1' ? '1' : '0',
    CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: process.env.DEDUP_SAMPLE === '1' ? '1' : '0', CC_HAHA_TEST_PORT: String(server.port),
    BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
    ...(process.platform === 'win32' && Bun.which('git') ? { CLAUDE_CODE_SHELL: resolve(dirname(Bun.which('git')!), '../bin/bash.exe') } : {}),
  })
  const sessionId = randomUUID(), previousConfig = process.env.CLAUDE_CONFIG_DIR, previousFetch = globalThis.fetch
  let childProcess: ReturnType<typeof Bun.spawn> | undefined
  try {
    childProcess = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--session-id', sessionId, '--allowedTools', `Agent,${shell},Read`, '--output-format', 'stream-json', '--verbose', '-p', 'Run background parent fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const stdout = new Response(childProcess.stdout).text(), stderr = new Response(childProcess.stderr).text()
    await within(Promise.all([childArrived.promise, parentArrived.promise]), 30_000)
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
    globalThis.fetch = (async () => { throw new Error('Network disabled in parent fixture') }) as unknown as typeof fetch
    const { sessionService } = await import('../../src/server/services/sessionService.js')
    const { handleSessionsApi } = await import('../../src/server/api/sessions.js')
    const checkpoints = async () => {
      const url = new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
      const result = await handleSessionsApi(new Request(url), url, ['api', 'sessions', sessionId, 'turn-checkpoints'])
      if (result.status !== 200) return undefined
      return await result.json() as { checkpoints: Array<{ target: { targetUserMessageId: string }; reportedFiles: string[] }> }
    }
    let before: Awaited<ReturnType<typeof checkpoints>>
    for (let i = 0; i < 100 && !before; i++) { before = await checkpoints(); if (!before) await Bun.sleep(50) }
    expect(before).toBeDefined()
    expect(before!.checkpoints.flatMap(item => item.reportedFiles).map(path => path.toLowerCase())).not.toContain(targetArg.toLowerCase())
    expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0]))
    allowChild.release()
    let after: Awaited<ReturnType<typeof checkpoints>>
    let persisted: Awaited<ReturnType<typeof sessionService.getSessionMessagesWithEvidence>> | undefined
    for (let i = 0; i < 300; i++) {
      after = await checkpoints()
      persisted = await sessionService.getSessionMessagesWithEvidence(sessionId)
      const childEvidence = persisted.messages.some(message => message.parentToolUseId === 'parent_agent' && message.type === 'tool_result' && (snapshotBlockedSample ? JSON.stringify(message.content).includes('No active file-history snapshot') : typeof (message.toolUseResult as any)?.fileChangeReport === 'string' && (message.toolUseResult as any).fileChangeReport.includes(undeclared ? 'FILE_CHANGES_UNVERIFIED' : 'file_changes_report:')))
      const listed = after?.checkpoints.some(item => item.reportedFiles.some(path => path.toLowerCase() === targetArg.toLowerCase()))
      if (childEvidence && (snapshotBlockedSample || undeclared || listed)) break
      await Bun.sleep(50)
    }
    expect(persisted).toBeDefined()
    const prompt = persisted!.messages.find(message => message.type === 'user' && message.content === 'Run background parent fixture.')
    expect(prompt).toBeDefined()
    expect(persisted!.messages.some(message => message.parentToolUseId === 'parent_agent' && message.type === 'tool_result' && (snapshotBlockedSample ? JSON.stringify(message.content).includes('No active file-history snapshot') : typeof (message.toolUseResult as any)?.fileChangeReport === 'string' && (message.toolUseResult as any).fileChangeReport.includes(undeclared ? 'FILE_CHANGES_UNVERIFIED' : 'file_changes_report:')))).toBe(true)
    if (!snapshotBlockedSample && !undeclared) {
      const entry = persisted!.messages.find(message => message.parentToolUseId === 'parent_agent' && message.type === 'tool_result' && typeof (message.toolUseResult as any)?.fileChangeReport === 'string' && (message.toolUseResult as any).fileChangeReport.includes('file_changes_report:'))!
      const reportText = (entry.toolUseResult as any).fileChangeReport as string
      const report = JSON.parse(reportText.split('file_changes_report: ')[1]!.split('\n')[0]!)
      expect(report.reported.map((path: string) => path.replaceAll('\\', '/').toLowerCase())).toEqual([targetArg.toLowerCase()])
    }
    const checkpoint = after?.checkpoints.find(item => item.target.targetUserMessageId === prompt!.id)
    if (undeclared || snapshotBlockedSample) expect(after?.checkpoints.flatMap(item => item.reportedFiles).map(path => path.toLowerCase())).not.toContain(targetArg.toLowerCase())
    else expect(checkpoint?.reportedFiles.map(path => path.toLowerCase())).toEqual([targetArg.toLowerCase()])
    expect(after?.checkpoints.flatMap(item => item.reportedFiles).map(path => path.toLowerCase())).not.toContain(forgedArg.toLowerCase())
    expect(await readFile(target)).toEqual(Buffer.from(snapshotBlockedSample ? [0xd6, 0xd0] : [0xd6, 0xd0, 0xb9, 0xfa]))
    expect(childRequests).toHaveLength(2)
    const childBlocks = childRequests[1].messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const shellResult = childBlocks.find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'child_shell')
    expect(shellResult).toBeDefined()
    if (failAfterWrite || snapshotBlockedSample) expect(shellResult.is_error).toBe(true); else expect(shellResult.is_error).not.toBe(true)
    expect(JSON.stringify(shellResult.content)).toContain(snapshotBlockedSample ? 'Command was NOT executed' : undeclared ? 'FILE_CHANGES_UNVERIFIED' : 'file_changes_report:')
    allowParent.release()
    const [out, err, exit] = await within(Promise.all([stdout, stderr, childProcess.exited]), 30_000)
    if (exit !== 0) throw new Error(`Synthetic parent exit=${exit}; error=${err.slice(0, 300)}`)
    expect(out).toContain('Parent fixture finished.')
    const events = out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    const started = events.find((item: any) => item.type === 'system' && item.subtype === 'task_started' && item.tool_use_id === 'parent_agent')
    const completed = events.find((item: any) => item.type === 'system' && item.subtype === 'task_notification' && item.tool_use_id === 'parent_agent' && item.status === 'completed')
    expect(started).toBeDefined()
    expect(completed).toBeDefined()
    expect(completed.task_id).toBe(started.task_id)
    if (snapshotBlockedSample) expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
    console.log(`Synthetic background agent: parent=${parentRequests.length}, child=${childRequests.length}; shell=${shell}; failedAfterWrite=${failAfterWrite}; undeclared=${undeclared}; snapshotBlocked=${snapshotBlockedSample}`)
  } finally {
    allowChild.release(); allowParent.release(); childProcess?.kill(); server.stop(true)
    globalThis.fetch = previousFetch
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Isolated synthetic runtime retained at: ${root}`)
  }
}, 90000)
