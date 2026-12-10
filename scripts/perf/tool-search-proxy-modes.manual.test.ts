import { expect, test } from 'bun:test'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { FILE_CHANGE_TRACKING_INSTRUCTION } from '../../src/constants/fileChangeTracking.js'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function response(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

async function sample(mode: 'unset' | 'true' | 'false' | 'auto') {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/proxy-modes-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const requests: Array<{ body: any; bytes: number }> = []
  let countRequests = 0
  let fallbackCountRequests = 0
  let usesSearch = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path.endsWith('/count_tokens')) { countRequests++; return new Response('count unavailable', { status: 404 }) }
    if (path !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const raw = await request.text()
    const body = JSON.parse(raw)
    if (body.stream !== true) { fallbackCountRequests++; return new Response('count unavailable', { status: 404 }) }
    requests.push({ body, bytes: Buffer.byteLength(raw) })
    if (requests.length === 1) usesSearch = body.tools.some((tool: any) => tool.name === 'ToolSearch') && !body.tools.some((tool: any) => tool.name === 'TodoWrite')
    const turn = requests.length
    const block = usesSearch && turn === 1
      ? { type: 'tool_use' as const, id: 'search', name: 'ToolSearch', input: { query: 'select:TodoWrite' } }
      : turn === (usesSearch ? 2 : 1)
        ? { type: 'tool_use' as const, id: 'todo', name: 'TodoWrite', input: { todos: [{ content: 'Verify fixture', activeForm: 'Verifying fixture', status: 'in_progress' }] } }
        : { type: 'text' as const, text: 'Fixture finished.' }
    return new Response(response(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1',
    ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: '0', CC_HAHA_EXPERIMENTAL_COMPACT_TODO: '0', CC_HAHA_TEST_PORT: String(server.port),
    BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
  })
  if (mode !== 'unset') env.ENABLE_TOOL_SEARCH = mode
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '-p', 'Run the fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    clearTimeout(timer)
    if (exit !== 0 || requests.length !== (usesSearch ? 3 : 2)) throw new Error(`mode=${mode} exit=${exit} requests=${requests.length}; stdout=${out.slice(0, 300)} stderr=${err.slice(0, 300)}`)
    const first = requests[0]!.body
    const names = first.tools.map((tool: any) => tool.name)
    const deferred = first.tools.filter((tool: any) => tool.defer_loading === true).map((tool: any) => tool.name)
    for (const { body } of requests) {
      for (const name of ['Bash', 'PowerShell']) {
        const tool = body.tools.find((item: any) => item.name === name)
        expect(tool?.description).toContain(FILE_CHANGE_TRACKING_INSTRUCTION)
      }
      expect(body.tools.some((tool: any) => tool.name === 'TrackFileChanges')).toBe(true)
    }
    const blocks = (body: any) => body.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    if (usesSearch) {
      const searchResult = blocks(requests[1]!.body).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'search')
      expect(searchResult?.is_error).not.toBe(true)
      expect(searchResult?.content).toContainEqual({ type: 'tool_reference', tool_name: 'TodoWrite' })
      expect(requests[1]!.body.tools.some((tool: any) => tool.name === 'TodoWrite')).toBe(true)
    } else expect(names).toContain('TodoWrite')
    const todoResult = blocks(requests.at(-1)!.body).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'todo')
    expect(todoResult?.is_error).not.toBe(true)
    expect(JSON.stringify(todoResult?.content)).toContain('Todos have been modified successfully')
    expect(out).toContain('Fixture finished.')
    console.log('proxy-mode-sample', JSON.stringify({ mode, wireBytes: requests.map(r => r.bytes), firstToolSchemaBytes: Buffer.byteLength(JSON.stringify(first.tools)), names, deferred, usesSearch, countRequests, fallbackCountRequests, root, scope: 'synthetic loopback third-party proxy, computer-use off, no external MCP; serialized bytes not tokens' }))
  } finally {
    server.stop(true)
    console.log(`Isolated synthetic runtime retained at: ${root}`)
  }
}

for (const mode of ['unset', 'true', 'false', 'auto'] as const) {
  test(`third-party proxy tool-search mode ${mode}`, async () => sample(mode), 60_000)
}
