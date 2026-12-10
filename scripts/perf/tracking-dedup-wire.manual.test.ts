import { test, expect } from 'bun:test'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { FILE_CHANGE_TRACKING_INSTRUCTION } from '../../src/constants/fileChangeTracking.js'
import { PROMPT as TODO_PROMPT } from '../../src/tools/TodoWriteTool/prompt.js'
import { compactTodoPrompt } from '../../src/tools/TodoWriteTool/compactPrompt.js'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
const response = [
  event('message_start', { type: 'message_start', message: { id: 'mock_msg', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
  event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }),
  event('content_block_stop', { type: 'content_block_stop', index: 0 }),
  event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
  event('message_stop', { type: 'message_stop' }),
].join('')

test('production CLI emits an isolated Anthropic first request to mock loopback', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/wire-')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  let body: any = null
  let wireBytes = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const raw = await request.text(); wireBytes = Buffer.byteLength(raw); body = JSON.parse(raw)
    return new Response(response, { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ENABLE_TOOL_SEARCH: process.env.TOOL_SEARCH_SAMPLE === '1' ? 'true' : 'false',
    CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: process.env.DEDUP_SAMPLE === '1' ? '1' : '0', CC_HAHA_TEST_PORT: String(server.port), BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
    CC_HAHA_EXPERIMENTAL_COMPACT_TODO: process.env.TODO_COMPACT_SAMPLE === '1' ? '1' : '0',
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), ...(process.env.OFFLINE_FIXTURE_COMPUTER_USE === '1' ? [] : ['--no-computer-use']), '-p', 'Reply OK.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    clearTimeout(timer)
    if (!body) throw new Error(`no request; exit=${exit}; output=${out.slice(0, 500)}; error=${err.slice(0, 500)}`)
    const tools = Array.isArray(body.tools) ? body.tools : []
    const sys = JSON.stringify(body.system ?? [])
    const systemText = (Array.isArray(body.system) ? body.system.map((block: any) => block.text ?? '').join('\n') : String(body.system ?? ''))
    const builtin = tools.filter((t: any) => !String(t.name).startsWith('mcp__'))
    const mcp = tools.filter((t: any) => String(t.name).startsWith('mcp__'))
    const todo = builtin.find((tool: any) => tool.name === 'TodoWrite')
    const messageText = (body.messages ?? []).flatMap((message: any) => typeof message.content === 'string' ? [message.content] : Array.isArray(message.content) ? message.content.map((block: any) => block.text ?? '') : []).join('\n')
    const deferredList = messageText.match(/<available-deferred-tools>\s*([\s\S]*?)\s*<\/available-deferred-tools>/)?.[1]?.split('\n').map((name: string) => name.trim()).filter(Boolean) ?? []
    const occurrences = (s: string) => s.split(FILE_CHANGE_TRACKING_INSTRUCTION).length - 1
    const toolCopies = Object.fromEntries(builtin.map((tool: any) => [tool.name, occurrences(tool.description ?? '')]).filter(([, n]) => n))
    const largestBuiltinSchemas = builtin.map((tool: any) => ({ name: String(tool.name), bytes: Buffer.byteLength(JSON.stringify(tool)) }))
      .sort((a: { bytes: number }, b: { bytes: number }) => b.bytes - a.bytes)
      .slice(0, 12)
    console.log(JSON.stringify({ scope: 'isolated CLI; Anthropic mock loopback; no external MCP configured', computerUse: process.env.OFFLINE_FIXTURE_COMPUTER_USE === '1' ? 'default enabled' : 'explicitly disabled', wireBytes,
      systemFragmentBytes: Buffer.byteLength(sys), builtinSchemaFragmentBytes: Buffer.byteLength(JSON.stringify(builtin)),
      mcpSchemaFragmentBytes: Buffer.byteLength(JSON.stringify(mcp)), skills: 'no skill configured; skill-specific bytes not separable from general messages/system',
      builtinToolNames: builtin.map((t: any) => t.name), wireDeferredSchemaNames: tools.filter((t: any) => t.defer_loading === true).map((t: any) => t.name), announcedDeferredToolNames: deferredList, largestBuiltinSchemas, todoSchemaBytes: todo ? Buffer.byteLength(JSON.stringify(todo)) : null, mcpToolNames: mcp.map((t: any) => t.name), systemTrackingCopies: occurrences(systemText), toolTrackingCopies: toolCopies,
      warning: 'bytes, not model tokens or the user current session; JSON fragments and wire include different framing.' }))
    expect(body.messages).toBeArray(); expect(builtin.length).toBeGreaterThan(0); expect(exit).toBe(0)
    expect(occurrences(systemText)).toBe(1); expect(toolCopies).toMatchObject(process.env.DEDUP_SAMPLE === '1' ? { Bash: 1 } : { Bash: 1, PowerShell: 1 }); if (process.env.DEDUP_SAMPLE === '1') expect(toolCopies).not.toHaveProperty('PowerShell')
    if (process.env.TOOL_SEARCH_SAMPLE === '1') {
      expect(builtin.some((tool: any) => tool.name === 'ToolSearch')).toBe(true)
      if (todo) expect(todo.description).toBe(process.env.TODO_COMPACT_SAMPLE === '1' ? compactTodoPrompt(TODO_PROMPT) : TODO_PROMPT)
      else expect(deferredList).toContain('TodoWrite')
    } else {
      expect(todo?.description).toBe(process.env.TODO_COMPACT_SAMPLE === '1' ? compactTodoPrompt(TODO_PROMPT) : TODO_PROMPT)
    }
    if (process.env.OFFLINE_FIXTURE_COMPUTER_USE === '1') expect(mcp.length).toBeGreaterThan(0)
    else expect(mcp).toHaveLength(0)
  } finally {
    server.stop(true)
    // Kept under the dedicated G: test root: prior Windows cleanup was rejected.
    console.log(`Isolated synthetic runtime retained at: ${root}`)
  }
}, 60_000)
