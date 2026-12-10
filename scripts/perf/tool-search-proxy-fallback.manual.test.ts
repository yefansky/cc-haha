import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { FILE_CHANGE_TRACKING_INSTRUCTION } from '../../src/constants/fileChangeTracking.js'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function toolResponse(id: string, name: string, input: object) {
  return [
    event('message_start', { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}
function textResponse() {
  return [
    event('message_start', { type: 'message_start', message: { id: 'fixture-complete', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Fixture recovered.' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

async function sample(retriesEnabled: boolean) {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/proxy-fallback-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, 'fixture-gbk.txt')
  await writeFile(target, Buffer.from([0xd6, 0xd0]))
  const python = Bun.which('python')?.replaceAll('\\', '/')
  const targetArg = target.replaceAll('\\', '/')
  if (!python || /['"]/.test(python) || /['"]/.test(targetArg)) throw new Error('Unsafe synthetic path')
  const command = `'${python}' -c "from pathlib import Path;p=Path(r'${targetArg}');p.write_bytes(p.read_bytes()+bytes([0xb9,0xfa]))"`
  const requests: any[] = []
  const headers: Array<string | null> = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const body = await request.json()
    requests.push(body)
    headers.push(request.headers.get('anthropic-beta'))
    if (requests.length === 1) return new Response(toolResponse('shell', 'Bash', { command, file_changes: { file_paths: [targetArg] } }), { headers: { 'content-type': 'text/event-stream' } })
    if (requests.length === 2) return new Response(toolResponse('search', 'ToolSearch', { query: 'select:TodoWrite' }), { headers: { 'content-type': 'text/event-stream' } })
    if (requests.length === 3) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'messages.5.content.0.content.0.type: tool_reference is not supported', param: 'messages.5.content.0.content.0.type' } }, { status: 400 })
    return new Response(textResponse(), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', ENABLE_TOOL_SEARCH: 'true',
    CLAUDE_CODE_MAX_RETRIES: retriesEnabled ? '2' : '0', CLAUDE_STREAM_TRANSIENT_RETRY_MAX: retriesEnabled ? '2' : '0', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
    ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_TEST_PORT: String(server.port), BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
    ...(process.platform === 'win32' && Bun.which('git') ? { CLAUDE_CODE_SHELL: resolve(dirname(Bun.which('git')!), '../bin/bash.exe') } : {}),
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--allowedTools', 'Bash,Read,ToolSearch,TodoWrite', '--output-format', 'stream-json', '--verbose', '-p', 'Run the fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    clearTimeout(timer)
    const events = out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    const blocks = (body: any) => body.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    expect(requests.length).toBeGreaterThanOrEqual(3)
    const searchResult = blocks(requests[2]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'search')
    expect(searchResult?.content).toContainEqual({ type: 'tool_reference', tool_name: 'TodoWrite' })
    expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0, 0xb9, 0xfa]))
    const shellResult = blocks(requests[1]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'shell')
    expect(shellResult?.is_error).not.toBe(true)
    expect(String(shellResult?.content)).toContain('file_changes_report:')
    const report = JSON.parse(String(shellResult?.content).split('file_changes_report: ')[1]!)
    expect(report.reported.map((path: string) => path.replaceAll('\\', '/').toLowerCase())).toContain(targetArg.toLowerCase())
    expect(report.unverified).toEqual([])
    for (const body of requests) {
      expect(body.tools.find((tool: any) => tool.name === 'Bash')?.description).toContain(FILE_CHANGE_TRACKING_INSTRUCTION)
      expect(body.tools.find((tool: any) => tool.name === 'PowerShell')?.description).toContain(FILE_CHANGE_TRACKING_INSTRUCTION)
      expect(body.tools.some((tool: any) => tool.name === 'TrackFileChanges')).toBe(true)
    }
    console.log('proxy-fallback-red-evidence', JSON.stringify({ retriesEnabled, exit, requestCount: requests.length, resultBytes: (await readFile(target)).toString('hex'), rejectionShown: JSON.stringify(events).includes('tool_reference is not supported'), root }))
    if (!retriesEnabled) {
      expect(requests).toHaveLength(3)
      expect(JSON.stringify(events)).toContain('tool_reference is not supported')
      expect(exit).not.toBe(0)
      return
    }
    expect(requests).toHaveLength(4)
    const fallback = requests[3]
    expect(JSON.stringify(fallback.messages)).not.toContain('tool_reference')
    expect(fallback.tools.some((tool: any) => tool.name === 'ToolSearch' || tool.defer_loading === true)).toBe(false)
    expect(headers[3] ?? '').not.toContain('advanced-tool-use')
    expect(blocks(fallback).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'shell')).toEqual(shellResult)
    expect(JSON.stringify(events)).toContain('Fixture recovered.')
    expect(exit).toBe(0)
    console.log('proxy-fallback', JSON.stringify({ exit, requestCount: requests.length, resultBytes: (await readFile(target)).toString('hex'), stderrPresent: !!err, root }))
  } finally {
    server.stop(true)
    console.log(`Isolated synthetic runtime retained at: ${root}`)
  }
}

test('explicit disabled retries stop after proxy rejects tool_reference', async () => sample(false), 60_000)
test('allowed retries rebuild only the rejected request after a tracked shell write', async () => sample(true), 60_000)
