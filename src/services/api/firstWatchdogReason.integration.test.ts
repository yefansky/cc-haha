import { expect, test } from 'bun:test'
import { z } from 'zod/v4'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { StreamingToolExecutor } from '../tools/StreamingToolExecutor.js'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createUserMessage } from '../../utils/messages.js'
import { queryModelWithStreaming } from './claude.js'

const childMode = process.env.FIRST_WATCHDOG_FIXTURE === '1'
const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
async function run(kind: 'idle-first' | 'max-first' | 'input-first' | 'cancel-first' | 'idle-then-cancel' | 'server-activity' | 'unfinished-tool' | 'retry-control' | 'cancel-fallback' | 'empty-no-cancel' | 'sdk-abort' | 'retry-cancel-before' | 'retry-cancel-after' | 'server-cancel' | 'tool-cancel') {
  const controller = new AbortController(), timers: ReturnType<typeof setTimeout>[] = []
  const previous = globalThis.fetch
  const previousSetTimeout = globalThis.setTimeout
  const firedWatchdogDelays: number[] = []
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    const stack = new Error().stack ?? ''
    if (stack.includes('claude.ts') && (delay === 80 || delay === 160 || delay === 220)) {
      return previousSetTimeout(() => { firedWatchdogDelays.push(delay); callback(...args) }, delay)
    }
    return previousSetTimeout(callback, delay, ...args)
  }) as typeof setTimeout
  let executions = 0
  let toolStarted!: () => void
  const toolStartedPromise = new Promise<void>(resolve => { toolStarted = resolve })
  const tool = { name: 'Write', inputSchema: z.object({ value: z.string() }), maxResultSizeChars: 1000, isReadOnly: () => false, isConcurrencySafe: () => false, userFacingName: () => 'Write', async call(input: { value: string }) { executions++; toolStarted(); return { data: input } }, mapToolResultToToolResultBlockParam(data: { value: string }, id: string) { return { type: 'tool_result', tool_use_id: id, content: data.value } } } as unknown as Tool
  const ctx = { abortController: controller, messages: [], options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext(), sessionHooks: new Map(), tasks: {} }), setAppState: () => {}, setToolJSX: () => {}, setInProgressToolUseIDs: () => {} } as unknown as ToolUseContext
  let calls = 0, unplanned = 0, started = false, cancelledAfterStart = false, streamClosed = false
  let upstreamAborted = false
  let upstreamAbort!: () => void
  const upstreamAbortPromise = new Promise<void>(resolve => { upstreamAbort = resolve })
  let start!: () => void
  const startedPromise = new Promise<void>(resolve => { start = resolve })
  globalThis.fetch = (async () => { unplanned++; throw Error('unexpected network') }) as typeof fetch
  ;(globalThis as any).MACRO = { BUILD_TIME: '' }
  process.env.ANTHROPIC_API_KEY = 'synthetic'
  process.env.CLAUDE_ENABLE_STREAM_WATCHDOG = '1'
  process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = ['idle-first','idle-then-cancel','server-activity','unfinished-tool'].includes(kind) ? '80' : kind === 'max-first' ? '160' : '1000'
  process.env.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = '1000'
  process.env.CLAUDE_STREAM_MAX_DURATION_MS = kind === 'max-first' ? '80' : '220'
  process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '80'
  process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = ['server-activity','unfinished-tool','retry-control','retry-cancel-before','retry-cancel-after','server-cancel','tool-cancel'].includes(kind) ? '2' : '0'
  process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = kind === 'cancel-fallback' ? '0' : '1'
  const send: typeof fetch = async (_url, init) => {
    init?.signal?.addEventListener('abort', () => { upstreamAborted = true; upstreamAbort() }, { once: true })
    calls++
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({ start(stream) {
      const put = (value: string) => { try { stream.enqueue(encoder.encode(value)) } catch {} }
      put(sse('message_start', {type:'message_start',message:{id:'fixture',type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}}))
      if (kind === 'sdk-abort') init?.signal?.addEventListener('abort', () => { try { stream.error(new DOMException('synthetic abort', 'AbortError')) } catch {} }, { once: true })
      if (kind === 'empty-no-cancel') { started = true; start(); streamClosed = true; stream.close(); return }
      if (['retry-control','retry-cancel-before','retry-cancel-after'].includes(kind)) {
        started = true; start()
        if (calls === 1) put(sse('error', { type: 'error', error: { type: 'api_error', message: 'fixture retry' } }))
        else {
          put(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
          put(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'recovered' } }))
          put(sse('content_block_stop', { type: 'content_block_stop', index: 0 }))
          put(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }))
          put(sse('message_stop', { type: 'message_stop' }))
        }
        streamClosed = true; stream.close(); return
      }
      if (kind === 'server-activity' || kind === 'server-cancel') put(sse('content_block_start',{type:'content_block_start',index:1,content_block:{type:'server_tool_use',id:'observed-server',name:'web_search',input:{}}}))
      if (kind === 'tool-cancel') {
        put(sse('content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'fixture',name:'Write',input:{}}}))
        put(sse('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"value":"complete"}'}}))
        put(sse('content_block_stop',{type:'content_block_stop',index:0}))
        put(sse('message_delta',{type:'message_delta',delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:1}}))
        put(sse('message_stop',{type:'message_stop'}))
        started = true; start(); streamClosed = true; stream.close(); return
      } else if (kind === 'input-first' || kind === 'unfinished-tool') {
        put(sse('content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'fixture',name:'Write',input:{}}}))
        put(sse('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"value":"'}}))
      } else {
        put(sse('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}}))
        put(sse('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'fixture'}}))
      }
      started = true; start()
      timers.push(setTimeout(() => { streamClosed = true; try { stream.close() } catch {} }, 450))
    }}), {headers:{'content-type':'text/event-stream'}})
  }
  try {
    enableConfigs()
    const seen: any[] = []
    const executor = new StreamingToolExecutor([tool], async (_tool, input) => ({ behavior: 'allow', updatedInput: input }), ctx)
    let caught: unknown
    const consume = (async () => { try { for await (const item of queryModelWithStreaming({messages:[createUserMessage({content:'fixture'})],systemPrompt:asSystemPrompt([]),thinkingConfig:{type:'disabled'},tools:[],signal:controller.signal,options:{model:'claude-sonnet-4-5',querySource:'insights',agents:[],isNonInteractiveSession:true,hasAppendSystemPrompt:false,mcpTools:[],getToolPermissionContext:async()=>getEmptyToolPermissionContext(),fetchOverride:send}})) { seen.push(item); if (kind === 'retry-cancel-before' && item.type === 'stream_event' && item.event.type === 'message_start') controller.abort(); if (kind === 'retry-cancel-after' && item.type === 'system' && item.subtype === 'streaming_fallback' && item.cause === 'stream_retry') controller.abort(); if (kind === 'server-cancel' && item.type === 'stream_event' && item.event.type === 'content_block_start' && item.event.content_block.type === 'server_tool_use') controller.abort(); if (item.type === 'assistant') for (const block of item.message.content) if (block.type === 'tool_use') executor.addTool(block, item) } } catch (error) { caught = error } })()
    if (['cancel-first', 'idle-then-cancel', 'cancel-fallback', 'sdk-abort'].includes(kind)) {
      await startedPromise
      if (kind === 'idle-then-cancel') {
        await Promise.race([upstreamAbortPromise, Bun.sleep(1000).then(() => { throw new Error('watchdog abort was not observed') })])
      } else await Bun.sleep(40)
      cancelledAfterStart = started && !streamClosed
      controller.abort()
    }
    if (kind === 'tool-cancel') { await Promise.race([toolStartedPromise, Bun.sleep(2000).then(() => { throw new Error('tool did not execute: ' + JSON.stringify(seen)) })]); controller.abort() }
    await consume
    for await (const _ of executor.getRemainingResults()) {}
    return { text: JSON.stringify(seen), seen, executions, calls, unplanned, started, cancelledAfterStart, upstreamAborted, streamClosed, firedWatchdogDelays, caught }
  } finally { for (const timer of timers) clearTimeout(timer); controller.abort(); globalThis.fetch = previous; globalThis.setTimeout = previousSetTimeout }
}
if (childMode) test.each(([
  ['idle-first', /idle timeout|stream stalled/i], ['max-first', /max duration/i], ['input-first', /tool input generation exceeded/i],
] as const).filter(([kind]) => kind === process.env.FIRST_WATCHDOG_SCENARIO))('%s retains first watchdog cause', async (kind, pattern) => {
  const result = await run(kind)
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.text).toMatch(pattern)
  expect(result.firedWatchdogDelays).toContain(kind === 'max-first' ? 160 : 220)
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'cancel-first') test('user cancellation wins over watchdog timers', async () => {
  const result = await run('cancel-first')
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.started).toBe(true); expect(result.cancelledAfterStart).toBe(true); expect(result.streamClosed).toBe(true)
  expect(result.caught).toBeUndefined(); expect(result.seen.filter(item => item.type === 'assistant' && item.isApiErrorMessage), result.text).toEqual([])
  expect(result.text).not.toMatch(/max duration|idle timeout|tool input generation exceeded/i)
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'idle-then-cancel') test('cancellation after idle keeps cancellation semantics', async () => {
  const result = await run('idle-then-cancel')
  expect(result.upstreamAborted).toBe(true)
  expect(result.started).toBe(true); expect(result.cancelledAfterStart).toBe(true); expect(result.streamClosed).toBe(true)
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0)
  expect(result.caught).toBeUndefined(); expect(result.seen.filter(item => item.type === 'assistant' && item.isApiErrorMessage), result.text).toEqual([])
  expect(result.text).not.toMatch(/max duration|idle timeout|tool input generation exceeded/i)
}, 10000)
if (childMode && ['server-activity', 'unfinished-tool'].includes(process.env.FIRST_WATCHDOG_SCENARIO ?? '')) test('observed side effect boundary prevents unsafe retry with budget', async () => {
  const kind = process.env.FIRST_WATCHDOG_SCENARIO as 'server-activity' | 'unfinished-tool'
  const result = await run(kind)
  expect(result.started).toBe(true); expect(result.streamClosed).toBe(true); expect(result.calls).toBe(1); expect(result.unplanned).toBe(0)
  expect(result.caught).toBeUndefined(); expect(result.executions).toBe(0)
  if (kind === 'server-activity') expect(result.text).toContain('observed-server')
  expect(result.seen.filter(item => item.type === 'assistant' && item.message.content.some((b: any) => b.type === 'tool_use'))).toHaveLength(0)
  expect(result.text).toMatch(kind === 'unfinished-tool' ? /tool input generation exceeded/i : /idle timeout|stream stalled/i)
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'retry-control') test('a retryable stream fault without an observed tool event retries with budget', async () => {
  const result = await run('retry-control')
  expect(result.calls).toBe(2); expect(result.unplanned).toBe(0); expect(result.executions).toBe(0); expect(result.caught).toBeUndefined()
  expect(result.seen.some(item => item.type === 'system' && item.subtype === 'streaming_fallback' && item.cause === 'stream_retry')).toBe(true)
  expect(result.text).toContain('recovered')
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'cancel-fallback') test('cancel with non-stream fallback enabled does not emit fallback or error', async () => {
  const result = await run('cancel-fallback')
  expect(result.cancelledAfterStart).toBe(true); expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.caught).toBeUndefined()
  expect(result.seen.filter(item => item.type === 'assistant' && item.isApiErrorMessage)).toEqual([])
  expect(result.seen.filter(item => item.type === 'system' && item.subtype === 'streaming_fallback')).toEqual([])
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'empty-no-cancel') test('uncancelled empty stream still surfaces an error', async () => {
  const result = await run('empty-no-cancel')
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.caught).toBeUndefined()
  expect(result.seen.some(item => item.type === 'assistant' && item.isApiErrorMessage)).toBe(true)
  expect(result.text).toContain('Provider stream ended before the response completed')
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'sdk-abort') test('SDK stream abort on user cancellation does not surface API error', async () => {
  const result = await run('sdk-abort')
  expect(result.cancelledAfterStart).toBe(true); expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.upstreamAborted).toBe(true)
  expect(result.caught).toBeUndefined(); expect(result.seen.filter(item => item.type === 'assistant' && item.isApiErrorMessage)).toEqual([])
}, 10000)
if (childMode && ['retry-cancel-before','retry-cancel-after','server-cancel','tool-cancel'].includes(process.env.FIRST_WATCHDOG_SCENARIO ?? '')) test('cancellation at explicit retry or observed tool boundary', async () => {
  const kind = process.env.FIRST_WATCHDOG_SCENARIO as 'retry-cancel-before' | 'retry-cancel-after' | 'server-cancel' | 'tool-cancel'
  const result = await run(kind)
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.executions).toBe(kind === 'tool-cancel' ? 1 : 0)
  expect(result.caught).toBeUndefined(); expect(result.seen.filter(item => item.type === 'assistant' && item.isApiErrorMessage)).toEqual([])
  if (kind === 'retry-cancel-after') expect(result.seen.some(item => item.type === 'system' && item.subtype === 'streaming_fallback' && item.cause === 'stream_retry')).toBe(true)
  if (kind === 'retry-cancel-before') expect(result.seen.some(item => item.type === 'system' && item.subtype === 'streaming_fallback')).toBe(false)
  if (kind === 'server-cancel') expect(result.text).toContain('observed-server')
}, 10000)
if (!childMode) test.each(['idle-first', 'max-first', 'input-first', 'cancel-first', 'idle-then-cancel', 'server-activity', 'unfinished-tool', 'retry-control', 'cancel-fallback', 'empty-no-cancel', 'sdk-abort', 'retry-cancel-before', 'retry-cancel-after', 'server-cancel', 'tool-cancel'] as const)('isolated watchdog scenario %s', async scenario => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/watchdog-first-')
  const env = createSandboxedTestEnvironment(root, {NODE_ENV:'production',FIRST_WATCHDOG_FIXTURE:'1',FIRST_WATCHDOG_SCENARIO:scenario,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0'})
  const child = Bun.spawn([process.execPath,'--no-env-file','test',fileURLToPath(import.meta.url)],{cwd:root,env,stdin:'ignore',stdout:'pipe',stderr:'pipe',windowsHide:true})
  const timeout = setTimeout(()=>child.kill(),45000)
  try { const [exit,out,err] = await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]); expect(exit,out+err).toBe(0); expect(out+err).toContain('1 pass') } finally { clearTimeout(timeout); child.kill() }
}, 50000)
