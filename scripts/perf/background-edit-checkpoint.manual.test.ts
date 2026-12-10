import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function reply(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', { type: 'message_start', message: { id: 'background_edit', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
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
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('fixture deadline exceeded')), ms) })]) }
  finally { if (timer) clearTimeout(timer) }
}

test('background Read/Edit remains recoverable in originating turn', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/background-edit-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, 'gbk.txt'), targetArg = target.replaceAll('\\', '/')
  const original = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), changed = Buffer.from([0xd6, 0xd0, 0xb9, 0xfa])
  await writeFile(target, original)
  const neighbor = join(workspace, 'neighbor.txt'); await writeFile(neighbor, 'untouched')
  const marker = 'Background Read Edit fixture.'
  const parentWaiting = deferred(), allowParent = deferred(), childFinished = deferred()
  const parentRequests: any[] = [], childRequests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const body: any = await request.json()
    const child = body.messages.some((message: any) => message.role === 'user' && (typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n') : '').includes(marker))
    const requests = child ? childRequests : parentRequests; requests.push(body)
    let block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }
    if (child && requests.length === 1) block = { type: 'tool_use', id: 'child_read', name: 'Read', input: { file_path: targetArg } }
    else if (child && requests.length === 2) block = { type: 'tool_use', id: 'child_edit', name: 'Edit', input: { file_path: targetArg, old_string: '中文', new_string: '中国' } }
    else if (child) { childFinished.release(); block = { type: 'text', text: 'Child finished.' } }
    else if (requests.length === 1) block = { type: 'tool_use', id: 'parent_agent', name: 'Agent', input: { description: 'Edit fixture', prompt: marker, subagent_type: 'general-purpose', run_in_background: true } }
    else { parentWaiting.release(); await allowParent.promise; block = { type: 'text', text: 'Parent finished.' } }
    return new Response(reply(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '0', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ENABLE_TOOL_SEARCH: 'true',
    ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1', CC_HAHA_TEST_PORT: String(server.port),
    BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
  })
  const sessionId = randomUUID(), previousConfig = process.env.CLAUDE_CONFIG_DIR, previousFetch = globalThis.fetch
  let processHandle: ReturnType<typeof Bun.spawn> | undefined
  try {
    processHandle = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--session-id', sessionId, '--allowedTools', 'Agent,Read,Edit', '--output-format', 'stream-json', '--verbose', '-p', 'Run background parent fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const stdout = new Response(processHandle.stdout).text(), stderr = new Response(processHandle.stderr).text()
    await within(Promise.all([parentWaiting.promise, childFinished.promise]), 45_000)
    const blocks = (request: any) => request.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const readResult = blocks(childRequests[1]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'child_read')
    const editResult = blocks(childRequests[2]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'child_edit')
    const bytesAfterEdit = await readFile(target)
    console.log(`Fixture retained: ${root}; readError=${readResult?.is_error}; editError=${editResult?.is_error}; bytes=${bytesAfterEdit.toString('hex')}`)
    expect(readResult?.is_error).not.toBe(true); expect(JSON.stringify(readResult?.content)).toContain('中文')
    expect(editResult).toBeDefined(); expect(editResult.is_error).not.toBe(true)
    expect(bytesAfterEdit).toEqual(changed)
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
    globalThis.fetch = (async () => { throw new Error('Network disabled in parent fixture') }) as unknown as typeof fetch
    const { sessionService } = await import('../../src/server/services/sessionService.js')
    const { handleSessionsApi } = await import('../../src/server/api/sessions.js')
    let persisted: Awaited<ReturnType<typeof sessionService.getSessionMessagesWithEvidence>> | undefined
    for (let i = 0; i < 200; i++) {
      persisted = await sessionService.getSessionMessagesWithEvidence(sessionId)
      if (persisted.messages.some(message => message.parentToolUseId === 'parent_agent' && message.type === 'tool_result' && JSON.stringify(message.content).includes('child_edit'))) break
      await Bun.sleep(50)
    }
    const prompt = persisted?.messages.find(message => message.type === 'user' && message.content === 'Run background parent fixture.')
    expect(prompt).toBeDefined()
    const url = new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
    const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', sessionId, 'turn-checkpoints'])
    expect(response.status).toBe(200)
    const body = await response.json() as { checkpoints: Array<{ target: { targetUserMessageId: string }; code: { filesChanged: string[] }; restoreAvailable: boolean }> }
    const checkpoint = body.checkpoints.find(item => item.target.targetUserMessageId === prompt!.id)
    console.log(`Checkpoint: ${JSON.stringify(checkpoint)}`)
    expect(checkpoint).toBeDefined()
    expect(checkpoint!.code.filesChanged.map(path => path.replaceAll('\\', '/').toLowerCase())).toContain(targetArg.toLowerCase())
    expect(checkpoint!.restoreAvailable).toBe(true)
    const rewindUrl = new URL(`http://127.0.0.1/api/sessions/${sessionId}/rewind`)
    const rewind = await handleSessionsApi(new Request(rewindUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'files', targetUserMessageId: prompt!.id, paths: [targetArg] }) }), rewindUrl, ['api', 'sessions', sessionId, 'rewind'])
    expect(rewind.status).toBe(200)
    expect(await readFile(target)).toEqual(original); expect(await readFile(neighbor, 'utf8')).toBe('untouched')
    allowParent.release()
    const [out, err, exit] = await within(Promise.all([stdout, stderr, processHandle.exited]), 30_000)
    if (exit !== 0) throw new Error(`fixture exit=${exit}; error=${err.slice(0, 300)}`)
    const events = out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    expect(events.some(item => item.type === 'system' && item.subtype === 'task_notification' && item.tool_use_id === 'parent_agent' && item.status === 'completed')).toBe(true)
    // Fork/resume must copy the UUID-suffixed checkpoint independently before rewind.
    await writeFile(target, changed)
    const forkId = randomUUID()
    const prefix = [process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use']
    const invoke = async (args: string[]) => {
      const child = Bun.spawn([...prefix, ...args], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
      return await within(Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]), 45000)
    }
    const [forkOut, forkErr, forkExit] = await invoke(['--fork-session', '--session-id', forkId, '--resume', sessionId, '--output-format', 'stream-json', '--verbose', '-p', 'Fork continuation fixture.'])
    if (forkExit !== 0) throw new Error(`Fork failed: ${forkErr.slice(0, 300)}`)
    expect(forkOut).toContain('Parent finished.')
    const sourceDir = join(home, '.claude', 'file-history', sessionId)
    const forkDir = join(home, '.claude', 'file-history', forkId)
    const name = (await readdir(sourceDir)).find(entry => entry.includes('@v1-'))
    expect(name).toBeDefined()
    const sourceStats = await stat(join(sourceDir, name!)), forkStats = await stat(join(forkDir, name!))
    expect(sourceStats.nlink).toBe(1); expect(forkStats.nlink).toBe(1)
    expect([sourceStats.dev, sourceStats.ino]).not.toEqual([forkStats.dev, forkStats.ino])
    expect(await readFile(join(forkDir, name!))).toEqual(await readFile(join(sourceDir, name!)))
    const missingSample = process.env.CHECKPOINT_MISSING_FIXTURE === '1'
    if (missingSample) await rename(join(forkDir, name!), join(forkDir, `${name}.held`))
    const [rewindOut, rewindErr, rewindExit] = await invoke(['-p', '--resume', forkId, '--rewind-files', prompt!.id])
    if (missingSample) {
      expect(rewindExit).not.toBe(0)
      expect(rewindErr).toContain('Failed to rewind')
      expect(rewindOut).not.toContain('Files rewound to state at message')
      expect(await readFile(target)).toEqual(changed)
      return
    }
    if (rewindExit !== 0) throw new Error(`Fork rewind failed: ${rewindErr.slice(0, 300)}`)
    expect(rewindOut).toContain('Files rewound to state at message')
    expect(await readFile(target)).toEqual(original)
  } finally {
    allowParent.release(); processHandle?.kill(); server.stop(true)
    globalThis.fetch = previousFetch
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Isolated fixture retained: ${root}`)
  }
}, 120_000)
