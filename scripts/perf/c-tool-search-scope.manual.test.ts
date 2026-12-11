import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

// JavaScript fetch guard and local stub are not OS or Python network isolation.
const event = (name: string, value: unknown) => `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`
function reply(block: any) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start',{type:'message_start',message:{id:'synthetic-c',type:'message',role:'assistant',model:'deepseek-v4.1-flash-1017',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}}),
    event('content_block_start',{type:'content_block_start',index:0,content_block:tool ? {...block,input:{}} : {type:'text',text:''}}),
    event('content_block_delta',{type:'content_block_delta',index:0,delta:tool ? {type:'input_json_delta',partial_json:JSON.stringify(block.input)} : {type:'text_delta',text:block.text}}),
    event('content_block_stop',{type:'content_block_stop',index:0}),
    event('message_delta',{type:'message_delta',delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:1}}),
    event('message_stop',{type:'message_stop'}),
  ].join('')
}

test('scoped proxy search discovers MCP then tracks one GBK Bash write', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/c-tool-search-')
  const home=join(root,'home'), workspace=join(root,'workspace'), config=join(home,'.claude')
  await mkdir(config,{recursive:true}); await mkdir(workspace,{recursive:true})
  const target=join(workspace,'gbk.txt'), targetArg=target.replaceAll('\\','/'), calls=join(root,'mcp-calls.txt')
  await writeFile(target,Buffer.from([0xd6,0xd0])); await writeFile(calls,'')
  const python=Bun.which('python')?.replaceAll('\\','/')
  if (!python || /['"]/.test(python) || /['"]/.test(targetArg)) throw new Error('Unsafe fixture path')
  const command=`'${python}' -c "from pathlib import Path;p=Path(r'${targetArg}');p.write_bytes(p.read_bytes()+bytes([0xb9,0xfa]))"`
  const mcpPath=join(root,'mcp.json')
  await writeFile(mcpPath,JSON.stringify({mcpServers:{fixture:{type:'stdio',command:process.execPath,args:['--no-env-file',resolve('scripts/perf/c-tool-search-mcp.ts')],env:{MCP_FIXTURE_LOG:calls}}}}))
  const oldConfig=process.env.CLAUDE_CONFIG_DIR, oldFetch=globalThis.fetch
  process.env.CLAUDE_CONFIG_DIR=config
  let runtime: Awaited<ReturnType<typeof import('../../src/server/services/headlessProviderRuntime.js').createHeadlessProviderRuntime>> | undefined
  let child: ReturnType<typeof Bun.spawn> | undefined
  const requests: Array<{beta:string|null; body:any}> = []
  try {
    const {createHeadlessProviderRuntime}=await import('../../src/server/services/headlessProviderRuntime.js')
    const model='deepseek-v4.1-flash-1017', base='https://aihub.seasungame.com/aidirect', endpoint=base+'/v1/messages'
    globalThis.fetch=(async (input: any, init?: any) => {
      const url=input instanceof Request ? input.url : String(input)
      if (url !== endpoint) throw new Error('Synthetic upstream blocked unexpected network target')
      const body=JSON.parse(String(init?.body)), beta=new Headers(init?.headers).get('anthropic-beta')
      requests.push({beta,body})
      const step=requests.length
      const block=step===1 ? {type:'tool_use',id:'c-search',name:'ToolSearch',input:{query:'select:mcp__fixture__ping'}} :
        step===2 ? {type:'tool_use',id:'c-mcp',name:'mcp__fixture__ping',input:{}} :
        step===3 ? {type:'tool_use',id:'c-bash',name:'Bash',input:{command,file_changes:{file_paths:[targetArg]}}} :
        {type:'text',text:'SYNTHETIC_C_DONE'}
      return new Response(reply(block),{headers:{'content-type':'text/event-stream'}})
    }) as typeof fetch
    const provider:any={id:'synthetic',presetId:'seasun',name:'synthetic',apiKey:'synthetic-key',baseUrl:base,apiFormat:'openai_responses',models:{main:model,haiku:model,sonnet:model,opus:model},modelCatalog:[{id:model,capabilities:[],transport:{apiFormat:'anthropic',endpoint}}]}
    const env:Record<string,string>={}
    for(const key of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT']) if(process.env[key]) env[key]=process.env[key]!
    Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home,XDG_STATE_HOME:home,CLAUDE_CONFIG_DIR:config,TEMP:root,TMP:root,TMPDIR:root,CI:'1',NODE_ENV:'production',CC_HAHA_SKIP_DOTENV:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',CC_HAHA_DESKTOP_AWAIT_MCP:'1',CC_HAHA_DESKTOP_AWAIT_MCP_TIMEOUT_MS:'10000'})
    if(process.platform==='win32' && Bun.which('git')) env.CLAUDE_CODE_SHELL=resolve(dirname(Bun.which('git')!), '../bin/bash.exe')
    runtime=await createHeadlessProviderRuntime(provider,model,workspace,env)
    const runtimeEnv=runtime.env as Record<string,string>
    runtimeEnv.CC_HAHA_TEST_PORT=new URL(runtimeEnv.ANTHROPIC_BASE_URL).port
    // The independent CLI defaults to no history; exercise Desktop's persisted session and checkpoint settings.
    runtimeEnv.CLAUDE_CODE_SKIP_PROMPT_HISTORY='0'
    runtimeEnv.CLAUDE_CODE_EAGER_FLUSH='1'
    runtimeEnv.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING='1'
    const sessionId=randomUUID()
    child=Bun.spawn([process.execPath,'--no-env-file','--feature=TRANSCRIPT_CLASSIFIER','--preload='+resolve('scripts/perf/offline-network-guard.js'),'--preload='+resolve('preload.ts'),resolve('src/entrypoints/cli.tsx'),'--no-computer-use','--session-id',sessionId,'--mcp-config',mcpPath,'--strict-mcp-config','--allowedTools','ToolSearch,mcp__fixture__ping,Bash,Read','--output-format','stream-json','--verbose','-p','Run synthetic MCP and file fixture.'],{cwd:workspace,env:runtimeEnv,stdin:'ignore',stdout:'pipe',stderr:'pipe',windowsHide:true})
    const [out,err,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited])
    await writeFile(join(root,'synthetic-summary.json'),JSON.stringify({exit,stderr:err.slice(0,4000),out:out.slice(-10000),requests:requests.map(({beta,body})=>({beta,tools:body.tools?.map((tool:any)=>tool.name),messages:body.messages}))},null,2))
    expect(exit).toBe(0); expect(out).toContain('SYNTHETIC_C_DONE'); expect(requests).toHaveLength(4)
    expect(requests.every(request=>request.beta?.split(',').map(x=>x.trim()).includes('advanced-tool-use-2025-11-20'))).toBe(true)
    expect(requests[0]!.body.tools.some((tool:any)=>tool.name==='ToolSearch')).toBe(true)
    expect(requests[1]!.body.tools.some((tool:any)=>tool.name==='mcp__fixture__ping')).toBe(true)
    expect(await readFile(calls,'utf8')).toBe('ping\n')
    expect(await readFile(target)).toEqual(Buffer.from([0xd6,0xd0,0xb9,0xfa]))
    const {sessionService}=await import('../../src/server/services/sessionService.js')
    const {handleSessionsApi}=await import('../../src/server/api/sessions.js')
    const persisted=await sessionService.getSessionMessagesWithEvidence(sessionId)
    const result=persisted.messages.find(message=>message.type==='tool_result' && (message.toolUseResult as any)?.fileChangeReport)
    const reportText=(result?.toolUseResult as any)?.fileChangeReport as string
    expect(reportText).toContain('file_changes_report:')
    const report=JSON.parse(reportText.split('file_changes_report: ')[1]!.split('\n')[0]!)
    expect(report.reported.map((p:string)=>p.replaceAll('\\','/').toLowerCase())).toEqual([targetArg.toLowerCase()])
    const url=new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
    const response=await handleSessionsApi(new Request(url),url,['api','sessions',sessionId,'turn-checkpoints'])
    expect(response.status).toBe(200)
    const data=await response.json() as any
    expect(data.checkpoints.flatMap((item:any)=>item.reportedFiles).map((p:string)=>p.replaceAll('\\','/').toLowerCase())).toContain(targetArg.toLowerCase())
  } finally {
    child?.kill(); runtime?.dispose(); globalThis.fetch=oldFetch
    if(oldConfig===undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR=oldConfig
    console.log(`Synthetic fixture retained: ${root}`)
  }
},120000)
