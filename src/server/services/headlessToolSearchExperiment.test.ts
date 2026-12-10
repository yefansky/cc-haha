import { expect, test } from 'bun:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createHeadlessProviderRuntime } from './headlessProviderRuntime.js'
import type { SavedProvider } from '../types/provider.js'

const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
test('experimental runtime sends deferred computer use tools and restores selected schema in the next turn', async () => {
  const root = join('G:/tmp/cc-haha-toolsearch-experiment-runs', randomUUID())
  const config = join(root, 'config'), work = join(root, 'work'), home = join(root, 'home'), temp = join(root, 'temp'), marker = join(root, 'preload-marker')
  for (const dir of [join(config, 'cc-haha'), work, home, temp]) await mkdir(dir, { recursive: true })
  const oldConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = config
  await writeFile(join(config, 'cc-haha/providers.json'), JSON.stringify({ activeId: null, providers: [] }))
  let turn = 0
  const requests: Array<{ beta: string | null; tools: string[]; references: boolean }> = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const body = await req.json() as any
    turn++
    requests.push({ beta: req.headers.get('anthropic-beta'), tools: (body.tools ?? []).map((t: any) => t.name), references: JSON.stringify(body.messages).includes('tool_reference') })
    const searching = turn === 1
    return new Response([
      event('message_start', { message: { id: `msg-${turn}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
      event('content_block_start', { index: 0, content_block: searching ? { type: 'tool_use', id: 'search-1', name: 'ToolSearch', input: {} } : { type: 'text', text: '' } }),
      event('content_block_delta', { index: 0, delta: searching ? { type: 'input_json_delta', partial_json: JSON.stringify({ query: 'select:mcp__computer-use__screenshot' }) } : { type: 'text_delta', text: 'OK' } }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: searching ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
      event('message_stop', {}),
    ].join(''), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const source = { id: 'fake', presetId: 'custom', name: 'fake', apiKey: 'fake-only', baseUrl: `http://127.0.0.1:${server.port}`, apiFormat: 'openai_responses', models: { main: 'fixture-model', haiku: 'fixture-model', sonnet: 'fixture-model', opus: 'fixture-model' }, modelCatalog: [{ id: 'fixture-model', capabilities: [], transport: { apiFormat: 'anthropic', endpoint: `http://127.0.0.1:${server.port}/messages` } }] } as SavedProvider
  const runtime = await createHeadlessProviderRuntime(source, 'fixture-model', work, {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, COMSPEC: process.env.COMSPEC,
    NODE_ENV: 'production', USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'), TEMP: temp, TMP: temp,
    CLAUDE_CONFIG_DIR: config, CC_HAHA_SKIP_DOTENV: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CI: '1',
    CC_HAHA_TEST_GUARD_MARKER: marker, BUN_OPTIONS: `--preload=${resolve('src/server/services/toolSearchTestGuard.ts')}`,
  }, { experimentalToolSearch: true })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload', resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '-p', 'Use tool search only', '--model', 'fixture-model', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--permission-mode', 'dontAsk', '--max-turns', '3'], { cwd: work, env: runtime.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const timeout = setTimeout(() => child.kill(), 30000)
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timeout))
    expect(await readFile(marker, 'utf8')).toContain('preloaded\nfetch-blocked')
    expect(code).toBe(0)
    expect(err).toBe('')
    expect(out).toContain('"is_error":false')
    expect(requests.length).toBe(2)
    expect(requests[0]!.beta).toBe('advanced-tool-use-2025-11-20')
    expect(requests[0]!.tools).toContain('ToolSearch')
    expect(requests[0]!.tools).not.toContain('mcp__computer-use__screenshot')
    expect(requests[1]!.tools).toContain('mcp__computer-use__screenshot')
    expect(requests[1]!.references).toBe(true)
  } finally { runtime.dispose(); server.stop(true); if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfig }
}, 60000)
