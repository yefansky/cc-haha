import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
const event = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
async function files(dir: string): Promise<string[]> { let result: string[] = []; for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) { const p = join(dir, entry.name); if (entry.isDirectory()) result = result.concat(await files(p)); else if (p.endsWith('.jsonl')) result.push(p) }; return result }

test('interrupted CLI resumes a persisted malformed tool call without re-executing it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'invalid-resume-'))
  const target = join(root, 'never-created')
  const session = crypto.randomUUID()
  let served = false; let resumed = false; let resumeRequest = ''
  let secondRequest!: () => void
  const reachedSecond = new Promise<void>(resolve => { secondRequest = resolve })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.text()
    if (resumed && body.includes('resume prompt')) resumeRequest = body
    const inject = !resumed && !served && body.includes('perform interruption test')
    if (inject) served = true
    if (!resumed && body.includes('bad-write')) secondRequest()
    const start = event('message_start', { message: { id: crypto.randomUUID(), type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
    const block = inject
      ? event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'bad-write', name: 'Write', input: {} } }) + event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: target }).slice(0, -1) + ',"content":"SECRET-RESUME' } }) + event('content_block_stop', { index: 0 })
      : event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } }) + event('content_block_stop', { index: 0 })
    if (!resumed && body.includes('bad-write')) await new Promise(resolve => setTimeout(resolve, 3000))
    return new Response(start + block + event('message_delta', { delta: { stop_reason: inject ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }) + event('message_stop', {}), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env = createSandboxedTestEnvironment(root, { NODE_ENV: 'production', CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CC_HAHA_SKIP_DOTENV: '1', ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'fixture-model', CALLER_DIR: root, CLAUDE_CODE_EAGER_FLUSH: '1' })
  const entry = resolve(import.meta.dir, '../entrypoints/cli.tsx')
  const spawn = (args: string[]) => Bun.spawn([process.execPath, '--feature=TRANSCRIPT_CLASSIFIER', '--no-env-file', entry, '--print', '--permission-mode', 'bypassPermissions', '--model', 'fixture-model', ...args], { cwd: resolve(import.meta.dir, '../..'), env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const first = spawn(['--session-id', session, 'perform interruption test'])
  try {
    const out = new Response(first.stdout).text(); const err = new Response(first.stderr).text()
    await Promise.race([reachedSecond, first.exited.then(async code => { throw new Error(`CLI exited ${code}: ${await err}`) }), new Promise((_, reject) => setTimeout(() => reject(new Error('no follow-up request')), 15000))])
    await Bun.sleep(500)
    first.kill(); await first.exited; await Promise.all([out, err])
    const candidates = await files(join(root, '.claude'))
    const transcript = candidates.find(p => p.endsWith(`${session}.jsonl`))
    expect(transcript).toBeDefined()
    const text = await readFile(transcript!, 'utf8')
    expect(text).toContain('bad-write'); expect(text).not.toContain('SECRET-RESUME')
    const lines = text.trimEnd().split('\n')
    const assistantIndex = lines.findIndex(line => {
      const entry = JSON.parse(line)
      return entry.type === 'assistant' && JSON.stringify(entry.message?.content).includes('bad-write')
    })
    expect(assistantIndex).toBeGreaterThanOrEqual(0)
    const kept = lines.slice(0, assistantIndex + 1)
    await writeFile(transcript!, kept.join('\n') + '\n')
    resumed = true
    const next = spawn(['--resume', session, 'resume prompt'])
    const [exit, stdout, stderr] = await Promise.all([next.exited, new Response(next.stdout).text(), new Response(next.stderr).text()])
    expect(exit, stderr).toBe(0)
    // The loader discards the trailing interrupted assistant call when its
    // result is missing, so neither an orphan call nor result reaches the API.
    expect(resumeRequest).not.toContain('bad-write')
    expect(resumeRequest).not.toContain('SECRET-RESUME')
    expect(stdout).not.toContain('SECRET-RESUME')
    expect(await Bun.file(target).exists()).toBe(false)
  } finally { first.kill(); await first.exited; server.stop(true); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}) }
}, 45000)
