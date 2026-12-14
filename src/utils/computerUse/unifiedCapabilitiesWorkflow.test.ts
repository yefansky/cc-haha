import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = String.raw`
import {mock} from 'bun:test'
import assert from 'node:assert/strict'
import {mkdir,writeFile} from 'node:fs/promises'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {deflateSync} from 'node:zlib'
const root=process.env.OWN_SOURCE_ROOT,config=process.env.CLAUDE_CONFIG_DIR
await mkdir(config+'/cc-haha',{recursive:true})
const save=async(flags={},enabled=true)=>writeFile(config+'/cc-haha/computer-use-config.json',JSON.stringify({enabled,authorizedApps:[],grantFlags:flags}))
await save()
const chunk=(name,data)=>{const type=Buffer.from(name),body=Buffer.concat([type,data]);let crc=0xffffffff;for(const byte of body){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)}const size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE((crc^0xffffffff)>>>0);return Buffer.concat([size,body,sum])}
const png=(width,height)=>{const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc((width*4+1)*height))),chunk('IEND',Buffer.alloc(0))]).toString('base64')}
const image=png(960,540),detail=png(200,100),native=[],legacy=[]
let held=false,mode='normal',openStatus='restored'
const originalCapture={coordinate_space:'screen_physical_pixels',bounds:{x:-1920,y:100,width:1920,height:1080},target:{kind:'display',index:1,id:'secondary'},window:{id:'w-1',pid:7,bounds:{x:-1800,y:150,width:800,height:700}},surfaces:[{kind:'menu',window_id:'menu-1',bounds:{x:-1800,y:150,width:100,height:100}}],displays:[{id:'secondary',bounds:{x:-1920,y:100,width:1920,height:1080},scale:1.5,is_primary:false}]}
const cp=await import('node:child_process'),forbidden=()=>{throw Error('real OS process is forbidden')}
mock.module('node:child_process',()=>({...cp,spawnSync:forbidden,execFile:forbidden,execFileSync:forbidden,spawn:(binary,args,options)=>{
 assert.equal(binary,root+'/fake-agent-desktop.exe')
 const names=['session','screenshot','snapshot','list-windows','list-apps','list-displays','focus-window','restore','wait','batch','clipboard-get','clipboard-set','clipboard-clear']
 const command=args.find(arg=>names.includes(arg));assert(command,'unexpected fake CLI '+JSON.stringify(args))
 const binding=args.includes('--observation')?JSON.parse(args[args.indexOf('--observation')+1]):undefined
 const policy=JSON.parse(options.env.CC_HAHA_DESKTOP_POLICY_JSON);native.push({command,args,binding,policy})
 const child=Object.assign(new EventEmitter(),{pid:123456,exitCode:null,stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){return true}})
 queueMicrotask(()=>{child.emit('spawn');let response={ok:true,command,data:{}}
  if(command==='session')response.data={session_id:'native-owned'}
  if(command==='list-displays')response.data=originalCapture.displays
  if(command==='list-windows')response.data=[originalCapture.window]
  if(command==='list-apps')response.data=[{name:'Fixture'}]
  if(command==='screenshot'){
   if(mode==='capture-fail')response={ok:false,command,error:{code:'CAPTURE',message:'fixture capture failed',disposition:{delivery:'not_delivered'}}}
   else{const capture=structuredClone(originalCapture);if(!args.includes('--target-window-id')){delete capture.window;delete capture.surfaces}response.data={data:image,format:'png',width:960,height:540,capture}}
  }
  if(command==='snapshot')response.data={snapshot_id:'s-ready',window:{id:'w-1',title:'Fixture'},ref_count:1}
  if(command==='wait'&&args.includes('--text'))response.data={found:true,snapshot_id:'s-wait',ref:'@s-wait:e1',elapsed_ms:1}
  if(command==='wait'&&mode==='wait-timeout')response={ok:false,command,error:{code:'TIMEOUT',message:'fixture deadline',disposition:{delivery:'not_delivered'}}}
  if(command==='batch'){
   const entries=JSON.parse(args[args.indexOf('batch')+1]);assert(args.includes('--stop-on-error'))
   response.data={results:entries.map((entry,index)=>({ok:true,command:entry.command,index,data:{disposition:{delivery:'delivered_unverified'}}}))}
   if(mode==='stale'||mode==='partial')response.data={results:[{ok:false,command:entries[0].command,index:0,error:{code:'STALE_REF',message:'changed',details:{kind:'observation_stale',reason:mode==='stale'?'point_occluded':'keyboard_focus_changed',input:{requested_events:2,accepted_events:mode==='partial'?1:0}},disposition:{delivery:mode==='partial'?'delivery_uncertain':'not_delivered'}}}]}
  }
  if(command.startsWith('clipboard-')){const flag=command==='clipboard-get'?'clipboardRead':'clipboardWrite';if(!policy.grantFlags[flag])response={ok:false,command,error:{code:'POLICY_DENIED',message:flag,disposition:{delivery:'not_delivered'}}};else response.data={text:'fixture clipboard',disposition:{delivery:'delivered_unverified'}}}
  if(command==='wait'&&mode==='wait-cancel')ctx.abortController.abort()
  child.stdout.write(JSON.stringify(response));child.exitCode=0;child.emit('close',0)
 });return child
}}))
mock.module(root+'/src/utils/computerUse/nativeArtifact.ts',()=>({resolveNativeArtifact:async()=>root+'/fake-agent-desktop.exe'}))
mock.module(root+'/src/utils/computerUse/pythonBridge.ts',()=>({hasLegacyHeldInput:()=>held,isLegacyComputerUseIsolated:()=>false,cleanupLegacyComputerUseAfterTurn:async()=>{},callPythonHelper:async(command,payload)=>{
 payload=JSON.parse(JSON.stringify(payload)) // Match the bridge's actual JSON wire, including numeric zero.
 if(command==='scroll'){legacy.push(['helper-scroll',payload]);return null}
 if(command==='input_batch'){legacy.push(['helper-batch',payload]);return {completed:payload.actions.map((entry,index)=>({index,command:entry.command})),remaining:0}}
 throw Error('unexpected helper '+command)
},withLegacyTemporaryClipboard:forbidden}))
const geometry={width:1920,height:1080,originX:-1920,originY:100,scaleFactor:1.5,displayId:2}
const executor={capabilities:{platform:'win32',screenshotFiltering:'none',hostBundleId:'fixture'},listInstalledApps:async()=>[{bundleId:'fixture.exe',displayName:'Fixture'}],listDisplays:async()=>[geometry],getDisplaySize:async()=>geometry,
 openApp:async app=>{legacy.push(['open',app]);return {status:openStatus,foreground:openStatus==='restored'}},
 screenshot:async()=>{legacy.push(['screenshot']);return {base64:image,width:960,height:540,displayWidth:1920,displayHeight:1080,originX:-1920,originY:100,displayId:2}},
 getCursorPosition:async()=>({x:-1720,y:200}),mouseDown:async()=>{held=true;legacy.push(['down'])},mouseUp:async()=>{held=false;legacy.push(['up'])},
 moveMouse:async(x,y)=>legacy.push(['move',x,y]),holdKey:async(keys,ms)=>legacy.push(['hold',keys,ms]),drag:async(from,to)=>legacy.push(['drag',from,to]),
 zoom:async(region,apps,display)=>{legacy.push(['zoom',region,display]);return {base64:detail,width:200,height:100}},
 inputBatch:async actions=>{legacy.push(['batch',actions]);return {completed:actions.map((entry,index)=>({index,ok:true}))}},
 getFrontmostApp:forbidden,appUnderPoint:forbidden}
mock.module(root+'/src/utils/computerUse/hostAdapter.ts',()=>({getComputerUseHostAdapter:()=>({serverName:'computer-use',logger:{debug(){},warn(){},info(){},error(){},silly(){}},executor,isDisabled:()=>false,ensureOsPermissions:async()=>({granted:true}),getSubGates:()=>({pixelValidation:false,hideBeforeAction:false,clipboardGuard:false}),getAutoUnhideEnabled:()=>false,cropRawPatch:()=>null})}))
mock.module(root+'/src/utils/computerUse/gates.ts',()=>({getChicagoEnabled:()=>true,getChicagoCoordinateMode:()=> 'pixels',getChicagoSubGates:()=>({})}))
const {getComputerUseMCPToolOverrides,settleComputerUseCalls}=await import(root+'/src/utils/computerUse/wrapper.tsx')
const {MCPTool}=await import(root+'/src/tools/MCPTool/MCPTool.ts'),{getEmptyToolPermissionContext}=await import(root+'/src/Tool.ts')
const {hasPermissionsToUseTool}=await import(root+'/src/utils/permissions/permissions.ts')
const {buildUnifiedComputerUseTools}=await import(root+'/src/utils/computerUse/unifiedProtocol.ts')
let state={toolPermissionContext:getEmptyToolPermissionContext(),computerUseMcpState:{allowedApps:[],grantFlags:{}}}
const ctx={abortController:new AbortController(),getAppState:()=>state,setAppState:f=>{state=f(state)},setToolJSX:forbidden,sendOSNotification(){}}
const tool=name=>({...MCPTool,name:'mcp__computer-use__'+name,mcpInfo:{serverName:'computer-use',toolName:name},...getComputerUseMCPToolOverrides(name)})
const call=async(name,args)=>{const output=await tool(name).call(args,ctx);return JSON.parse(output.data.find(item=>item.type==='text'&&item.text.startsWith('{')).text)}
const observe=async extra=>(await call('computer_observe',{kind:'screenshot',...extra})).observation
const {createCliExecutor}=await import(root+'/src/utils/computerUse/executor.ts')
const productionExecutor=createCliExecutor({getMouseAnimationEnabled:()=>false,getHideBeforeActionEnabled:()=>false})
executor.scroll=productionExecutor.scroll;executor.inputBatch=productionExecutor.inputBatch
assert.equal(buildUnifiedComputerUseTools().length,11)
await call('computer_observe',{kind:'apps',app:'Fixture'});assert.deepEqual(native.at(-1).args.slice(-2),['--app','Fixture'])
await call('computer_window',{action:'activate',window_id:'w-1'});assert.equal(native.filter(x=>x.command==='focus-window').length,1)
await call('computer_window',{action:'restore',window_id:'w-1'});assert.equal(native.filter(x=>x.command==='restore').length,1)
for(const status of ['restored','activation_unconfirmed','launched']){openStatus=status;const output=await call('computer_window',{action:'open',app:'Fixture'});assert.equal(output.data.status,status);assert.equal(output.ok,status!=='activation_unconfirmed')}
let observation=await observe({window_id:'w-1'}),target={kind:'point',observation_id:observation.observation_id,x:100,y:50}
let before=native.length
assert.equal((await call('computer_batch',{observation_id:observation.observation_id,steps:[{action:'click',target},{action:'type',text:'中文'},{action:'scroll',target,direction:'down',amount:3}]})).ok,true)
assert.equal(native.length-before,1);assert.deepEqual(native.at(-1).binding,{observation_id:observation.observation_id,capture:originalCapture})
let entries=JSON.parse(native.at(-1).args[native.at(-1).args.indexOf('batch')+1]);assert.equal(entries[0].args.xy,'-1720,200');assert.equal(entries[1].args.text,'中文');assert.equal(entries[1].args.window_id,'w-1')
for(const direction of ['up','down','left','right'])for(const amount of [0,3]){
 await call('computer_scroll',{target,direction,amount});const direct=JSON.parse(native.at(-1).args[native.at(-1).args.indexOf('batch')+1])[0]
 const expectedY=amount===0?0:direction==='up'?amount:direction==='down'?-amount:0,expectedX=amount===0?0:direction==='left'?-amount:direction==='right'?amount:0
 assert.equal(direct.args.dy,expectedY);assert.equal(direct.args.dx,expectedX)
 const nativeBefore=native.length,legacyBefore=legacy.length
 const mixed=await call('computer_batch',{observation_id:observation.observation_id,steps:[{action:'scroll',target,direction,amount},{action:'key',keys:'Shift',hold_ms:0}]})
 assert.equal(mixed.ok,true);assert.equal(native.length,nativeBefore)
 const payload=legacy.slice(legacyBefore).find(entry=>entry[0]==='helper-scroll')[1]
 assert.equal(payload.deltaY,expectedY);assert.equal(payload.deltaX,expectedX);assert.equal(payload.x,-1720);assert.equal(payload.y,200)
}
for(const direction of ['up','down']){
 const nativeBefore=native.length,legacyBefore=legacy.length
 const output=await call('computer_batch',{actions:[{action:'scroll',coordinate:[100,50],scroll_direction:direction,scroll_amount:3},{action:'wait',duration:0}]})
 assert(!output.failed);assert.equal(output.completed.length,2);assert.equal(native.length,nativeBefore)
 const emitted=legacy.slice(legacyBefore);assert.equal(emitted.length,1);assert.equal(emitted[0][0],'helper-batch');assert.equal(emitted[0][1].actions[0].payload.deltaY,direction==='up'?3:-3)
}
const platformDescriptor=Object.getOwnPropertyDescriptor(process,'platform');Object.defineProperty(process,'platform',{value:'darwin',configurable:true})
try{for(const dy of [-3,3]){await productionExecutor.scroll(10,20,0,dy);assert.equal(legacy.at(-1)[1].deltaY,dy)}}finally{Object.defineProperty(process,'platform',platformDescriptor)}
for(const failure of ['stale','partial']){mode=failure;before=native.length;const output=await call('computer_click',{target});assert.equal(output.receipts[0].error.code,'observation_stale');assert.equal(output.receipts[0].delivery,failure==='partial'?'unknown':'not_sent');assert.equal(native.length-before,1);assert.equal((await call('computer_click',{target})).error.code,'observation_stale');assert.equal(native.length-before,1);mode='normal';observation=await observe({window_id:'w-1'});target={...target,observation_id:observation.observation_id}}
mode='normal'
assert.equal((await call('computer_mouse',{action:'move',target})).ok,true);assert.equal(JSON.parse(native.at(-1).args[native.at(-1).args.indexOf('batch')+1])[0].command,'mouse-move')
const zoom=await call('computer_zoom',{observation_id:observation.observation_id,region:[100,50,200,100]});assert.equal(zoom.ok,true,JSON.stringify(zoom));assert.equal(zoom.observation_id,observation.observation_id);assert.deepEqual(zoom.image,{width:200,height:100});assert.deepEqual(zoom.to_original,{offset_x:100,offset_y:50,scale_x:0.5,scale_y:0.5});assert.equal(legacy.at(-1)[2],2)
assert.equal((await call('computer_click',{target})).ok,true)
await call('computer_mouse',{action:'drag',from:target,to:{...target,x:200}});assert.equal(legacy.at(-1)[0],'drag')
await call('computer_key',{keys:'Shift',hold_ms:10});assert.deepEqual(legacy.at(-1),['hold',['Shift'],10])
await call('computer_mouse',{action:'down'});assert(held)
observation=await observe();target={...target,observation_id:observation.observation_id};before=native.length
await call('computer_mouse',{action:'move',target});assert.deepEqual(legacy.at(-1),['move',-1720,200])
await call('computer_mouse',{action:'position'});await call('computer_wait',{ms:0});await call('computer_mouse',{action:'up'});assert(!held);assert.equal(native.length,before)
assert.equal((await call('computer_click',{target})).error.code,'unsupported');assert.equal(native.length,before)
mode='capture-fail';const failed=await call('computer_observe',{kind:'screenshot',scope:'desktop'});assert.equal(failed.ok,false);assert(!native.at(-1).args.includes('--target-window-id'))
assert.equal((await call('left_click',{coordinate:[1,1]})).execution.error.code,'observation_stale')
mode='normal';observation=await observe({scope:'desktop'});await call('computer_type',{text:'current focus'});entries=JSON.parse(native.at(-1).args[native.at(-1).args.indexOf('batch')+1]);assert(!('window_id'in entries[0].args));assert(!('window'in native.at(-1).binding.capture))
const control=(await call('computer_observe',{kind:'controls',window_id:'w-1'})).observation
const ref={kind:'ref',observation_id:control.observation_id,ref:'@s-ready:e1'}
await call('computer_wait',{target:ref});assert(native.at(-1).args.includes('--element'));assert.equal(native.at(-1).args[native.at(-1).args.indexOf('--timeout')+1],'10000')
before=native.length;await call('computer_wait',{window:'Ready',app:'Fixture',timeout_ms:25});assert.equal(native.length-before,1)
mode='wait-timeout';before=native.length;assert.equal((await call('computer_wait',{text:'Ready'})).ok,false);assert.equal(native.length-before,1);mode='normal'
const waited=await call('computer_wait',{text:'Ready'});assert.equal(waited.observation.controls.snapshot_id,'s-wait');await call('computer_type',{target:{kind:'ref',observation_id:waited.observation.observation_id,ref:'@s-wait:e1'},text:'insert'});assert.equal(native.at(-1).binding.snapshot_id,'s-wait')
for(const clipboardRead of [false,true])for(const clipboardWrite of [false,true]){await save({clipboardRead,clipboardWrite});const read=await call('computer_clipboard',{action:'read'}),write=await call('computer_clipboard',{action:'write',text:'--value'}),clear=await call('computer_clipboard',{action:'clear'});assert.equal(read.ok,clipboardRead);assert.equal(write.ok,clipboardWrite);assert.equal(clear.ok,clipboardWrite);assert.deepEqual(native.at(-2).args.slice(-2),['--','--value'])}
state.toolPermissionContext.alwaysDenyRules={session:['mcp__computer-use__computer_clipboard']};assert.equal((await hasPermissionsToUseTool(tool('computer_clipboard'),{action:'read'},ctx,{},'deny')).behavior,'deny');state.toolPermissionContext.alwaysDenyRules={}
state.toolPermissionContext.alwaysAskRules={session:['mcp__computer-use__computer_mouse']};assert.equal((await hasPermissionsToUseTool(tool('computer_mouse'),{action:'position'},ctx,{},'ask')).behavior,'ask');state.toolPermissionContext.alwaysAskRules={}
const other={...MCPTool,name:'mcp__other__key',mcpInfo:{serverName:'other',toolName:'key'}};assert.equal((await hasPermissionsToUseTool(other,{},ctx,{},'other')).behavior,'ask')
before=native.length;assert.equal((await call('desktop',{command:'batch',args:[JSON.stringify([{command:'press',args:{combo:'a',observation:{}}}])]})).ok,false);assert.equal(native.length,before)
await save({},false);before=native.length;await assert.rejects(()=>call('computer_mouse',{action:'position'}));assert.equal(native.length,before)
await save({},true);mode='wait-cancel';before=native.length;assert.equal((await call('computer_wait',{text:'Cancel me'})).ok,false);assert.equal(native.length-before,1)
assert.equal(native.filter(x=>x.command==='focus-window').length,1)
await settleComputerUseCalls(ctx.abortController.signal)
console.log(JSON.stringify({passed:true,nativeCalls:native.length,legacyCalls:legacy.length,tools:11}))
`

test.skipIf(process.platform !== 'win32')('formal capability schemas reach the real wrapper, native launcher and legacy binder without OS effects', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'cc-haha-capabilities-workflow-')), root = resolve(import.meta.dir, '../../..')
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload', join(root, 'preload.ts'), '-e', script], { cwd: root, env: { ...process.env, OWN_SOURCE_ROOT: root, CLAUDE_CONFIG_DIR: join(scratch, 'config'), USERPROFILE: join(scratch, 'profile'), TEMP: scratch, TMP: scratch, NODE_ENV: 'test' }, windowsHide: true, stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => child.kill(), 30000)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timer))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout)).toMatchObject({ passed: true, tools: 11 })
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 40000)


