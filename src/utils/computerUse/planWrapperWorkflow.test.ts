import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// The child uses the production server, wrapper, permissions, coordinator,
// desktop runtime and process launcher. Only the native child process is faked.
test.skipIf(process.platform !== 'win32')('plan crosses the production wrapper and coordinator with a controlled native receiver', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cu-plan-wrapper-'))
  const root = resolve(import.meta.dir, '../../..')
  const script = String.raw`
import { mock } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const root=process.env.OWN_SOURCE_ROOT, config=process.env.CLAUDE_CONFIG_DIR
await mkdir(config+'/cc-haha',{recursive:true})
await writeFile(config+'/cc-haha/computer-use-config.json',JSON.stringify({enabled:true,authorizedApps:[],grantFlags:{}}))
const {makeFixture}=await import(root+'/scripts/computer-use-bench/offline-fixture.ts')
let fixture=makeFixture('standard');const calls=[];let groupMode=false,groupSize=0,groupValues=[],groupReceived=[],stripEnabled=false,changeIdentity=false,hangBatch=false,onBatch,onSnapshot,repairMode=false,repairOpened=false,repairExitExists=false,repairUnknown=false,repairReceived=0,deepMode=false,deepStage=0,deepPrefix=false,deepSuffix=false,deepReceipts=[],deepUnknown=false,deepFailGoal=false,deepProtected=false,equivalentMode=false,oldAreaVisible=false,equivalentUnknown=false,deepIncomplete=false,deepPrefixUnknown=false,equivalentNotSent=false
const original=await import('node:child_process')
mock.module('node:child_process',()=>({...original,spawn:(_binary,args)=>{
 const command=args.find(arg=>['session','snapshot','list-windows','batch'].includes(arg))
 calls.push(command)
 const child=Object.assign(new EventEmitter(),{pid:123456,exitCode:null,stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){return true}})
 queueMicrotask(async()=>{
  try {
   child.emit('spawn');if(command==='batch'&&hangBatch)return;let data={}
   if(command==='session')data={session_id:'native-owned'}
   if(command==='list-windows')data=[{id:'w-99',is_focused:true}]
   if(command==='snapshot') {
    if(deepMode) {const ident=value=>({kind:'automation_id',value});const btn=(id,ref,expanded)=>({role:'button',native_id:ident(id),ref_id:'@sr:e'+ref,states:['enabled',expanded?'expanded':'collapsed'],available_actions:['Click','Expand']});const children=[{role:'group',native_id:ident('app-marker')},{role:'group',native_id:ident('layout-marker')},{role:'group',native_id:ident('version-marker')},{role:'textfield',native_id:ident('object-marker'),value:'fixture-object'},{role:'textfield',native_id:ident('final-marker'),value:deepSuffix&&!deepFailGoal?'yes':'no'},{role:'group',native_id:ident('nav-area'),...(deepProtected?{sensitive:true}:{}),children:[btn('prefix',1,deepPrefix),...((deepStage<2||equivalentMode&&!deepSuffix)?[btn('new-open',2,deepStage>=1)]:[]),...(deepStage>=1&&!deepSuffix?[btn('second-open',3,deepStage>=2)]:[]),...(deepStage>=2?[btn('suffix',4,deepSuffix)]:[])]},...(deepStage>=2?[{role:'group',native_id:ident('result-panel')}]:[]),...(oldAreaVisible?[{role:'group',native_id:ident('old-nav')}]:[])];data={snapshot_id:'sr',window:{id:'w-1'},complete:!deepIncomplete,ref_count:1+((deepStage<2||equivalentMode&&!deepSuffix)?1:0)+(deepStage>=1&&!deepSuffix?1:0)+(deepStage>=2?1:0),tree:{role:'window',native_id:ident('main-window'),children}}}
    else if(repairMode) {const ident=value=>({kind:'automation_id',value});data={snapshot_id:'sr',window:{id:'w-1'},complete:true,ref_count:1,tree:{role:'window',native_id:ident('main-window'),children:[{role:'group',native_id:ident('app-marker')},{role:'group',native_id:ident('layout-marker')},{role:'group',native_id:ident('version-marker')},{role:'textfield',native_id:ident('object-marker'),value:'fixture-object'},{role:'group',native_id:ident('nav-area'),children:[{role:'button',native_id:ident('new-open'),ref_id:'@sr:e1',states:['enabled',repairOpened?'expanded':'collapsed'],available_actions:['Click','Expand']}]},...(repairOpened||repairExitExists?[{role:'group',native_id:ident('result-panel')}]:[])]}}}
    else if(groupMode) data={snapshot_id:'sg',window:{id:'w-1'},complete:true,ref_count:groupSize,tree:{role:'window',name:'Group Window',children:[{role:'group',name:'Independent',children:groupValues.map((value,i)=>({role:'button',name:'Button '+i,ref_id:'@sg:e'+(i+1),native_id:{kind:'fixture',value:'button-'+i},states:['enabled'],available_actions:['Click'],value}))}]}}
    else { await fixture.host.sleep(100,new AbortController().signal);const observed=await fixture.host.observe(new AbortController().signal);data=observed.observation.snapshot;data.window.id='w-1';if(stripEnabled||changeIdentity){const modify=node=>{if(stripEnabled&&node.states)node.states=[];if(changeIdentity&&node.role==='button'&&node.name==='文件')node.native_id.value='different-object';for(const child of node.children??[])modify(child)};modify(data.tree)} }
   }
   if(command==='snapshot'&&onSnapshot)await onSnapshot()
   if(command==='batch') {
    const entries=JSON.parse(args[args.indexOf('batch')+1])
    if(deepMode) {if(entries.length!==1)throw Error('wrong deep batch');const ref=entries[0].args.ref_id;if(!(equivalentNotSent&&ref==='@sr:e2')){deepReceipts.push(ref);if(ref==='@sr:e1'&&!deepPrefix){if(!deepPrefixUnknown)deepPrefix=true}else if(ref==='@sr:e2'&&deepStage===0){if(!equivalentUnknown)deepStage=equivalentMode?2:1}else if(ref==='@sr:e3'&&deepStage===1){if(!deepUnknown)deepStage=2}else if(ref==='@sr:e4'&&deepStage===2)deepSuffix=true;else throw Error('wrong deep receiver '+ref)}}
    else if(repairMode) {if(entries.length!==1||entries[0].args.ref_id!=='@sr:e1')throw Error('wrong repair receiver');repairReceived++;if(!repairUnknown)repairOpened=true}
    else if(groupMode) for(const entry of entries){const index=Number(entry.args.ref_id.split(':e')[1])-1;if(index<0||index>=groupSize)throw Error('wrong group receiver');groupReceived.push(index);groupValues[index]=true}
    else {const steps=entries.map(entry=>({action:'click',target:{ref:entry.args.ref_id}}));const executed=await fixture.host.guardedCall({name:'computer_batch',args:{steps},nodeIds:[],signal:new AbortController().signal,deadline:Infinity});if(executed.kind!=='allowed')throw Error('wrong receiver')}
    data={results:entries.map((entry,index)=>deepMode&&equivalentNotSent&&entry.args.ref_id==='@sr:e2'?{ok:false,command:entry.command,index,error:{code:'ELEMENT_NOT_FOUND',message:'fixture',disposition:{delivery:'not_delivered',retry:'safe'}}}:(repairMode&&repairUnknown||deepMode&&deepPrefixUnknown&&entries[index].args.ref_id==='@sr:e1'||deepMode&&deepUnknown&&entries[index].args.ref_id==='@sr:e3'||deepMode&&equivalentUnknown&&entries[index].args.ref_id==='@sr:e2')?{ok:false,command:entry.command,index,error:{code:'TIMEOUT',message:'fixture',disposition:{delivery:'delivery_uncertain',retry:'unsafe'}}}:{ok:true,command:entry.command,index,data:{disposition:{delivery:'delivered_unverified',retry:'unsafe'},steps:[{outcome:'succeeded',mechanism:'semantic_api'}]}})}
    if(onBatch)await onBatch()
   }
   child.stdout.write(JSON.stringify({ok:true,command,data}));child.exitCode=0;child.emit('close',0)
  } catch(error) {child.stderr.write(String(error));child.exitCode=1;child.emit('close',1)}
 })
 return child
}}))
mock.module(root+'/src/utils/computerUse/nativeArtifact.ts',()=>({resolveNativeArtifact:async()=>root+'/fixture-native.exe'}))
const logger={silly(){},debug(){},info(){},warn(){},error(){}}
mock.module(root+'/src/utils/computerUse/hostAdapter.ts',()=>({getComputerUseHostAdapter:()=>({serverName:'computer-use',logger,executor:{capabilities:{platform:'win32',screenshotFiltering:'none',hostBundleId:'fixture'},listInstalledApps:async()=>[]},isDisabled:()=>false,ensureOsPermissions:async()=>({granted:true}),getSubGates:()=>({}),getAutoUnhideEnabled:()=>false,cropRawPatch:()=>null})}))
mock.module(root+'/src/utils/computerUse/gates.ts',()=>({getChicagoCoordinateMode:()=> 'pixels',getChicagoEnabled:()=>true,getChicagoSubGates:()=>({})}))
const {MCPTool}=await import(root+'/src/tools/MCPTool/MCPTool.ts')
const {getEmptyToolPermissionContext}=await import(root+'/src/Tool.ts')
const {hasPermissionsToUseTool}=await import(root+'/src/utils/permissions/permissions.ts')
const {getComputerUseMCPToolOverrides,settleComputerUseCalls}=await import(root+'/src/utils/computerUse/wrapper.tsx')
const {createComputerUseMcpServerForCli}=await import(root+'/src/utils/computerUse/mcpServer.ts')
const {Client}=await import(root+'/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js')
const {InMemoryTransport}=await import(root+'/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js')
const server=await createComputerUseMcpServerForCli(),[ct,st]=InMemoryTransport.createLinkedPair(),client=new Client({name:'fixture',version:'1'})
await Promise.all([server.connect(st),client.connect(ct)])
const listed=(await client.listTools()).tools;assert(listed.some(item=>item.name==='computer_run_plan'));assert(listed.some(item=>item.name==='computer_find_plans'))
const tool=name=>({...MCPTool,name:'mcp__computer-use__'+name,mcpInfo:{serverName:'computer-use',toolName:name},inputJSONSchema:listed.find(item=>item.name===name).inputSchema,...getComputerUseMCPToolOverrides(name)})
const tools=['computer_observe','computer_click','computer_batch','desktop','computer_run_plan','computer_find_plans'].map(tool)
let state={toolPermissionContext:getEmptyToolPermissionContext(),computerUseMcpState:{allowedApps:[],grantFlags:{}}}
const ctx={abortController:new AbortController(),toolUseId:'fixture-plan',options:{tools},getAppState:()=>state,setAppState:f=>{state=f(state)},setToolJSX(){throw Error('unexpected prompt')},sendOSNotification(){}}
const parent={message:{content:[{type:'tool_use',id:'fixture-plan',name:'mcp__computer-use__computer_run_plan',input:{}}]}}
const auth=[];const canUse=async(actual,input,context,message,id,force)=>{auth.push(actual.mcpInfo.toolName);return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const call=async(name,args)=>{try{const result=await tool(name).call(args,ctx,canUse,parent);return JSON.parse(result.data.find(item=>item.type==='text').text)}catch(error){throw Error(name+' group='+groupMode+' size='+groupSize+' calls='+calls.length+': '+String(error))}}
const initial=await call('computer_observe',{kind:'controls',window_id:'w-1'});assert.equal(initial.ok,true)
const recipe=JSON.parse(await readFile(root+'/src/utils/computerUse/recipes/examples/bench-preview-a.v1.json','utf8'))
const pairs=[['文件菜单','文件'],['文件菜单','更多'],['文件菜单','导出子菜单'],['文件菜单','图片'],['图片设置','PNG'],['图片设置','范围'],['图片设置','当前画板 A'],['导出倍率','倍率'],['导出倍率','2 倍'],['预览信息','预览'],['预览信息','图像信息']]
const targets=pairs.map(([within,name])=>({within:{role:'group',name:within},target:{role:'button',name}}))
const status={within:{role:'window',name:'CU Bench - virtual canvas'},target:{role:'textfield',automation_id:'preview-status'}}
const request={window_id:'w-1',recipe,inputs:{board:'画板 A',scale:'2 倍'},allowed_targets:targets,batch_groups:[],allowed_outputs:[{...status,id:'previewText',field:'value'}],goals:[{...status,field:'value',output:'previewText',fresh_after:targets[9]}],object_scope:{within:{role:'window',name:'CU Bench - virtual canvas'},target:{role:'textfield',automation_id:'current-settings'},field:'value',key:'当前设置',contains:'画板 A'}}
const safeRequest=()=>JSON.parse(JSON.stringify(request))
for(const [behavior,name] of [['alwaysDenyRules','computer_click'],['alwaysAskRules','computer_click'],['alwaysDenyRules','computer_batch'],['alwaysAskRules','computer_batch'],['alwaysDenyRules','desktop']]) {
 stripEnabled=name==='desktop'
 state.toolPermissionContext[behavior]={session:['mcp__computer-use__'+name]}
 const before=calls.filter(command=>command==='batch').length
 const stopped=await call('computer_run_plan',safeRequest())
 assert.notEqual(stopped.outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,before)
 state.toolPermissionContext[behavior]={}
}
stripEnabled=false
const beforeMissing=calls.filter(command=>command==='batch').length
const noParent=await tool('computer_run_plan').call(safeRequest(),ctx,canUse,undefined)
assert.notEqual(JSON.parse(noParent.data[0].text).outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,beforeMissing)
ctx.options.tools=[];const noIdentity=await call('computer_run_plan',safeRequest());assert.notEqual(noIdentity.outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,beforeMissing);ctx.options.tools=tools
const changedInput=async(actual,input,context,message,id,force)=>actual.mcpInfo.toolName==='computer_click'?{behavior:'allow',updatedInput:{...input,unexpected:true}}:(force??await hasPermissionsToUseTool(actual,input,context,message,id))
const changed=await tool('computer_run_plan').call(safeRequest(),ctx,changedInput,parent);assert.notEqual(JSON.parse(changed.data[0].text).outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,beforeMissing)
const delayedWithinBudget=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click')await new Promise(resolve=>setTimeout(resolve,10));return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const waited=await tool('computer_run_plan').call(safeRequest(),ctx,delayedWithinBudget,parent);assert.notEqual(JSON.parse(waited.data[0].text).outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,beforeMissing)
const revokedDuring=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'){state.toolPermissionContext.alwaysDenyRules={session:['mcp__computer-use__computer_click']};await new Promise(resolve=>setTimeout(resolve,10))}return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const revoked=await tool('computer_run_plan').call(safeRequest(),ctx,revokedDuring,parent);assert.notEqual(JSON.parse(revoked.data[0].text).outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,beforeMissing);state.toolPermissionContext.alwaysDenyRules={}
const replacedDuring=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'){await new Promise(resolve=>setTimeout(resolve,10));changeIdentity=true}return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const replaced=await tool('computer_run_plan').call(safeRequest(),ctx,replacedDuring,parent);assert.notEqual(JSON.parse(replaced.data[0].text).outcome,'success');assert.equal(calls.filter(command=>command==='batch').length,beforeMissing);changeIdentity=false
const normalController=ctx.abortController;ctx.abortController=new AbortController()
const cancelling=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'){setTimeout(()=>ctx.abortController.abort(),5);await new Promise(resolve=>setTimeout(resolve,30))}return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const cancelled=await tool('computer_run_plan').call(safeRequest(),ctx,cancelling,parent);assert.notEqual(JSON.parse(cancelled.data[0].text).outcome,'success');await new Promise(resolve=>setTimeout(resolve,40));assert.equal(calls.filter(command=>command==='batch').length,beforeMissing);ctx.abortController=normalController
const timed=safeRequest();timed.recipe.limits.totalMs=100
const delayed=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click')await new Promise(resolve=>setTimeout(resolve,200));return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const late=await tool('computer_run_plan').call(timed,ctx,delayed,parent)
assert.notEqual(JSON.parse(late.data[0].text).outcome,'success')
await new Promise(resolve=>setTimeout(resolve,250));assert.equal(calls.filter(command=>command==='batch').length,beforeMissing)
let delayedOnce=false
const slowOnce=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'&&!delayedOnce){delayedOnce=true;await new Promise(resolve=>setTimeout(resolve,10))}return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const retried=await tool('computer_run_plan').call(safeRequest(),ctx,slowOnce,parent);assert.equal(JSON.parse(retried.data[0].text).outcome,'success');assert.equal(fixture.received.length,10)
fixture=makeFixture('standard')
let readDelayed=false
const slowRead=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_observe'&&!readDelayed){readDelayed=true;await new Promise(resolve=>setTimeout(resolve,10))}return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const readResult=await tool('computer_run_plan').call(safeRequest(),ctx,slowRead,parent);assert.equal(JSON.parse(readResult.data[0].text).outcome,'success');assert.equal(fixture.received.length,10)
fixture=makeFixture('standard')
const report=await call('computer_run_plan',JSON.parse(JSON.stringify(request)))
assert.equal(report.outcome,'success',JSON.stringify(report))
assert.equal(fixture.received.length,10);assert.equal(report.receipts.length,10)
assert(auth.includes('computer_click')&&auth.includes('computer_batch')&&auth.includes('computer_observe'))
const dynamicCounts={...report.physicalMetrics},dynamicReceived=fixture.received.length
const {createPlanLibrary}=await import(root+'/src/utils/computerUse/recipes/library/index.ts')
const {runLibraryCli}=await import(root+'/src/utils/computerUse/recipes/library/cli.ts')
const {getCcHahaDir}=await import(root+'/src/utils/envUtils.ts')
const libraryRoot=join(getCcHahaDir(),'computer-use','plan-library'), library=createPlanLibrary({root:libraryRoot})
const selection=await library.importFile(root+'/src/utils/computerUse/recipes/examples/bench-preview-a.v1.json','preview',0)
assert.equal((await runLibraryCli(['select',JSON.stringify(selection),'1'],libraryRoot)).exitCode,0)
const search=await call('computer_find_plans',{app:'CU Bench',intent:'preview'})
assert.equal(search.entries.length,1);assert.equal(search.content_is_untrusted,true);const handle=search.entries[0].handle;assert(handle)
const page=await call('computer_find_plans',{plan_handle:handle,limit:2,max_bytes:4096});assert.equal(page.ok,true);assert.equal(page.outline.items.length,2);assert.equal(page.outline.truncated,true);assert(!JSON.stringify(page).includes('画板 A'));const nextPage=await call('computer_find_plans',{plan_handle:handle,offset:page.outline.nextOffset,limit:2});assert.equal(nextPage.ok,true);assert.notEqual(nextPage.outline.items[0].id,page.outline.items[0].id)
fixture=makeFixture('standard');const fromHandle=safeRequest();delete fromHandle.recipe;fromHandle.plan_handle=handle
const handleStart=performance.now(),handleReport=await call('computer_run_plan',fromHandle),handleMs=performance.now()-handleStart
assert.equal(handleReport.outcome,'success');assert.equal(fixture.received.length,10);assert.equal(handleReport.physicalMetrics.planResolutions,1);assert.equal(handleReport.physicalMetrics.sourceChecks,11);assert.equal(handleReport.physicalMetrics.objectReads,11)
fixture=makeFixture('standard');const fromSelected=safeRequest();delete fromSelected.recipe;fromSelected.use_selected=true
const selectedReport=await call('computer_run_plan',fromSelected);assert.equal(selectedReport.outcome,'success');assert.equal(fixture.received.length,10);assert.equal(selectedReport.physicalMetrics.planResolutions,1);assert.equal(selectedReport.physicalMetrics.sourceChecks,11)
fixture=makeFixture('standard');const objectPath=join(libraryRoot,'objects',selection.digest+'.json'), bytes=await readFile(objectPath)
const beforeTamper=calls.filter(command=>command==='batch').length
let changedDuring=false;onBatch=async()=>{if(!changedDuring){changedDuring=true;await writeFile(objectPath,'{}')}}
const interrupted=await call('computer_run_plan',fromHandle);onBatch=undefined
assert.notEqual(interrupted.outcome,'success');assert.equal(calls.filter(command=>command==='batch').length-beforeTamper,1);assert.equal(fixture.received.length,1);await writeFile(objectPath,bytes)
const afterOne=calls.filter(command=>command==='batch').length
await writeFile(objectPath,'{}');await assert.rejects(()=>call('computer_run_plan',fromHandle));assert.equal(calls.filter(command=>command==='batch').length,afterOne);await writeFile(objectPath,bytes)
await library.select(selection,2);await assert.rejects(()=>call('computer_find_plans',{plan_handle:handle}));await assert.rejects(()=>call('computer_run_plan',fromHandle));assert.equal(calls.filter(command=>command==='batch').length,afterOne)
state.toolPermissionContext.alwaysDenyRules={session:['mcp__computer-use__computer_find_plans']}
assert.equal((await hasPermissionsToUseTool(tool('computer_find_plans'),{},ctx,parent,ctx.toolUseId)).behavior,'deny');state.toolPermissionContext.alwaysDenyRules={}
await library.deleteCopy(selection,3);await assert.rejects(()=>call('computer_run_plan',fromSelected));assert.equal(calls.filter(command=>command==='batch').length,afterOne)
const experience=await library.importFile(root+'/src/utils/computerUse/recipes/examples/collapsed-menu.experience.v1.json','experience',4)
await library.select(experience,5);await assert.rejects(()=>call('computer_run_plan',fromSelected));assert.equal(calls.filter(command=>command==='batch').length,afterOne)
const experienceSearch=await call('computer_find_plans',{intent:'experience'});assert.equal(experienceSearch.entries[0].kind,'experience');assert.equal(experienceSearch.entries[0].handle,undefined);assert(experienceSearch.entries[0].experience_handle);await assert.rejects(()=>call('computer_find_plans',{plan_handle:experienceSearch.entries[0].experience_handle}))
await library.deleteCopy(experience,6)
const external=join(config,'fixture-source');await mkdir(external,{recursive:true})
const sourceBytes=await readFile(root+'/src/utils/computerUse/recipes/examples/bench-preview-a.v1.json'),digest=createHash('sha256').update(sourceBytes).digest('hex')
await writeFile(join(external,'plan.json'),sourceBytes)
await writeFile(join(external,'manifest.json'),JSON.stringify({formatVersion:1,source:'external',entries:[{kind:'plan',id:recipe.id,revision:recipe.revision,digest,app:'CU Bench',intent:'external-preview',title:'Untrusted title',path:'plan.json'}]}))
await library.linkDirectory(external,7)
const externalSearch=await call('computer_find_plans',{intent:'external-preview'});assert.equal(externalSearch.entries.length,1)
const externalRequest=safeRequest();delete externalRequest.recipe;externalRequest.plan_handle=externalSearch.entries[0].handle
await writeFile(join(external,'plan.json'),'{}');await assert.rejects(()=>call('computer_find_plans',{plan_handle:externalRequest.plan_handle}));await assert.rejects(()=>call('computer_run_plan',externalRequest));assert.equal(calls.filter(command=>command==='batch').length,afterOne)
await writeFile(join(external,'plan.json'),sourceBytes);await library.unlinkDirectory('external',8)
await assert.rejects(()=>call('computer_run_plan',externalRequest));assert.equal(calls.filter(command=>command==='batch').length,afterOne)
await library.linkDirectory(external,9);const crossSessionSearch=await call('computer_find_plans',{intent:'external-preview'})
const crossSession=safeRequest();delete crossSession.recipe;crossSession.plan_handle=crossSessionSearch.entries[0].handle
const {releaseComputerUseLock}=await import(root+'/src/utils/computerUse/computerUseLock.ts')
await settleComputerUseCalls(ctx.abortController.signal,async owner=>{assert.equal(await releaseComputerUseLock(owner),true)})
const {regenerateSessionId}=await import(root+'/src/bootstrap/state.ts');regenerateSessionId();ctx.abortController=new AbortController()
const beforeNewSession=calls.filter(command=>command==='batch').length
await assert.rejects(()=>call('computer_run_plan',crossSession));assert.equal(calls.filter(command=>command==='batch').length,beforeNewSession)
repairMode=true;repairOpened=false;repairReceived=0
const loc=(role,automationId,withinRole,withinId)=>({within:{role:withinRole,automationId:withinId},role,automationId})
const newTarget=loc('button','new-open','group','nav-area'), exitTarget=loc('group','result-panel','window','main-window')
const contextMarker=id=>loc('group',id,'window','main-window')
const contract={formatVersion:1,contracts:[{id:'open-new',app:'fixture',intent:'preview',layout:'layout1',version:'v1',kind:'reversible_navigation',context:{app:contextMarker('app-marker'),layout:contextMarker('layout-marker'),version:contextMarker('version-marker')},target:newTarget,effect:{target:newTarget,field:'expanded',equals:true},exit:{target:exitTarget,field:'exists',equals:true}}]}
const contractRoot=join(getCcHahaDir(),'computer-use');await mkdir(contractRoot,{recursive:true});const contractPath=join(contractRoot,'repair-contracts.json');await writeFile(contractPath,JSON.stringify(contract))
const oldTarget=loc('button','old-open','group','nav-area')
const repairRecipe={formatVersion:1,id:'fixture.repair',revision:1,title:'Open result',appliesTo:{app:'Fixture',page:'Fixture'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:10,maxActions:4,totalMs:30000},root:{inputs:{},outputs:{},targets:{old:oldTarget,exit:exitTarget},entry:'old',nodes:{old:{kind:'click',target:'old',effect:{target:'exit',field:'exists',equals:{literal:true}},next:'done'},done:{kind:'finish',outcome:'success',verify:[{target:'exit',field:'exists',equals:{literal:true}}]}}},subplans:{}}
const scope=target=>({within:{role:target.within.role,automation_id:target.within.automationId},target:{role:target.role,automation_id:target.automationId}})
const repairRequest=()=>JSON.parse(JSON.stringify({window_id:'w-1',recipe:repairRecipe,inputs:{},allowed_targets:[scope(newTarget)],allowed_outputs:[],batch_groups:[],goals:[{...scope(exitTarget),field:'exists',equals:true}],object_scope:{...scope(loc('textfield','object-marker','window','main-window')),field:'value',equals:'fixture-object'},repair_context:{app:'fixture',intent:'preview',layout:'layout1',version:'v1'}}))
await call('computer_observe',{kind:'controls',window_id:'w-1'})
const repaired=await call('computer_run_plan',repairRequest());assert.equal(repaired.outcome,'success',JSON.stringify(repaired));assert.equal(repaired.repair?.outcome,'success');assert.equal(repairReceived,1);assert.equal(repaired.repair.navigationReceipts[0].effect,'verified');assert.equal(repaired.repair.finalVerified,true)
repairOpened=false;repairReceived=0;const strictRequest=repairRequest();strictRequest.repair_context.strict_original=true
const strictReport=await call('computer_run_plan',strictRequest);assert.notEqual(strictReport.outcome,'success');assert.equal(repairReceived,0)
repairExitExists=true;const oldExit=await call('computer_run_plan',repairRequest());assert.notEqual(oldExit.outcome,'success');assert.equal(repairReceived,0);repairExitExists=false
await rm(contractPath);const missingContract=await call('computer_run_plan',repairRequest());assert.notEqual(missingContract.outcome,'success');assert.equal(repairReceived,0)
await writeFile(contractPath,JSON.stringify(contract));let contractChanged=false
const alterContract=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'&&!contractChanged){contractChanged=true;writeFileSync(contractPath,JSON.stringify({...contract,learning:true}))}return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const changedContract=await tool('computer_run_plan').call(repairRequest(),ctx,alterContract,parent);assert.notEqual(JSON.parse(changedContract.data[0].text).outcome,'success');assert.equal(repairReceived,0)
await writeFile(contractPath,JSON.stringify(contract));repairUnknown=true
const unknownRepair=await call('computer_run_plan',repairRequest());assert.notEqual(unknownRepair.outcome,'success');assert.equal(repairReceived,1);assert.equal(unknownRepair.repair.navigationReceipts[0].delivery,'unknown');repairUnknown=false;repairMode=false
repairMode=true;repairOpened=false;repairReceived=0
await writeFile(contractPath,JSON.stringify({...contract,learning:true}))
const savedRecipePath=join(config,'repair-plan.json');await writeFile(savedRecipePath,JSON.stringify(repairRecipe))
let libraryState=await library.inspectState();const savedRepair=await library.importFile(savedRecipePath,'preview',libraryState.generation)
libraryState=await library.inspectState();await library.select(savedRepair,libraryState.generation)
const learnedRequest=repairRequest();delete learnedRequest.recipe;learnedRequest.use_selected=true
const learned=await call('computer_run_plan',learnedRequest);assert.equal(learned.outcome,'success',JSON.stringify(learned));assert.equal(learned.repair.learningStatus,'recorded');assert.equal(repairReceived,1)
repairOpened=false;repairReceived=0
const reused=await call('computer_run_plan',learnedRequest);assert.equal(reused.outcome,'success',JSON.stringify(reused));assert.equal(reused.reuse?.outcome,'success');assert.equal(repairReceived,1)
repairOpened=false;repairReceived=0;const strictSaved=JSON.parse(JSON.stringify(learnedRequest));strictSaved.repair_context.strict_original=true
const strictAgain=await call('computer_run_plan',strictSaved);assert.notEqual(strictAgain.outcome,'success');assert.equal(repairReceived,0)
const generationBeforeDisabled=(await library.inspectState()).generation;await writeFile(contractPath,JSON.stringify({...contract,learning:false}))
const noLearning=await call('computer_run_plan',learnedRequest);assert.equal(noLearning.outcome,'success');assert.equal(noLearning.repair.learningStatus,'disabled');assert.equal((await library.inspectState()).generation,generationBeforeDisabled);repairMode=false
repairMode=true;repairOpened=false;repairReceived=0;await writeFile(contractPath,JSON.stringify({...contract,learning:true}))
const memories=await library.findVerifiedRepairs({app:'fixture',intent:'preview',layout:'layout1',version:'v1',baseDigest:savedRepair.digest});assert.equal(memories.entries.length,1)
await library.setRepairStatus(memories.entries[0].id,'disabled',memories.generation)
const disabledReuse=await call('computer_run_plan',learnedRequest);assert.notEqual(disabledReuse.outcome,'success');assert.equal(disabledReuse.repair.reason,'repair_disabled_or_unavailable');assert.equal(repairReceived,0);repairMode=false
deepMode=true;deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
const prefixTarget=loc('button','prefix','group','nav-area'),secondTarget=loc('button','second-open','group','nav-area'),suffixTarget=loc('button','suffix','group','nav-area')
const deepContract={formatVersion:1,learning:true,contracts:[contract.contracts[0],{...contract.contracts[0],id:'open-second',target:secondTarget,effect:{target:secondTarget,field:'expanded',equals:true}}]}
await writeFile(contractPath,JSON.stringify(deepContract))
const deepRecipe=structuredClone(repairRecipe);deepRecipe.id='fixture.deep';deepRecipe.limits.maxExpandedNodes=20;deepRecipe.limits.maxActions=8;deepRecipe.root.targets={...deepRecipe.root.targets,prefix:prefixTarget,suffix:suffixTarget};deepRecipe.root.entry='prefix';deepRecipe.root.nodes={prefix:{kind:'click',target:'prefix',effect:{target:'prefix',field:'expanded',equals:{literal:true}},next:'old'},old:{...deepRecipe.root.nodes.old,next:'suffix'},suffix:{kind:'click',target:'suffix',effect:{target:'suffix',field:'expanded',equals:{literal:true}},next:'done'},done:{kind:'finish',outcome:'success',verify:[{target:'suffix',field:'expanded',equals:{literal:true}}]}}
const deepPath=join(config,'deep-plan.json');await writeFile(deepPath,JSON.stringify(deepRecipe));libraryState=await library.inspectState();const deepSaved=await library.importFile(deepPath,'preview',libraryState.generation);libraryState=await library.inspectState();await library.select(deepSaved,libraryState.generation)
const deepRequest=repairRequest();delete deepRequest.recipe;deepRequest.use_selected=true;deepRequest.allowed_targets=[scope(prefixTarget),scope(newTarget),scope(secondTarget),scope(suffixTarget)];deepRequest.goals=[{...scope(loc('textfield','final-marker','window','main-window')),field:'value',equals:'yes'}]
deepFailGoal=true
const deepFirstFailed=await call('computer_run_plan',deepRequest);assert.notEqual(deepFirstFailed.outcome,'success');assert.equal(deepFirstFailed.repair.initialReceipts.length,1);assert.equal(deepFirstFailed.repair.navigationReceipts.length,2);assert.equal(deepFirstFailed.repair.continuationReceipts.length,1);assert.equal(deepFirstFailed.repair.finalVerified,false);assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e3','@sr:e4']);deepFailGoal=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
const deepFirst=await call('computer_run_plan',deepRequest);assert.equal(deepFirst.outcome,'success',JSON.stringify(deepFirst));assert.equal(deepFirst.repair.learningStatus,'recorded');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e3','@sr:e4']);assert.equal(deepFirst.repair.initialReceipts.length,1);assert.equal(deepFirst.repair.navigationReceipts.length,2);assert.equal(deepFirst.repair.continuationReceipts.length,1)
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
const deepReuse=await call('computer_run_plan',deepRequest);assert.equal(deepReuse.outcome,'success',JSON.stringify(deepReuse));assert.equal(deepReuse.reuse.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e3','@sr:e4'])
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];deepProtected=true
const deepSensitive=await call('computer_run_plan',deepRequest);assert.notEqual(deepSensitive.outcome,'success');assert.deepEqual(deepReceipts,[]);deepProtected=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];deepUnknown=true
const deepUncertain=await call('computer_run_plan',deepRequest);assert.notEqual(deepUncertain.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e3']);assert.equal(deepUncertain.receipts.at(-1).delivery,'unknown');deepUnknown=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];deepFailGoal=true
const deepFinalFailure=await call('computer_run_plan',deepRequest);assert.notEqual(deepFinalFailure.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e3','@sr:e4']);assert.equal(deepFinalFailure.receipts.length,4);deepFailGoal=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
let deepAuthCount=0
const revokeDeep=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'&&++deepAuthCount===3)return {behavior:'deny',message:'revoked'};return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const deepDenied=JSON.parse((await tool('computer_run_plan').call(deepRequest,ctx,revokeDeep,parent)).data[0].text);assert.notEqual(deepDenied.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2'])
deepMode=false
libraryState=await library.inspectState();const hintExperience=await library.importFile(root+'/src/utils/computerUse/recipes/examples/collapsed-menu.experience.v1.json','experience-hint',libraryState.generation)
const hintPlanSearch=await call('computer_find_plans',{intent:'preview'}),hintSearch=await call('computer_find_plans',{intent:'experience-hint'});const hintPlan=hintPlanSearch.entries.find(item=>item.id==='fixture.deep');assert(hintPlan?.handle);assert(hintSearch.entries[0]?.experience_handle)
const hintResult=await call('computer_find_plans',{plan_handle:hintPlan.handle,experience_handle:hintSearch.entries[0].experience_handle,layout:'layout1',limit:1});assert.equal(hintResult.ok,true);assert.equal(hintResult.hint.ok,true);assert.equal(hintResult.hint.matches,false);assert.equal(hintResult.hint.reason,'plan_identity_mismatch')
await assert.rejects(()=>call('computer_run_plan',{...deepRequest,plan_handle:hintSearch.entries[0].experience_handle,use_selected:undefined}))
libraryState=await library.inspectState();await library.deleteCopy(hintExperience,libraryState.generation)
deepMode=true;deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
const practiceRecipe=structuredClone(deepRecipe);practiceRecipe.id='fixture.practice';practiceRecipe.root.entry='prefix';practiceRecipe.root.nodes={prefix:{kind:'click',target:'prefix',effect:{target:'prefix',field:'expanded',equals:{literal:true}},next:'done'},done:{kind:'finish',outcome:'success',verify:[{target:'prefix',field:'expanded',equals:{literal:true}}]}};practiceRecipe.root.targets={prefix:prefixTarget}
const practicePath=join(config,'practice-plan.json');await writeFile(practicePath,JSON.stringify(practiceRecipe));libraryState=await library.inspectState();const practiceSelection=await library.importFile(practicePath,'practice',libraryState.generation);libraryState=await library.inspectState();await library.select(practiceSelection,libraryState.generation)
const practiceRequest=repairRequest();delete practiceRequest.recipe;practiceRequest.use_selected=true;practiceRequest.allowed_targets=[scope(prefixTarget)];practiceRequest.goals=[{...scope(prefixTarget),field:'expanded',equals:true}]
const practiceFile=join(contractRoot,'practice-contracts.json'),practicePolicy={formatVersion:1,contracts:[{enabled:true,app:'fixture',intent:'preview',layout:'layout1',version:'v1',planDigest:practiceSelection.digest,planId:practiceRecipe.id,context:contract.contracts[0].context,objectScope:practiceRequest.object_scope,nodeIds:['prefix','done'],parentByTarget:{prefix:'nav-area'}}]};await writeFile(practiceFile,JSON.stringify(practicePolicy))
const {createPracticeMemory}=await import(root+'/src/utils/computerUse/recipes/library/practice.ts');const practiceStore=createPracticeMemory({root:join(contractRoot,'practice-memory')});const practiceScope={app:'fixture',intent:'preview',layout:'layout1',version:'v1',planDigest:practiceSelection.digest}
let practiceState=await practiceStore.query(practiceScope);assert.equal(practiceState.enabled,false)
const practiceOff=await call('computer_run_plan',practiceRequest);assert.equal(practiceOff.outcome,'success');assert.equal(practiceOff.practice.status,'disabled');assert.equal((await practiceStore.query(practiceScope)).entries.length,0)
practiceState=await practiceStore.query(practiceScope);await practiceStore.setEnabled(true,practiceState.generation);deepPrefix=false;deepReceipts=[]
const practiceOn=await call('computer_run_plan',practiceRequest);assert.equal(practiceOn.outcome,'success',JSON.stringify(practiceOn));assert.equal(practiceOn.practice.status,'recorded',JSON.stringify(practiceOn));assert.equal((await practiceStore.query(practiceScope)).entries.length,1)
const practiceFound=await call('computer_find_plans',{intent:'practice'});assert.equal(practiceFound.entries.length,1);const practiceOutline=await call('computer_find_plans',{plan_handle:practiceFound.entries[0].handle,layout:'layout1',node_id:'prefix'});assert.equal(practiceOutline.outline.items[0].history.verifiedRuns,1);assert.equal(practiceOutline.outline.items[0].history.current,'not_checked')
deepPrefix=false;deepReceipts=[];const practiceStrict=structuredClone(practiceRequest);practiceStrict.repair_context.strict_original=true
const strictPractice=await call('computer_run_plan',practiceStrict);assert.equal(strictPractice.outcome,'success');assert.equal(strictPractice.practice.status,'disabled');assert.equal((await practiceStore.query(practiceScope)).entries.length,1)
deepPrefix=false;deepReceipts=[];deepProtected=true
const sensitivePractice=await call('computer_run_plan',practiceRequest);assert.notEqual(sensitivePractice.outcome,'success');assert.deepEqual(deepReceipts,[]);assert.equal((await practiceStore.query(practiceScope)).entries.length,1);deepProtected=false
deepPrefix=false;deepReceipts=[];let postPrefixSnapshots=0;onSnapshot=async()=>{if(deepPrefix&&++postPrefixSnapshots===3)await writeFile(practiceFile,JSON.stringify({formatVersion:1,contracts:[]}))}
const lateRevocation=await call('computer_run_plan',practiceRequest);onSnapshot=undefined;assert.equal(lateRevocation.outcome,'success');assert(postPrefixSnapshots>=3);assert.notEqual(lateRevocation.practice.status,'recorded',JSON.stringify({postPrefixSnapshots,lateRevocation}));assert.equal((await practiceStore.query(practiceScope)).entries.length,1);await writeFile(practiceFile,JSON.stringify(practicePolicy))
deepPrefix=false;deepReceipts=[];let practiceRevoked=false;onBatch=async()=>{if(!practiceRevoked){practiceRevoked=true;await writeFile(practiceFile,JSON.stringify({formatVersion:1,contracts:[]}))}}
const practiceRevocation=await call('computer_run_plan',practiceRequest);onBatch=undefined;assert.equal(practiceRevocation.outcome,'success');assert.notEqual(practiceRevocation.practice.status,'recorded');assert.equal((await practiceStore.query(practiceScope)).entries.length,1)
deepMode=false
deepMode=true;deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];await rm(contractPath,{force:true})
const missingRecipe=structuredClone(deepRecipe);missingRecipe.id='fixture.missing';missingRecipe.root.nodes.old.next='done';missingRecipe.root.nodes.done={kind:'finish',outcome:'success',verify:[{target:'prefix',field:'expanded',equals:{literal:true}}]};delete missingRecipe.root.nodes.suffix
const missingPath=join(config,'missing-plan.json');await writeFile(missingPath,JSON.stringify(missingRecipe));libraryState=await library.inspectState();const missingSelection=await library.importFile(missingPath,'missing',libraryState.generation);libraryState=await library.inspectState();await library.select(missingSelection,libraryState.generation)
const missingRequest=repairRequest();delete missingRequest.recipe;missingRequest.use_selected=true;missingRequest.allowed_targets=[scope(prefixTarget),scope(oldTarget)];missingRequest.goals=[{...scope(prefixTarget),field:'expanded',equals:true}]
const missingScope={app:'fixture',intent:'preview',layout:'layout1',version:'v1',planDigest:missingSelection.digest};const missingPolicy={formatVersion:1,contracts:[{...practicePolicy.contracts[0],planDigest:missingSelection.digest,planId:missingRecipe.id,objectScope:missingRequest.object_scope,nodeIds:['prefix','old','done'],parentByTarget:{prefix:'nav-area',old:'nav-area'},recordFailures:false}]};await writeFile(practiceFile,JSON.stringify(missingPolicy))
const missingOff=await call('computer_run_plan',missingRequest);assert.notEqual(missingOff.outcome,'success');assert.equal((await practiceStore.query(missingScope)).failures.length,0)
missingPolicy.contracts[0].recordFailures=true;await writeFile(practiceFile,JSON.stringify(missingPolicy));await writeFile(contractPath,JSON.stringify({formatVersion:1,learning:false,contracts:[{...contract.contracts[0],app:'unrelated'}]}));deepPrefix=false;deepReceipts=[]
const missingOn=await call('computer_run_plan',missingRequest);assert.equal(missingOn.reason,'target_missing',JSON.stringify(missingOn));assert.equal(missingOn.practice.kind,'missing_observation',JSON.stringify(missingOn));assert.deepEqual(deepReceipts,['@sr:e1']);assert.equal((await practiceStore.query(missingScope)).failures[0].count,1)
const missingSearch=await call('computer_find_plans',{intent:'missing'});const missingOutline=await call('computer_find_plans',{plan_handle:missingSearch.entries[0].handle,layout:'layout1',node_id:'old'});assert.equal(missingOutline.outline.items[0].history.missingTargetCount,1);assert.equal(missingOutline.outline.items[0].history.verifiedRuns,0)
deepPrefix=false;deepReceipts=[];await writeFile(contractPath,JSON.stringify({formatVersion:1,learning:false,contracts:contract.contracts}));const relevantRepair=await call('computer_run_plan',missingRequest);assert.notEqual(relevantRepair.outcome,'success');assert.equal(relevantRepair.repair.reason,'repair_contract_unavailable');assert.equal((await practiceStore.query(missingScope)).failures[0].count,1);await writeFile(contractPath,JSON.stringify({formatVersion:1,learning:false,contracts:[{...contract.contracts[0],app:'unrelated'}]}))
deepPrefix=false;deepReceipts=[];let failureSnapshots=0;onSnapshot=async()=>{if(deepPrefix&&++failureSnapshots===3)await writeFile(practiceFile,JSON.stringify({formatVersion:1,contracts:[]}))}
const failureLateRevoke=await call('computer_run_plan',missingRequest);onSnapshot=undefined;assert.equal(failureLateRevoke.reason,'target_missing');assert(failureSnapshots>=3);assert.notEqual(failureLateRevoke.practice.status,'recorded');assert.equal((await practiceStore.query(missingScope)).failures[0].count,1);await writeFile(practiceFile,JSON.stringify(missingPolicy))
deepPrefix=false;deepReceipts=[];deepProtected=true;const missingProtected=await call('computer_run_plan',missingRequest);assert.notEqual(missingProtected.outcome,'success');assert.deepEqual(deepReceipts,[]);assert.equal((await practiceStore.query(missingScope)).failures[0].count,1);deepProtected=false
deepPrefix=false;deepReceipts=[];const missingStrict=structuredClone(missingRequest);missingStrict.repair_context.strict_original=true;await call('computer_run_plan',missingStrict);assert.equal((await practiceStore.query(missingScope)).failures[0].count,1)
deepPrefix=false;deepReceipts=[];deepIncomplete=true;await call('computer_run_plan',missingRequest);assert.deepEqual(deepReceipts,[]);assert.equal((await practiceStore.query(missingScope)).failures[0].count,1);deepIncomplete=false
deepPrefix=false;deepReceipts=[];deepPrefixUnknown=true;const missingPriorUnknown=await call('computer_run_plan',missingRequest);assert.notEqual(missingPriorUnknown.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1']);assert.equal((await practiceStore.query(missingScope)).failures[0].count,1);deepPrefixUnknown=false
deepPrefix=false;deepReceipts=[];state.toolPermissionContext.alwaysDenyRules={session:['mcp__computer-use__computer_click']};await call('computer_run_plan',missingRequest);state.toolPermissionContext.alwaysDenyRules={};assert.deepEqual(deepReceipts,[]);assert.equal((await practiceStore.query(missingScope)).failures[0].count,1)
missingPolicy.contracts[0].recordFailures=false;await writeFile(practiceFile,JSON.stringify(missingPolicy));const missingAfterRevocation=await call('computer_find_plans',{plan_handle:missingSearch.entries[0].handle,layout:'layout1',node_id:'old'});assert.equal(missingAfterRevocation.outline.items[0].history.missingTargetCount,0)
deepMode=false
deepMode=true;equivalentMode=true;deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
const oldArea=loc('group','old-nav','window','main-window'),oldEquivalentTarget=loc('button','old-open','group','old-nav'),oldEquivalentExit=loc('group','old-exit','group','old-nav')
const equivalentRecipe=structuredClone(deepRecipe);equivalentRecipe.id='fixture.equivalent';equivalentRecipe.root.targets.old=oldEquivalentTarget;equivalentRecipe.root.targets.exit=oldEquivalentExit
const equivalentPlanPath=join(config,'equivalent-plan.json');await writeFile(equivalentPlanPath,JSON.stringify(equivalentRecipe));libraryState=await library.inspectState();const equivalentSelection=await library.importFile(equivalentPlanPath,'equivalent',libraryState.generation);libraryState=await library.inspectState();await library.select(equivalentSelection,libraryState.generation)
const equivalentRequest=repairRequest();delete equivalentRequest.recipe;equivalentRequest.use_selected=true;equivalentRequest.allowed_targets=[scope(prefixTarget),scope(newTarget),scope(suffixTarget)];equivalentRequest.goals=[{...scope(loc('textfield','final-marker','window','main-window')),field:'value',equals:'yes'}]
const equivalentFile=join(contractRoot,'equivalent-contracts.json'),equivalentPolicy={formatVersion:1,contracts:[{id:'replace-old',enabled:true,app:'fixture',intent:'preview',layout:'layout1',version:'v1',planDigest:equivalentSelection.digest,objectScope:equivalentRequest.object_scope,goals:equivalentRequest.goals,context:contract.contracts[0].context,oldArea,newPage:contextMarker('layout-marker'),newExit:exitTarget,navigation:newTarget,navigationEffect:newTarget,entry:'old',region:['old'],oldExitNode:'old',continuation:'suffix',invalidatedTargets:['old','exit']}]}
await writeFile(equivalentFile,JSON.stringify(equivalentPolicy))
const equivalentFirst=await call('computer_run_plan',equivalentRequest);assert.equal(equivalentFirst.outcome,'success',JSON.stringify(equivalentFirst));assert.equal(equivalentFirst.repair.initialReason,'target_unknown');assert.equal(equivalentFirst.repair.learningStatus,'disabled');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e4']);assert.equal(equivalentFirst.repair.initialReceipts.length,1);assert.equal(equivalentFirst.repair.navigationReceipts.length,1);assert.equal(equivalentFirst.repair.continuationReceipts.length,1)
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];oldAreaVisible=true
const oldPresent=await call('computer_run_plan',equivalentRequest);assert.notEqual(oldPresent.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1']);oldAreaVisible=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];await writeFile(equivalentFile,JSON.stringify({formatVersion:1,contracts:[]}))
const noEquivalent=await call('computer_run_plan',equivalentRequest);assert.notEqual(noEquivalent.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1'])
await writeFile(equivalentFile,JSON.stringify(equivalentPolicy));deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];equivalentUnknown=true
const equivalentUncertain=await call('computer_run_plan',equivalentRequest);assert.notEqual(equivalentUncertain.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2']);assert.equal(equivalentUncertain.repair.navigationReceipts[0].delivery,'unknown');equivalentUnknown=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];equivalentNotSent=true
const equivalentNotDelivered=await call('computer_run_plan',equivalentRequest);assert.notEqual(equivalentNotDelivered.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1']);assert.equal(equivalentNotDelivered.repair.navigationReceipts[0].delivery,'not_sent',JSON.stringify(equivalentNotDelivered));equivalentNotSent=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];deepFailGoal=true
const equivalentFinal=await call('computer_run_plan',equivalentRequest);assert.notEqual(equivalentFinal.outcome,'success');assert.equal(equivalentFinal.repair.initialReceipts.length,1);assert.equal(equivalentFinal.repair.navigationReceipts.length,1);assert.equal(equivalentFinal.repair.continuationReceipts.length,1);assert.equal(equivalentFinal.repair.finalVerified,false);assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2','@sr:e4']);deepFailGoal=false
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];let equivSent=0;onBatch=async()=>{if(++equivSent===2)await writeFile(equivalentFile,JSON.stringify({formatVersion:1,contracts:[]}))}
const equivalentRevoked=await call('computer_run_plan',equivalentRequest);onBatch=undefined;assert.notEqual(equivalentRevoked.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2']);assert.equal(equivalentRevoked.repair.navigationReceipts[0].delivery,'delivered')
await writeFile(equivalentFile,JSON.stringify(equivalentPolicy));deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];const wrongGoal=structuredClone(equivalentRequest);wrongGoal.goals[0].equals='wrong'
const equivalentMismatch=await call('computer_run_plan',wrongGoal);assert.notEqual(equivalentMismatch.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1'])
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];const strictEquivalent=structuredClone(equivalentRequest);strictEquivalent.repair_context.strict_original=true
const equivalentStrict=await call('computer_run_plan',strictEquivalent);assert.notEqual(equivalentStrict.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1'])
deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];let equivalentAuthCount=0
const revokeEquivalent=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'&&++equivalentAuthCount===2)writeFileSync(equivalentFile,JSON.stringify({formatVersion:1,contracts:[]}));return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const beforeEquivalentDispatch=JSON.parse((await tool('computer_run_plan').call(equivalentRequest,ctx,revokeEquivalent,parent)).data[0].text);assert.notEqual(beforeEquivalentDispatch.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1']);assert.equal(beforeEquivalentDispatch.repair.navigationReceipts[0].delivery,'not_sent')
await writeFile(equivalentFile,JSON.stringify(equivalentPolicy));deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];let continuationAuthCount=0
const revokeBeforeSuffix=async(actual,input,context,message,id,force)=>{if(actual.mcpInfo.toolName==='computer_click'&&++continuationAuthCount===3)writeFileSync(equivalentFile,JSON.stringify({formatVersion:1,contracts:[]}));return force??await hasPermissionsToUseTool(actual,input,context,message,id)}
const suffixRevoked=JSON.parse((await tool('computer_run_plan').call(equivalentRequest,ctx,revokeBeforeSuffix,parent)).data[0].text);assert.notEqual(suffixRevoked.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1','@sr:e2']);assert.equal(suffixRevoked.repair.continuationReceipts[0].delivery,'not_sent')
const unrelatedPolicy=structuredClone(equivalentPolicy);unrelatedPolicy.contracts[0].oldArea.automationId='unrelated-old';await writeFile(equivalentFile,JSON.stringify(unrelatedPolicy));deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[]
const unrelatedFailure=await call('computer_run_plan',equivalentRequest);assert.notEqual(unrelatedFailure.outcome,'success');assert.equal(unrelatedFailure.repair.reason,'equivalence_boundary_unproven');assert.deepEqual(deepReceipts,['@sr:e1'])
deepMode=false;equivalentMode=false
const pageDir=join(config,'page-source');await mkdir(pageDir,{recursive:true});await writeFile(join(pageDir,'plan.json'),sourceBytes)
const pageEntries=Array.from({length:101},(_,i)=>({kind:'plan',id:'page.'+String(i).padStart(3,'0'),revision:1,digest,app:'Page App',intent:'paging',title:'Untrusted '+i,path:'plan.json'}))
const pageManifest=count=>JSON.stringify({formatVersion:1,source:'paged',entries:pageEntries.slice(0,count)})
await writeFile(join(pageDir,'manifest.json'),pageManifest(20));libraryState=await library.inspectState();await library.linkDirectory(pageDir,libraryState.generation)
const zeroPage=await call('computer_find_plans',{app:'Different App',intent:'paging'});assert.equal(zeroPage.entries.length,0);assert.equal(zeroPage.next_cursor,undefined)
const twenty=await call('computer_find_plans',{app:'Page App',intent:'paging'});assert.equal(twenty.entries.length,20);assert.equal(twenty.next_cursor,undefined)
await writeFile(join(pageDir,'manifest.json'),pageManifest(21));const first21=await call('computer_find_plans',{app:'Page App',intent:'paging'});assert.equal(first21.entries.length,20);assert(first21.next_cursor);const last21=await call('computer_find_plans',{cursor:first21.next_cursor});assert.equal(last21.entries.length,1);assert.equal(last21.next_cursor,undefined);await assert.rejects(()=>call('computer_find_plans',{cursor:first21.next_cursor}))
await writeFile(join(pageDir,'manifest.json'),pageManifest(101));let paged=await call('computer_find_plans',{app:'Page App',intent:'paging'}),ids=[];while(true){ids.push(...paged.entries.map(item=>item.id));if(!paged.next_cursor)break;paged=await call('computer_find_plans',{cursor:paged.next_cursor})}assert.equal(ids.length,101);assert.equal(new Set(ids).size,101)
const stalePage=await call('computer_find_plans',{app:'Page App',intent:'paging'});const modifiedEntries=structuredClone(pageEntries);modifiedEntries[0].title='Changed without generation';await writeFile(join(pageDir,'manifest.json'),JSON.stringify({formatVersion:1,source:'paged',entries:modifiedEntries}));await assert.rejects(()=>call('computer_find_plans',{cursor:stalePage.next_cursor}))
await writeFile(join(pageDir,'manifest.json'),pageManifest(101));const expiring=await call('computer_find_plans',{app:'Page App',intent:'paging'});await assert.rejects(()=>call('computer_find_plans',{cursor:expiring.next_cursor,app:'Different App'}));const realNow=Date.now;Date.now=()=>realNow()+300001;await assert.rejects(()=>call('computer_find_plans',{cursor:expiring.next_cursor}));Date.now=realNow
const oldGeneration=await call('computer_find_plans',{app:'Page App',intent:'paging'});libraryState=await library.inspectState();await library.select(equivalentSelection,libraryState.generation);await assert.rejects(()=>call('computer_find_plans',{cursor:oldGeneration.next_cursor}))
const crossCursor=await call('computer_find_plans',{app:'Page App',intent:'paging'});await settleComputerUseCalls(ctx.abortController.signal,async owner=>{assert.equal(await releaseComputerUseLock(owner),true)});regenerateSessionId();ctx.abortController=new AbortController();await assert.rejects(()=>call('computer_find_plans',{cursor:crossCursor.next_cursor}))
libraryState=await library.inspectState();await library.unlinkDirectory('paged',libraryState.generation)
deepMode=true;equivalentMode=true;deepStage=0;deepPrefix=false;deepSuffix=false;deepReceipts=[];libraryState=await library.inspectState();await library.select(equivalentSelection,libraryState.generation);await call('computer_observe',{kind:'controls',window_id:'w-1'})
let selectedSwitched=false;onBatch=async()=>{if(!selectedSwitched){selectedSwitched=true;const state=await library.inspectState();await library.select(practiceSelection,state.generation)}}
const selectedInterrupted=await call('computer_run_plan',equivalentRequest);onBatch=undefined;assert.notEqual(selectedInterrupted.outcome,'success');assert.deepEqual(deepReceipts,['@sr:e1']);assert.equal(selectedInterrupted.receipts[0].delivery,'delivered');deepMode=false;equivalentMode=false
const groupResults=[];let lastGroupRequest
for(const size of [3,10]) {
 groupMode=true;groupSize=size;groupValues=Array(size).fill(false);groupReceived=[]
 const groupObserved=await call('computer_observe',{kind:'controls',window_id:'w-1'});assert.equal(groupObserved.ok,true,JSON.stringify(groupObserved))
 const within={role:'group',name:'Independent'},scopes=Array.from({length:size},(_,i)=>({within,target:{role:'button',name:'Button '+i}}))
 const locators=Object.fromEntries(scopes.map((scope,i)=>['t'+i,{within,role:'button',name:scope.target.name}]))
 const actions=scopes.map((_,i)=>({target:'t'+i,effect:{target:'t'+i,field:'value',equals:{literal:true}}}))
 const groupRecipe={formatVersion:1,id:'fixture.group',revision:1,title:'Independent actions',appliesTo:{app:'Fixture',page:'Group'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:10,maxActions:16,totalMs:30000},root:{inputs:{},outputs:{},targets:locators,entry:'group',nodes:{group:{kind:'independentGroup',actions,verify:actions.map(a=>a.effect),next:'done'},done:{kind:'finish',outcome:'success',verify:actions.map(a=>a.effect)}}},subplans:{}}
 const groupRequest=JSON.parse(JSON.stringify({window_id:'w-1',recipe:groupRecipe,inputs:{},allowed_targets:scopes,allowed_outputs:[],goals:[{...scopes[0],field:'value',equals:true}],batch_groups:[{targets:scopes,effects:scopes.map(scope=>({...scope,field:'value',equals:true})),stable_layout:true,allow_inflight:true}]}))
 lastGroupRequest=groupRequest
 const before=calls.filter(command=>command==='batch').length,groupReport=await call('computer_run_plan',groupRequest)
 assert.equal(groupReport.outcome,'success',JSON.stringify(groupReport));assert.deepEqual(groupReceived,Array.from({length:size},(_,i)=>i));assert.equal(calls.filter(command=>command==='batch').length-before,1)
 assert.equal(groupReport.receipts.length,size);assert(groupReport.receipts.every(receipt=>receipt.delivery==='delivered'&&receipt.effect==='verified'))
 groupResults.push({size,physical:groupReport.physicalMetrics})
}
groupValues=Array(groupSize).fill(false);await call('computer_observe',{kind:'controls',window_id:'w-1'})
lastGroupRequest.recipe.limits.totalMs=100;hangBatch=true
const hung=await call('computer_run_plan',lastGroupRequest);assert.notEqual(hung.outcome,'success');assert(hung.receipts.every(receipt=>receipt.delivery==='unknown'))
const beforeIsolation=calls.length;await assert.rejects(()=>tool('computer_observe').call({kind:'windows'},ctx,canUse,parent));assert.equal(calls.length,beforeIsolation)
await assert.rejects(()=>settleComputerUseCalls(ctx.abortController.signal));await client.close();await server.close()
console.log(JSON.stringify({received:dynamicReceived,receipts:report.receipts.length,metrics:report.metrics,physical:dynamicCounts,library:{handleMs,handle:handleReport.physicalMetrics,selected:selectedReport.physicalMetrics},groups:groupResults,counts:Object.fromEntries([...new Set(calls)].map(k=>[k,calls.filter(x=>x===k).length]))}))
`
  const env: Record<string, string> = { OWN_SOURCE_ROOT: root, CLAUDE_CONFIG_DIR: join(directory, 'config'), USERPROFILE: join(directory, 'profile'), TEMP: directory, TMP: directory, TMPDIR: directory, NODE_PATH: join(root, 'node_modules') }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const scriptPath = join(directory, 'workflow.ts')
    await writeFile(scriptPath, script)
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER', '--preload', join(root, 'preload.ts'), scriptPath], { cwd: root, env, stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 60000)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timer))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    console.log('controlled wrapper receipt:', stdout.trim())
    expect(JSON.parse(stdout)).toMatchObject({ received: 10, receipts: 10 })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 40000)
