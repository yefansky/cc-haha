import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function reply(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', { type: 'message_start', message: { id: 'utf16_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

for (const enabled of [false, true]) test(`CLI preserves UTF-16LE BOM through Read/Edit/Write; experiments=${enabled}`, async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/utf16-flow-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, '编码测试.txt'), targetArg = target.replaceAll('\\', '/')
  const encoded = (text: string) => Buffer.from('\uFEFF' + text, 'utf16le')
  const original = '中文测试\r\n邻近行\r\n', edited = '中国测试\r\n邻近行\r\n', written = '中国写入\r\n邻近行\r\n'
  await writeFile(target, encoded(original))
  const neighbor = join(workspace, 'neighbor.txt')
  await writeFile(neighbor, 'unchanged fixture')
  const requests: any[] = []
  let afterEdit: Buffer | undefined
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    requests.push(await request.json())
    if (requests.length === 3) afterEdit = await readFile(target)
    const block = requests.length === 1
      ? { type: 'tool_use' as const, id: 'read_fixture', name: 'Read', input: { file_path: targetArg } }
      : requests.length === 2
        ? { type: 'tool_use' as const, id: 'edit_fixture', name: 'Edit', input: { file_path: targetArg, old_string: '中文', new_string: '中国' } }
        : requests.length === 3
          ? { type: 'tool_use' as const, id: 'write_fixture', name: 'Write', input: { file_path: targetArg, content: written } }
          : requests.length === 4
            ? { type: 'tool_use' as const, id: 'reread_fixture', name: 'Read', input: { file_path: targetArg } }
            : { type: 'text' as const, text: 'Fixture finished.' }
    return new Response(reply(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', ANTHROPIC_API_KEY: 'fake-loopback-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_EXPERIMENTAL_COMPACT_TODO: enabled ? '1' : '0', CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: enabled ? '1' : '0',
    CC_HAHA_TEST_PORT: String(server.port), BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--allowedTools', 'Read,Edit,Write', '--output-format', 'stream-json', '--verbose', '-p', 'Run the UTF-16 fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); clearTimeout(timer)
    const finalBytes = await readFile(target)
    console.log(`Fixture retained: ${root}; exit=${exit}; requests=${requests.length}; afterEdit=${afterEdit?.toString('hex')}; final=${finalBytes.toString('hex')}`)
    if (exit !== 0 || requests.length !== 5) throw new Error(`fixture exit=${exit}; requests=${requests.length}; error=${err.slice(0, 300)}`)
    const blocks = (request: any) => request.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const readResult = blocks(requests[1]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'read_fixture')
    expect(readResult?.is_error).not.toBe(true); expect(JSON.stringify(readResult?.content)).toContain('中文测试')
    for (const [index, id] of [[2, 'edit_fixture'], [3, 'write_fixture']] as const) {
      const result = blocks(requests[index]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === id)
      expect(result).toBeDefined(); expect(result.is_error).not.toBe(true)
    }
    expect(afterEdit).toEqual(encoded(edited))
    expect(finalBytes).toEqual(encoded(written))
    const reread = blocks(requests[4]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'reread_fixture')
    expect(reread?.is_error).not.toBe(true)
    expect(JSON.stringify(reread?.content)).toContain('中国写入')
    expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
    expect(out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)).some(event => event.type === 'result')).toBe(true)
  } finally { server.stop(true) }
}, 60_000)

test('CLI rejects a permission-denied Write and leaves UTF-16 bytes unchanged', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/utf16-denied-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, 'target.txt'), targetArg = target.replaceAll('\\', '/')
  const original = Buffer.from('\uFEFF原文\r\n', 'utf16le'); await writeFile(target, original)
  const pattern = targetArg.replace(/^([A-Za-z]):/, (_, drive) => `//${drive.toLowerCase()}`)
  const settings = join(root, 'settings.json')
  await writeFile(settings, JSON.stringify({ permissions: { deny: [`Edit(${pattern})`] } }))
  const requests: any[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    requests.push(await request.json())
    const block = requests.length === 1
      ? { type: 'tool_use' as const, id: 'read_fixture', name: 'Read', input: { file_path: targetArg } }
      : requests.length === 2
        ? { type: 'tool_use' as const, id: 'denied_write', name: 'Write', input: { file_path: targetArg, content: '禁止覆盖' } }
        : { type: 'text' as const, text: 'Fixture finished.' }
    return new Response(reply(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    ENABLE_TOOL_SEARCH: 'true', ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
    ANTHROPIC_MODEL: 'claude-sonnet-4-5', CC_HAHA_TEST_PORT: String(server.port), BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--allowedTools', 'Read,Write', '--settings', settings, '--output-format', 'stream-json', '--verbose', '-p', 'Run the denied UTF-16 fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); clearTimeout(timer)
    console.log(`Fixture retained: ${root}; exit=${exit}; requests=${requests.length}; stderr=${err.slice(0, 250)}`)
    expect(exit).toBe(0)
    expect(requests.length).toBe(3)
    expect(requests[1].tools.some((tool: any) => tool.name === 'Write')).toBe(true)
    const blocks = requests[2].messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const denied = blocks.find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'denied_write')
    console.log(`Denied tool result: ${JSON.stringify(denied?.content)}`)
    expect(denied?.is_error).toBe(true)
    expect(JSON.stringify(denied?.content)).toMatch(/denied|permission/i)
    expect(await readFile(target)).toEqual(original)
    expect(out).toContain('denied_write')
  } finally { server.stop(true) }
}, 60_000)
