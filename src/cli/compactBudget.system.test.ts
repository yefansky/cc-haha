import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

// Compaction through the real CLI and request path against a loopback
// Anthropic upstream: the prompt that goes out, the live progress the desktop
// renders, and how many full-context requests one failing compaction may send.

type RecordedRequest = { compaction: boolean; prompt: string; hasSeed: boolean; messageCount: number }

const COMPACTION_MARKER = 'CRITICAL: Respond with TEXT ONLY'
const SESSION_ID = '5f0c2d0e-6a51-4b7e-9d0c-3c7b8b1f2a10'
const CLI = join(process.cwd(), 'bin', 'claude-haha')
const encoder = new TextEncoder()
let sandbox: string | null = null

afterEach(async () => {
  if (sandbox) {
    // Preserved under G: temp: prior Windows cleanup was blocked.
    sandbox = null
  }
})

function sse(event: Record<string, unknown>): Uint8Array {
  return encoder.encode(
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  )
}

function messageStart(id: string): Record<string, unknown> {
  return {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 1 },
    },
  }
}

/** A complete text reply whose deltas arrive `gapMs` apart. */
function textReply(id: string, chunks: string[], gapMs = 0): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(sse(messageStart(id)))
      controller.enqueue(
        sse({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
      )
      for (const text of chunks) {
        if (gapMs) await Bun.sleep(gapMs)
        controller.enqueue(
          sse({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text },
          }),
        )
      }
      controller.enqueue(sse({ type: 'content_block_stop', index: 0 }))
      controller.enqueue(
        sse({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 40 },
        }),
      )
      controller.enqueue(sse({ type: 'message_stop' }))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** The upstream closes mid-block: a transport failure that is re-sent. */
function cutOffReply(id: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(sse(messageStart(id)))
      controller.enqueue(
        sse({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
      )
      controller.enqueue(
        sse({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '<summary>partial' },
        }),
      )
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function lastUserText(body: { messages?: Array<{ role: string; content: unknown }> }): string {
  const last = body.messages?.at(-1)
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  return Array.isArray(last.content)
    ? last.content
        .map(part => (part as { text?: unknown }).text)
        .filter((text): text is string => typeof text === 'string')
        .join('\n')
    : ''
}

function startUpstream(compactionReply: (index: number) => Response) {
  const requests: RecordedRequest[] = []
  let compactions = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      // The CLI may preconnect with a bare HEAD before the first request.
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/messages')) {
        return new Response(null, { status: 200 })
      }
      const body = (await request.json()) as {
        messages?: Array<{ role: string; content: unknown }>
      }
      const prompt = lastUserText(body)
      const compaction = prompt.includes(COMPACTION_MARKER)
      requests.push({ compaction, prompt, hasSeed: JSON.stringify(body.messages).includes('Look at the build script.'), messageCount: body.messages?.length ?? 0 })
      return compaction
        ? compactionReply(compactions++)
        : textReply(`msg_turn_${requests.length}`, ['Working on it.'])
    },
  })
  return { server, requests }
}

async function runCli(port: number, args: string[], env: Record<string, string> = {}) {
  // Not --bare: bare mode does not persist the session we resume.
  const child = Bun.spawn([process.execPath, '--no-env-file', CLI, '--no-computer-use', ...args], {
    cwd: join(sandbox!, 'project'),
    env: {
      ...Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])),
      CALLER_DIR: undefined,
      HOME: sandbox!,
      USERPROFILE: sandbox!,
      APPDATA: join(sandbox!, 'appdata'),
      LOCALAPPDATA: join(sandbox!, 'localappdata'),
      TEMP: sandbox!, TMP: sandbox!, TMPDIR: sandbox!,
      NODE_ENV: 'production',
      CI: '1',
      CC_HAHA_SKIP_DOTENV: '1',
      CLAUDE_CONFIG_DIR: join(sandbox!, 'config'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      ANTHROPIC_API_KEY: 'loopback-test-key',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
      CLAUDE_CODE_USE_BEDROCK: undefined,
      CLAUDE_CODE_USE_VERTEX: undefined,
      CLAUDE_CODE_USE_FOUNDRY: undefined,
      CLAUDE_CODE_USE_OPENAI: undefined,
      CC_HAHA_OPENAI_OAUTH_PROVIDER: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      CLAUDE_CODE_CURRIED_TRINKET: undefined,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

function jsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

async function compactSeededSession(
  compactionReply: (index: number) => Response,
  env: Record<string, string> = {},
  extraTurns = 0,
) {
  sandbox = await mkdtemp(join(tmpdir(), 'cc-haha-print-compaction-'))
  await mkdir(join(sandbox, 'project'))
  const { server, requests } = startUpstream(compactionReply)
  try {
    const seed = await runCli(
      server.port,
      ['-p', 'Look at the build script.', '--session-id', SESSION_ID],
      env,
    )
    expect({ code: seed.exitCode, output: seed.stdout + seed.stderr }).toMatchObject({ code: 0 })
    for (let i = 0; i < extraTurns; i++) {
      const extra = await runCli(server.port, ['-p', `Additional turn ${i}`, '--resume', SESSION_ID], env)
      expect(extra.exitCode).toBe(0)
    }
    const compact = await runCli(
      server.port,
      [
        '-p',
        '/compact',
        '--resume',
        SESSION_ID,
        '--output-format',
        'stream-json',
        '--verbose',
      ],
      env,
    )
    const followup = await runCli(server.port, ['-p', 'Continue after failed compaction.', '--resume', SESSION_ID], env)
    return { ...compact, followup, requests, events: jsonLines(compact.stdout) }
  } finally {
    server.stop(true)
  }
}

describe('isolated compact budget', () => {
  test(
    'caps a failing compaction at one request budget across the fork and its fallback',
    async () => {
      const { requests, events, followup } = await compactSeededSession(
        index => cutOffReply(`msg_cut_${index}`),
        { CLAUDE_CODE_MAX_RETRIES: '2', CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET: '1' },
      )

      // Without the shared budget the cache-sharing fork re-sends 1 + 2 times,
      // then the streaming fallback re-sends the full context 1 + 2 more.
      expect(requests.filter(r => r.compaction)).toHaveLength(3)
      expect(followup.exitCode).toBe(0)
      expect(JSON.stringify(events)).toContain('Provider stream ended before the response completed')
      expect(requests.at(-1)).toMatchObject({ compaction: false, hasSeed: true })
      expect(
        events.some(
          event => event.type === 'system' && event.subtype === 'compact_boundary',
        ),
      ).toBe(false)
    },
    60_000,
  )
  test('caps repeated prompt-too-long compaction responses without publishing a boundary', async () => {
    const { requests, events } = await compactSeededSession(
      () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } }),
        { status: 400, headers: { 'content-type': 'application/json' } }),
      { CLAUDE_CODE_MAX_RETRIES: '2', CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET: '1' },
    )
    const count = requests.filter(r => r.compaction).length
    console.log(`prompt-too-long attempts: ${count}`)
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(3)
    expect(events.some(event => event.type === 'system' && event.subtype === 'compact_boundary')).toBe(false)
  }, 60000)

  test('truncates earlier rounds for prompt-too-long while sharing the same budget', async () => {
    const { requests, events } = await compactSeededSession(
      index => textReply(`ptl_${index}`, ['Prompt is too long']),
      { CLAUDE_CODE_MAX_RETRIES: '2', CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET: '1' },
      3,
    )
    const attempts = requests.filter(r => r.compaction)
    expect(attempts).toHaveLength(3)
    expect(attempts.at(-1)!.messageCount).toBeLessThan(attempts[0]!.messageCount)
    expect(events.some(event => event.type === 'system' && event.subtype === 'compact_boundary')).toBe(false)
  }, 90000)

  test('shares a budget across fork interruption, fallback and subsequent truncation', async () => {
    const { requests, events, followup } = await compactSeededSession(
      index => index === 0 ? cutOffReply('interrupted') : textReply(`ptl_${index}`, ['Prompt is too long']),
      { CLAUDE_CODE_MAX_RETRIES: '4', CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0', CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET: '1' },
      3,
    )
    const attempts = requests.filter(r => r.compaction)
    expect(attempts).toHaveLength(5)
    expect(attempts.at(-1)!.messageCount).toBeLessThan(attempts[1]!.messageCount)
    expect(events.some(event => event.type === 'system' && event.subtype === 'compact_boundary')).toBe(false)
    expect(JSON.stringify(events)).toContain('Conversation too long')
    expect(followup.exitCode).toBe(0)
    expect(requests.at(-1)).toMatchObject({ hasSeed: true })
  }, 90000)

  test('default disabled retains existing retries and preserves prior history on failure', async () => {
    const { requests, events, followup } = await compactSeededSession(
      index => cutOffReply(`disabled_${index}`),
      { CLAUDE_CODE_MAX_RETRIES: '2', CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET: '0' },
    )
    expect(requests.filter(r => r.compaction).length).toBeGreaterThan(3)
    expect(events.some(event => event.type === 'system' && event.subtype === 'compact_boundary')).toBe(false)
    expect(followup.exitCode).toBe(0)
    expect(requests.at(-1)).toMatchObject({ hasSeed: true })
  }, 90000)

  test('reports the final prompt-too-long cause rather than an earlier interruption on budget exhaustion', async () => {
    const { events, requests } = await compactSeededSession(
      index => index === 0 ? cutOffReply('first_interruption') : textReply(`ptl_${index}`, ['Prompt is too long']),
      { CLAUDE_CODE_MAX_RETRIES: '3', CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '0', CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET: '1' },
      8,
    )
    const attempts = requests.filter(r => r.compaction)
    expect(attempts).toHaveLength(4)
    expect(attempts.at(-1)!.messageCount).toBeLessThan(attempts[1]!.messageCount)
    const encoded = JSON.stringify(events)
    expect(encoded).toContain('Conversation too long')
    expect(encoded).not.toContain('CompactBudgetExhausted: Provider stream ended before the response completed')
    expect(events.some(event => event.type === 'system' && event.subtype === 'compact_boundary')).toBe(false)
  }, 120000)

})
