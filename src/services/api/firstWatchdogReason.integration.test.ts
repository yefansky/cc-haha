import { expect, test } from 'bun:test'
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
async function run(kind: 'idle-first' | 'max-first' | 'input-first' | 'cancel-first') {
  const controller = new AbortController(), timers: ReturnType<typeof setTimeout>[] = []
  const previous = globalThis.fetch
  let calls = 0, unplanned = 0
  globalThis.fetch = (async () => { unplanned++; throw Error('unexpected network') }) as typeof fetch
  ;(globalThis as any).MACRO = { BUILD_TIME: '' }
  process.env.ANTHROPIC_API_KEY = 'synthetic'
  process.env.CLAUDE_ENABLE_STREAM_WATCHDOG = '1'
  process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = kind === 'idle-first' ? '80' : '1000'
  process.env.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = '1000'
  process.env.CLAUDE_STREAM_MAX_DURATION_MS = kind === 'max-first' ? '80' : '220'
  process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '80'
  process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '0'
  process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
  const send: typeof fetch = async () => {
    calls++
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({ start(stream) {
      const put = (value: string) => { try { stream.enqueue(encoder.encode(value)) } catch {} }
      put(sse('message_start', {type:'message_start',message:{id:'fixture',type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}}))
      if (kind === 'input-first') {
        put(sse('content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'fixture',name:'Write',input:{}}}))
        put(sse('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"value":"'}}))
      } else {
        put(sse('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}}))
        put(sse('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'fixture'}}))
      }
      timers.push(setTimeout(() => { try { stream.close() } catch {} }, 450))
      if (kind === 'cancel-first') timers.push(setTimeout(() => controller.abort(), 40))
    }}), {headers:{'content-type':'text/event-stream'}})
  }
  try {
    enableConfigs()
    const seen: unknown[] = []
    try { for await (const item of queryModelWithStreaming({messages:[createUserMessage({content:'fixture'})],systemPrompt:asSystemPrompt([]),thinkingConfig:{type:'disabled'},tools:[],signal:controller.signal,options:{model:'claude-sonnet-4-5',querySource:'insights',agents:[],isNonInteractiveSession:true,hasAppendSystemPrompt:false,mcpTools:[],getToolPermissionContext:async()=>getEmptyToolPermissionContext(),fetchOverride:send}})) seen.push(item) } catch (error) { if (!controller.signal.aborted) throw error }
    return { text: JSON.stringify(seen), calls, unplanned }
  } finally { for (const timer of timers) clearTimeout(timer); controller.abort(); globalThis.fetch = previous }
}
if (childMode) test.each(([
  ['idle-first', /idle timeout|stream stalled/i], ['max-first', /max duration/i], ['input-first', /tool input generation exceeded/i],
] as const).filter(([kind]) => kind === process.env.FIRST_WATCHDOG_SCENARIO))('%s retains first watchdog cause', async (kind, pattern) => {
  const result = await run(kind)
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.text).toMatch(pattern)
}, 10000)
if (childMode && process.env.FIRST_WATCHDOG_SCENARIO === 'cancel-first') test('user cancellation wins over watchdog timers', async () => {
  const result = await run('cancel-first')
  expect(result.calls).toBe(1); expect(result.unplanned).toBe(0); expect(result.text).not.toMatch(/max duration|idle timeout|tool input generation exceeded/i)
}, 10000)
if (!childMode) test.each(['idle-first', 'max-first', 'input-first', 'cancel-first'] as const)('isolated watchdog scenario %s', async scenario => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/watchdog-first-')
  const env = createSandboxedTestEnvironment(root, {FIRST_WATCHDOG_FIXTURE:'1',FIRST_WATCHDOG_SCENARIO:scenario,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0'})
  const child = Bun.spawn([process.execPath,'--no-env-file','test',fileURLToPath(import.meta.url)],{cwd:root,env,stdin:'ignore',stdout:'pipe',stderr:'pipe',windowsHide:true})
  const timeout = setTimeout(()=>child.kill(),45000)
  try { const [exit,out,err] = await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]); expect(exit,out+err).toBe(0); expect(out+err).toContain('1 pass') } finally { clearTimeout(timeout); child.kill() }
}, 50000)
