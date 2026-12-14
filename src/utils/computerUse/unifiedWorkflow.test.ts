import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const tempRoot = tmpdir()
const script = String.raw`
import { mock } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir,writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import {deflateSync} from 'node:zlib'
const pngChunk=(name,data)=>{const type=Buffer.from(name),joined=Buffer.concat([type,data]);let crc=0xffffffff;for(const byte of joined){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)}const size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE((crc^0xffffffff)>>>0);return Buffer.concat([size,joined,sum])}
const header=Buffer.alloc(13);header.writeUInt32BE(960);header.writeUInt32BE(540,4);header[8]=8;header[9]=6
const fixturePng=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngChunk('IHDR',header),pngChunk('IDAT',deflateSync(Buffer.alloc((960*4+1)*540))),pngChunk('IEND',Buffer.alloc(0))]).toString('base64')
const root=process.env.OWN_SOURCE_ROOT,config=process.env.CLAUDE_CONFIG_DIR
await mkdir(config+'/cc-haha',{recursive:true})
const save=enabled=>writeFile(config+'/cc-haha/computer-use-config.json',JSON.stringify({enabled,authorizedApps:[],grantFlags:{}}))
await save(true)
let held=false
const bridge=await import(root+'/src/utils/computerUse/pythonBridge.ts')
mock.module(root+'/src/utils/computerUse/pythonBridge.ts',()=>({...bridge,hasLegacyHeldInput:()=>held}))
const calls=[],sent=[],compatClicks=[];let mode='normal',currentContext,approvals=0,oldCalls=0
const capture={coordinate_space:'screen_physical_pixels',bounds:{x:-1920,y:0,width:1920,height:1080},target:{kind:'display',index:1,id:'secondary'},window:{id:'w-42',pid:42,title:'Fixture',app_name:'Fixture',bounds:{x:-1800,y:100,width:900,height:700}},displays:[{id:'secondary',bounds:{x:-1920,y:0,width:1920,height:1080},scale:1.5,is_primary:false}]}
const original=await import('node:child_process')
mock.module('node:child_process',()=>({...original,spawn:(binary,args,options)=>{
 const command=args.find(arg=>['session','screenshot','snapshot','list-displays','list-windows','batch','mouse-click'].includes(arg))
 const child=Object.assign(new EventEmitter(),{pid:123456,exitCode:null,stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){queueMicrotask(finish);return true}})
 const finish=()=>{if(child.exitCode!==null)return;child.exitCode=0;child.emit('close',0)}
 const policy=JSON.parse(options.env.CC_HAHA_DESKTOP_POLICY_JSON)
 calls.push({command,args,policy})
 queueMicrotask(()=>{
  child.emit('spawn')
  let response={ok:true,command,data:{}}
  if(command==='session')response.data={session_id:'native-owned'}
  if(command==='list-displays')response.data=capture.displays
  if(command==='list-windows')response.data=[capture.window]
  if(command==='screenshot')response.data={format:'png',data:fixturePng,width:960,height:540,scale_factor:1.5,capture}
  if(command==='snapshot')response.data={snapshot_id:'s-fixture',window:{id:'w-42',title:'Fixture'},ref_count:1,tree:{ref_id:'@s-fixture:e1'}}
  if(command==='batch'){
   assert(args.includes('--stop-on-error'))
   const entries=JSON.parse(args[args.indexOf('batch')+1]);const results=[]
   for(const [index,entry] of entries.entries()){
    if(mode==='repeat'&&index===1)break
    assert.equal(entry.session,'native-owned')
    if(mode==='failure'&&index===1){results.push({ok:false,command:entry.command,index,error:{code:'ACTION_FAILED',message:'fixture rejected',disposition:{delivery:'not_delivered',retry:'safe'}}});break}
    if(mode==='unknown'&&index===1){results.push({ok:false,command:entry.command,index,error:{code:'TIMEOUT',message:'delivery uncertain',disposition:{delivery:'delivery_uncertain',retry:'unsafe'}}});break}
    sent.push(entry)
    results.push({ok:true,command:entry.command,index,data:{disposition:{delivery:'delivered_unverified',retry:'unsafe'},steps:entry.command==='click'?[{outcome:'succeeded',mechanism:'semantic_api'}]:[]}})
   }
   response.data=mode==='repeat'?{results,total_entries:entries.length,completed_entries:results.length,not_started_entries:entries.length-results.length,stopped:{reason:'deadline',after_index:0}}:{results}
   if(mode==='cancel'){currentContext.abortController.abort()}
  }
  child.stdout.write(mode==='lost'&&command==='batch'?'truncated':JSON.stringify(response));finish()
 })
 return child
}}))
mock.module(root+'/src/utils/computerUse/nativeArtifact.ts',()=>({resolveNativeArtifact:async()=>root+'/fake-agent-desktop.exe'}))
const logger={silly(){},debug(){},info(){},warn(){},error(){}}
mock.module(root+'/src/utils/computerUse/hostAdapter.ts',()=>({getComputerUseHostAdapter:()=>({serverName:'computer-use',logger,executor:{capabilities:{platform:'win32',screenshotFiltering:'none',hostBundleId:'fixture'},listInstalledApps:async()=>[],getDisplaySize:async()=>({width:1920,height:1080,originX:-1920,originY:0,scaleFactor:1.5,displayId:0}),listDisplays:async()=>[{width:1920,height:1080,originX:-1920,originY:0,scaleFactor:1.5,displayId:0}],screenshot:async()=>({base64:fixturePng,width:960,height:540,displayWidth:1920,displayHeight:1080,originX:-1920,originY:0,displayId:0}),getCursorPosition:async()=>({x:-1910,y:20}),mouseDown:async()=>{held=true},mouseUp:async()=>{held=false},click:async(x,y)=>compatClicks.push([x,y]),inputBatch:async()=>{oldCalls++;throw Error('new tool reached old helper')}},isDisabled:()=>false,ensureOsPermissions:async()=>({granted:true}),getSubGates:()=>({}),getAutoUnhideEnabled:()=>false,cropRawPatch:()=>null})}))
mock.module(root+'/src/utils/computerUse/gates.ts',()=>({getChicagoCoordinateMode:()=> 'pixels',getChicagoEnabled:()=>true,getChicagoSubGates:()=>({})}))
const {MCPTool}=await import(root+'/src/tools/MCPTool/MCPTool.ts')
const {getEmptyToolPermissionContext}=await import(root+'/src/Tool.ts')
const {hasPermissionsToUseTool}=await import(root+'/src/utils/permissions/permissions.ts')
const {getComputerUseMCPToolOverrides,settleComputerUseCalls}=await import(root+'/src/utils/computerUse/wrapper.tsx')
const {createComputerUseMcpServerForCli}=await import(root+'/src/utils/computerUse/mcpServer.ts')
const {setupComputerUseMCP}=await import(root+'/src/utils/computerUse/setup.ts')
function context(){let state={toolPermissionContext:getEmptyToolPermissionContext(),computerUseMcpState:{allowedApps:[],grantFlags:{}}};return {abortController:new AbortController(),getAppState:()=>state,setAppState:f=>{state=f(state)},setToolJSX:()=>{approvals++;throw Error('unexpected approval')},sendOSNotification(){}}}
const tool=name=>({...MCPTool,name:'mcp__computer-use__'+name,mcpInfo:{serverName:'computer-use',toolName:name},...getComputerUseMCPToolOverrides(name)})
async function run(name,args,ctx){currentContext=ctx;const candidate=tool(name),decision=await hasPermissionsToUseTool(candidate,args,ctx,{},'fixture_'+name);assert.equal(decision.behavior,'allow');const output=await candidate.call(args,ctx);const result=JSON.parse(output.data.find(item=>item.type==='text'&&item.text.startsWith('{')).text);return {result,images:output.data.filter(item=>item.type==='image'),serialized:candidate.mapToolResultToToolResultBlockParam(output.data,'fixture')}}
const ctx=context()
const {Client}=await import('@modelcontextprotocol/sdk/client/index.js')
const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js')
const server=await createComputerUseMcpServerForCli()
const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair()
const client=new Client({name:'unified-fixture',version:'1'})
await Promise.all([server.connect(serverTransport),client.connect(clientTransport)])
const listed=(await client.listTools()).tools
assert.equal(listed.filter(item=>item.name==='computer_batch').length,1)
assert('steps' in listed.find(item=>item.name==='computer_batch').inputSchema.properties)
assert(listed.some(item=>item.name==='desktop'))
await client.close();await server.close()
const allowed=setupComputerUseMCP().allowedTools
for(const name of ['computer_observe','computer_click','computer_type','computer_key','computer_scroll','computer_batch'])assert(allowed.includes('mcp__computer-use__'+name))
await run('computer_observe',{kind:'controls',window_id:'w-42'},ctx)
const coldNativeCalls=calls.length
await run('left_click',{coordinate:[10,20]},ctx)
assert.deepEqual(compatClicks,[[-1910,20]])
assert.equal(calls.length,coldNativeCalls)
await run('left_mouse_down',{},ctx)
const heldScreenshot=await run('screenshot',{},ctx)
assert.equal(heldScreenshot.result.computer_use.route,'compatibility')
const beforeHeld=calls.length
await assert.rejects(()=>tool('computer_key').call({keys:'Enter'},ctx),/Release held/)
assert.equal(calls.length,beforeHeld)
await run('left_mouse_up',{},ctx)
await run('left_click',{coordinate:[100,50]},ctx)
assert.deepEqual(compatClicks.at(-1),[-1720,100])
assert.equal(calls.length,coldNativeCalls)
const oldObserved=(await run('screenshot',{},ctx)).result.observation
const oldPoint={kind:'point',observation_id:oldObserved.observation_id,x:100,y:50}
assert.equal((await run('computer_click',{target:oldPoint},ctx)).result.ok,true)
const freshForOld=(await run('computer_observe',{kind:'screenshot'},ctx)).result.observation
const beforeOld=calls.filter(call=>call.command==='batch').length
const oldClick=await run('left_click',{coordinate:[100,50]},ctx)
assert.equal(oldClick.result.execution.receipts[0].delivery,'delivered')
assert.equal(calls.filter(call=>call.command==='batch').length-beforeOld,1)
assert.equal(sent.at(-1).args.xy,'-1720,100')
const rawObserved=(await run('desktop',{command:'screenshot'},ctx)).result.observation
assert.equal((await run('computer_click',{target:{...oldPoint,observation_id:rawObserved.observation_id}},ctx)).result.ok,true)
assert.equal((await run('computer_click',{target:{...oldPoint,observation_id:freshForOld.observation_id}},ctx)).result.error.code,'observation_stale')
const screenshotOutput=await run('computer_observe',{kind:'screenshot',window_id:'w-42'},ctx)
const observation=screenshotOutput.result.observation
const imageBytes=Buffer.from(screenshotOutput.images[0].source.data,'base64')
assert.equal(imageBytes.readUInt32BE(16),observation.image.width)
assert.equal(imageBytes.readUInt32BE(20),observation.image.height)
assert.equal(observation.image.capture.bounds.width,1920)
assert.equal(observation.image.capture.bounds.x,-1920)
assert.equal(observation.window.window_id,'w-42')
assert(calls.some(call=>call.command==='screenshot'&&call.args.includes('--target-window-id'))) 
const target={kind:'point',observation_id:observation.observation_id,x:100,y:50}
let before=calls.filter(call=>call.command==='batch').length
const normalStart=sent.length
const normal=await run('computer_batch',{observation_id:observation.observation_id,steps:[{action:'click',target},{action:'type',text:'中文输入'},{action:'key',keys:'Enter'}]},ctx)
assert.equal(normal.result.ok,true)
assert.equal(calls.filter(call=>call.command==='batch').length-before,1)
assert.equal(sent[normalStart].args.xy,'-1720,100')
assert.equal(sent[normalStart+1].command,'text-input')
assert.equal(sent[normalStart+1].args.text,'中文输入')
assert.equal(normal.result.receipts[0].route,'keyboard_mouse')
assert.equal(normal.result.receipts[0].effect,'not_verified')
const refreshed=(await run('computer_observe',{kind:'screenshot'},ctx)).result.observation
before=calls.length
const stale=await run('computer_click',{target},ctx)
assert.equal(stale.result.error.code,'observation_stale')
assert.equal(stale.serialized.is_error,true)
assert.equal(calls.length,before)
const controls=(await run('computer_observe',{kind:'controls',window_id:'w-42'},ctx)).result.observation
const staleOldCalls=calls.length,staleOldCompat=compatClicks.length
const staleOldClick=await run('left_click',{coordinate:[100,50]},ctx)
assert.equal(staleOldClick.result.execution.error.code,'observation_stale')
assert.equal(staleOldClick.result.execution.error.delivery,'not_sent')
assert.equal(calls.length,staleOldCalls);assert.equal(compatClicks.length,staleOldCompat)
const ref={kind:'ref',observation_id:controls.observation_id,ref:'@s-fixture:e1'}
assert.equal((await run('computer_click',{target:ref},ctx)).result.receipts[0].route,'uia')
assert.equal(sent.at(-1).args.ref_id,'@s-fixture:e1')
assert.equal((await run('computer_type',{target:ref,text:'追加',mode:'insert'},ctx)).result.receipts[0].route,'keyboard_mouse')
assert.equal(sent.at(-1).command,'type')
assert.equal(sent.at(-1).args.text,'追加')
assert(calls.at(-1).args.includes('--headed'))
assert.equal((await run('computer_type',{target:ref,text:'替换',mode:'replace'},ctx)).result.receipts[0].route,'uia')
assert.equal(sent.at(-1).command,'set-value')
assert.equal(sent.at(-1).args.value,'替换')
assert(!calls.at(-1).args.includes('--headed'))
before=calls.length
assert.equal((await run('computer_click',{target:ref,button:'middle'},ctx)).result.error.delivery,'not_sent')
assert.equal(calls.length,before)
mode=process.env.OWN_SCENARIO
before=sent.length
const failure=mode==='repeat'?await run('computer_key',{keys:'a',repeat:2},ctx):await run('computer_batch',{steps:[{action:'key',keys:'Tab'},{action:'type',text:'输入'},{action:'key',keys:'Enter'}]},ctx)
assert.equal(failure.result.ok,false)
assert.equal(failure.serialized.is_error,true)
if(mode==='lost'){assert.equal(failure.result.remaining,null);assert.equal(failure.result.unconfirmed_steps,3);assert.equal(failure.result.receipts.length,0)}
if(mode==='repeat'){assert.equal(failure.result.completed,0);assert.equal(failure.result.receipts[0].delivery,'unknown');assert.deepEqual(failure.result.receipts[0].native_progress,{expected_commands:2,returned_commands:1,completed_commands:1});assert.equal(sent.length-before,1)}
if(!['cancel','lost','repeat'].includes(mode)){
 assert.equal(failure.result.failed_index,1)
 assert.equal(failure.result.remaining,1)
 assert.equal(failure.result.receipts[1].delivery,mode==='unknown'?'unknown':'not_sent')
 assert.equal(sent.length-before,1)
}
let cleanup='confirmed'
try{await settleComputerUseCalls(ctx.abortController.signal)}catch(error){
 assert(['cancel','lost'].includes(mode));assert(String(error).includes('cleanup is unconfirmed'));cleanup='retained'
 const callCount=calls.length
 await assert.rejects(()=>tool('computer_key').call({keys:'Enter'},context()))
 assert.equal(calls.length,callCount)
}
assert(calls.some(call=>call.command==='session'&&call.args.includes('end')))
const other={...MCPTool,name:'mcp__unrelated-service__key',mcpInfo:{serverName:'unrelated-service',toolName:'key'}}
assert.equal((await hasPermissionsToUseTool(other,{},context(),{},'other')).behavior,'ask')
const denied=context();denied.getAppState().toolPermissionContext.alwaysDenyRules={session:['mcp__computer-use__*']}
assert.equal((await hasPermissionsToUseTool(tool('computer_key'),{keys:'Enter'},denied,{},'deny')).behavior,'deny')
const asked=context();asked.getAppState().toolPermissionContext.alwaysAskRules={session:['mcp__computer-use__computer_key']}
assert.equal((await hasPermissionsToUseTool(tool('computer_key'),{keys:'Enter'},asked,{},'ask')).behavior,'ask')
const originalPlatform=Object.getOwnPropertyDescriptor(process,'platform')
Object.defineProperty(process,'platform',{value:'darwin',configurable:true})
try{assert.equal(getComputerUseMCPToolOverrides('computer_key').checkPermissions,undefined)}finally{Object.defineProperty(process,'platform',originalPlatform)}
await save(false)
assert.equal((await hasPermissionsToUseTool(tool('computer_key'),{keys:'Enter'},context(),{},'disabled')).behavior,'deny')
assert.equal(approvals,0);assert.equal(oldCalls,0)
console.log(JSON.stringify({scenario:mode,oldCalls,approvals,batches:calls.filter(call=>call.command==='batch').length,cleanup,otherMcp:'ask'}))
`

for (const scenario of ['failure', 'unknown', 'cancel', 'lost', 'repeat']) test.skipIf(process.platform !== 'win32')(`formal computer tools use the production wrapper and native launcher: ${scenario}`, async () => {
  const directory = await mkdtemp(join(tempRoot, 'cc-haha-unified-workflow-' + scenario + '-'))
  const root = resolve(import.meta.dir, '../../..')
  const env: Record<string, string> = { OWN_SOURCE_ROOT: root, OWN_SCENARIO: scenario, CLAUDE_CONFIG_DIR: join(directory, 'config'), USERPROFILE: join(directory, 'profile'), TEMP: directory, TMP: directory, TMPDIR: directory }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload', join(root, 'preload.ts'), '-e', script], { cwd: root, env, stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 25_000)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timer))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout)).toMatchObject({ scenario, oldCalls: 0, approvals: 0, cleanup: ['cancel', 'lost'].includes(scenario) ? 'retained' : 'confirmed', otherMcp: 'ask' })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)
