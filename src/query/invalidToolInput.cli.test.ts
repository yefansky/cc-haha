import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
const e = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`

test('real CLI receives malformed Write arguments and reports a matching error without writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'invalid-cli-'))
  const target = join(root, 'never-created.txt')
  let requests = 0
  let nextRequest = ''; let servedTool = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.text(); requests++
    if (body.includes('bad-write')) nextRequest = body
    const toolTurn = !servedTool && body.includes('perform the task')
    if (toolTurn) servedTool = true
    const start = e('message_start', { message: { id: `msg-${requests}`, type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
    const content = toolTurn
      ? e('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'bad-write', name: 'Write', input: {} } }) + e('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: target }).slice(0, -1) + ',"content":"SECRET-DO-NOT-ECHO' } }) + e('content_block_stop', { index: 0 })
      : e('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) + e('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } }) + e('content_block_stop', { index: 0 })
    return new Response(start + content + e('message_delta', { delta: { stop_reason: toolTurn ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }) + e('message_stop', {}), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const cli = resolve(import.meta.dir, '../../bin/claude-haha')
  const child = Bun.spawn([process.execPath, '--no-env-file', cli, '--print', '--permission-mode', 'bypassPermissions', '--model', 'fixture-model', 'perform the task'], {
    cwd: root, env: createSandboxedTestEnvironment(root, { NODE_ENV: 'production', CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CC_HAHA_SKIP_DOTENV: '1', ANTHROPIC_API_KEY: 'offline-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'fixture-model' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  })
  const timeout = setTimeout(() => child.kill(), 20000)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(exitCode, stderr).toBe(0)
    expect(requests).toBeGreaterThanOrEqual(2)
    expect(nextRequest).toContain('bad-write')
    expect(nextRequest).toContain('InputValidationError')
    expect(nextRequest).not.toContain('SECRET-DO-NOT-ECHO')
    expect(stdout).not.toContain('SECRET-DO-NOT-ECHO')
    expect(await Bun.file(target).exists()).toBe(false)
  } finally { clearTimeout(timeout); child.kill(); await child.exited; server.stop(true); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}) }
}, 30000)
