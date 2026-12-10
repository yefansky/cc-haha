import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

// Only synthetic JSONL turns and loopback provider responses are used. The
// child process preloads the existing JavaScript network guard; that guard is
// not an OS-level network sandbox and does not constrain Python or subprocesses.
const event = (name: string, value: unknown) => `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`
function reply(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', {type:'message_start',message:{id:'cross-turn-fixture',type:'message',role:'assistant',model:'claude-sonnet-4-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}}),
    event('content_block_start', {type:'content_block_start',index:0,content_block:tool ? {...block,input:{}} : {type:'text',text:''}}),
    event('content_block_delta', {type:'content_block_delta',index:0,delta:tool ? {type:'input_json_delta',partial_json:JSON.stringify(block.input)} : {type:'text_delta',text:block.text}}),
    event('content_block_stop', {type:'content_block_stop',index:0}),
    event('message_delta', {type:'message_delta',delta:{stop_reason:tool ? 'tool_use' : 'end_turn',stop_sequence:null},usage:{output_tokens:1}}),
    event('message_stop', {type:'message_stop'}),
  ].join('')
}
function deferred() { let release!: () => void; const promise = new Promise<void>(r => { release = r }); return { promise, release } }
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise,new Promise<never>((_,reject) => { timer=setTimeout(() => reject(new Error('fixture deadline exceeded')),ms) })]) }
  finally { if (timer) clearTimeout(timer) }
}
const messageText = (message: any): string => typeof message?.content === 'string' ? message.content : Array.isArray(message?.content) ? message.content.filter((block: any) => block?.type === 'text').map((block: any) => block.text).join('\n') : ''
const userLine = (content: string) => JSON.stringify({ type:'user',session_id:'',message:{role:'user',content},parent_tool_use_id:null }) + '\n'

test('background PowerShell Python edits GBK after a second user turn', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/n34-cross-turn-')
  const home = join(root,'home'), workspace = join(root,'workspace')
  await mkdir(home,{recursive:true}); await mkdir(workspace,{recursive:true})
  const target = join(workspace,'gbk.txt'), targetArg = target.replaceAll('\\','/')
  const original = Buffer.from([0xd6,0xd0,0xce,0xc4]), changed = Buffer.from([0xd6,0xd0,0xce,0xc4,0xb9,0xfa])
  const python = Bun.which('python')?.replaceAll('\\','/')
  if (!python || /['"']/.test(python) || /['"']/.test(targetArg)) throw new Error('Unsafe fixture path')
  const command = `& '${python}' -c "from pathlib import Path;p=Path(r'${targetArg}');p.write_bytes(p.read_bytes()+bytes([0xb9,0xfa]))"`
  await writeFile(target,original)
  const neighbor = join(workspace,'neighbor.txt'); await writeFile(neighbor,'fixture-neighbor')
  const firstPrompt = 'N34 first user starts the background task.'
  const secondPrompt = 'N34 second user turn has actually started.'
  const agentPrompt = 'N34 background GBK shell task.'
  const parentFirstFinished = deferred(), secondTurnRequested = deferred(), childEditWaiting = deferred(), releaseEdit = deferred(), childFinished = deferred()
  const parentRequests: any[] = [], childRequests: any[] = []
  let secondRequestSeen = false, editResponseReleasedAfterSecond = false
  const server = Bun.serve({ hostname:'127.0.0.1', port:0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path',{status:404})
    const body: any = await request.json()
    const isChild = body.messages.some((message: any) => message.role === 'user' && messageText(message).includes(agentPrompt))
    const requests = isChild ? childRequests : parentRequests; requests.push(body)
    let block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }
    if (isChild && requests.length === 1) block = {type:'tool_use',id:'n34-read',name:'Read',input:{file_path:targetArg}}
    else if (isChild && requests.length === 2) {
      childEditWaiting.release(); await releaseEdit.promise
      editResponseReleasedAfterSecond = secondRequestSeen
      block = {type:'tool_use',id:'n34-edit',name:'PowerShell',input:{command,file_changes:{file_paths:['gbk.txt']}}}
    } else if (isChild) { childFinished.release(); block={type:'text',text:'N34 child finished.'} }
    else if (body.messages.some((message: any) => message.role === 'user' && messageText(message).includes(secondPrompt))) {
      secondRequestSeen = true; secondTurnRequested.release()
      block = {type:'text',text:'N34 second turn acknowledged.'}
    } else if (requests.length === 1) block = {type:'tool_use',id:'n34-agent',name:'Agent',input:{description:'N34 edit',prompt:agentPrompt,subagent_type:'general-purpose',run_in_background:true}}
    else { parentFirstFinished.release(); block={type:'text',text:'N34 first turn acknowledged.'} }
    return new Response(reply(block),{headers:{'content-type':'text/event-stream'}})
  } })
  const env: Record<string,string> = {}
  for (const key of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT']) if (process.env[key]) env[key]=process.env[key]!
  Object.assign(env,{ HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home,XDG_STATE_HOME:home,CLAUDE_CONFIG_DIR:join(home,'.claude'),TEMP:root,TMP:root,TMPDIR:root,CALLER_DIR:workspace,PWD:workspace,CI:'1',CLAUDE_CODE_USE_POWERSHELL_TOOL:'1',NODE_ENV:'production',CC_HAHA_SKIP_DOTENV:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_SKIP_PROMPT_HISTORY:'0',DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',ENABLE_TOOL_SEARCH:'true',ANTHROPIC_API_KEY:'fake-loopback-key',ANTHROPIC_BASE_URL:`http://127.0.0.1:${server.port}`,ANTHROPIC_MODEL:'claude-sonnet-4-5',CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING:'1',CC_HAHA_TEST_PORT:String(server.port) })
  if (process.platform === 'win32' && Bun.which('git')) env.CLAUDE_CODE_SHELL = resolve(dirname(Bun.which('git')!), '../bin/bash.exe')
  const sessionId = randomUUID(), oldConfig = process.env.CLAUDE_CONFIG_DIR, oldFetch = globalThis.fetch
  let processHandle: ReturnType<typeof Bun.spawn> | undefined
  try {
    processHandle = Bun.spawn([process.execPath,'--no-env-file','--feature=TRANSCRIPT_CLASSIFIER','--preload='+resolve('scripts/perf/offline-network-guard.js'),'--preload='+resolve('preload.ts'),resolve('src/entrypoints/cli.tsx'),'--no-computer-use','--session-id',sessionId,'--allowedTools','Agent,Read,PowerShell','--input-format','stream-json','--output-format','stream-json','--verbose','-p'],{cwd:workspace,env,stdin:'pipe',stdout:'pipe',stderr:'pipe',windowsHide:true})
    const stdout = new Response(processHandle.stdout).text(), stderr = new Response(processHandle.stderr).text()
    processHandle.stdin.write(userLine(firstPrompt)); await processHandle.stdin.flush()
    await within(Promise.all([parentFirstFinished.promise,childEditWaiting.promise]),45000)
    expect(await readFile(target)).toEqual(original)
    processHandle.stdin.write(userLine(secondPrompt)); await processHandle.stdin.flush()
    await within(secondTurnRequested.promise,45000)
    // QueryEngine establishes its user snapshot before issuing the second model request.
    expect(secondRequestSeen).toBe(true); expect(await readFile(target)).toEqual(original)
    releaseEdit.release(); await within(childFinished.promise,45000)
    expect(editResponseReleasedAfterSecond).toBe(true)
    const diagnosticBlocks = childRequests.flatMap((request: any) => request.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : []))
    const diagnosticResult = diagnosticBlocks.find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'n34-edit')
    await writeFile(join(root,'synthetic-tool-result.json'), JSON.stringify({ toolNames: (childRequests[1]?.tools ?? []).map((tool: any) => tool.name), result: diagnosticResult ?? null }, null, 2))
    expect(await readFile(target)).toEqual(changed); expect(await readFile(neighbor,'utf8')).toBe('fixture-neighbor')
    const blocks = (request: any) => request.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const editResult = blocks(childRequests[2]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'n34-edit')
    expect(editResult).toBeDefined(); expect(editResult.is_error).not.toBe(true)
    processHandle.stdin.end()
    const [out,err,exit] = await within(Promise.all([stdout,stderr,processHandle.exited]),45000)
    if (exit !== 0) throw new Error(`fixture exit=${exit}; error=${err.slice(0,300)}`)
    expect(out).toContain('N34 second turn acknowledged.')
    process.env.CLAUDE_CONFIG_DIR = join(home,'.claude')
    globalThis.fetch = (async () => { throw new Error('Unexpected global network access') }) as typeof fetch
    const { sessionService } = await import('../../src/server/services/sessionService.js')
    const { handleSessionsApi } = await import('../../src/server/api/sessions.js')
    const persisted = await sessionService.getSessionMessagesWithEvidence(sessionId)
    const first = persisted.messages.find(message => message.type === 'user' && message.content === firstPrompt)
    const second = persisted.messages.find(message => message.type === 'user' && message.content === secondPrompt)
    expect(first).toBeDefined(); expect(second).toBeDefined(); expect(first!.id).not.toBe(second!.id)
    const url = new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
    const response = await handleSessionsApi(new Request(url),url,['api','sessions',sessionId,'turn-checkpoints'])
    expect(response.status).toBe(200)
    const body = await response.json() as {checkpoints:Array<{code:{filesChanged:string[]};reportedFiles:string[]}>}
    const files = body.checkpoints.flatMap(item => [...item.code.filesChanged,...item.reportedFiles]).map(path => path.replaceAll('\\','/').toLowerCase())
    expect(files).toContain(targetArg.toLowerCase())
    const resultEntry = persisted.messages.find(message => message.parentToolUseId === 'n34-agent' && message.type === 'tool_result' && (message.toolUseResult as any)?.backgroundOperations?.length)
    expect(resultEntry).toBeDefined()
    const operations = (resultEntry!.toolUseResult as any).backgroundOperations
    expect(operations).toHaveLength(1)
    const evidence = operations[0]
    expect(evidence.version).toBe(1); expect(evidence.kind).toBe('shell_file'); expect(evidence.status).toBe('captured')
    expect(evidence.filePath.replaceAll('\\','/').toLowerCase()).toBe(targetArg.toLowerCase())
    expect(evidence.userMessageId).toBe(second!.id)
    expect(evidence.userMessageId).not.toBe(first!.id)
    expect(evidence.sessionId).toBe(sessionId)
    expect(evidence.executionCwd.replaceAll('\\','/').toLowerCase()).toBe(workspace.replaceAll('\\','/').toLowerCase())
    expect(evidence.beforeSha256).toBe(createHash('sha256').update(original).digest('hex'))
    expect(evidence.afterSha256).toBe(createHash('sha256').update(changed).digest('hex'))
    expect(await readFile(join(home,'.claude','file-history',sessionId,evidence.backupFileName))).toEqual(original)
    const listUrl = new URL(`http://127.0.0.1/api/sessions/${sessionId}/background-operations`)
    const list = await handleSessionsApi(new Request(listUrl),listUrl,['api','sessions',sessionId,'background-operations'])
    expect(list.status).toBe(200)
    expect((await list.json() as any).operations).toEqual([{ operationId: evidence.operationId, agentId: evidence.agentId, parentToolUseId: 'n34-agent', userMessageId: second!.id, filePath: evidence.filePath, status: 'captured', kind: 'shell_file' }])
    // A pre-feature transcript has no operation metadata and yields an empty list.
    const loadEvidence = sessionService.getSessionMessagesWithEvidence
    try {
      ;(sessionService as any).getSessionMessagesWithEvidence = async () => ({ transcriptEvidenceComplete: true, messages: [{ type: 'user', id: 'legacy-user', content: 'legacy' }] })
      const legacy = await handleSessionsApi(new Request(listUrl),listUrl,['api','sessions',sessionId,'background-operations'])
      expect(legacy.status).toBe(200); expect((await legacy.json() as any).operations).toEqual([])
    } finally { (sessionService as any).getSessionMessagesWithEvidence = loadEvidence }
    const operationUrl = new URL(`http://127.0.0.1/api/sessions/${sessionId}/background-operations/${evidence.operationId}`)
    const segments = ['api','sessions',sessionId,'background-operations',evidence.operationId]
    const preview = await handleSessionsApi(new Request(operationUrl),operationUrl,segments)
    expect(preview.status).toBe(200)
    expect((await preview.json() as any).restoreAvailable).toBe(true)
    const userChanged = Buffer.from([0xd6,0xd0,0xb9,0xfa,0x21])
    await writeFile(target,userChanged)
    const conflict = await handleSessionsApi(new Request(operationUrl,{method:'POST'}),operationUrl,segments)
    expect(conflict.status).toBe(409); expect(await readFile(target)).toEqual(userChanged)
    await writeFile(target,changed)
    const restored = await handleSessionsApi(new Request(operationUrl,{method:'POST'}),operationUrl,segments)
    expect(restored.status).toBe(200); expect((await restored.json() as any).restored).toBe(true)
    expect(await readFile(target)).toEqual(original); expect(await readFile(neighbor,'utf8')).toBe('fixture-neighbor')
  } finally {
    releaseEdit.release(); processHandle?.kill(); server.stop(true); globalThis.fetch=oldFetch
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR=oldConfig
    console.log(`Synthetic fixture retained: ${root}`)
  }
},120000)
