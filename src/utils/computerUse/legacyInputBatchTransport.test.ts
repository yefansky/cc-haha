import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// The full dispatcher/executor/bridge chain runs. The OS launcher redirects the
// one helper process into a Python fixture that loads the production functions.
test.skipIf(process.platform !== 'win32')('Windows input sequences use one helper and captured screenshot coordinates', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cu-input-batch-'))
  const root = path.resolve(import.meta.dir, '../../..').replaceAll('\\', '/')
  const entry = path.join(scratch, 'transport.ts')
  try {
    await mkdir(path.join(scratch, 'config'), { recursive: true })
    await writeFile(entry, String.raw`
import {mock} from 'bun:test'
import {mkdir,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
const root=process.argv[2],scratch=process.argv[3],config=join(scratch,'config'),calls=[],observations=[]
const cp=await import('node:child_process')
const forbidden=()=>{throw Error('unexpected OS subprocess')}
mock.module('node:child_process',()=>({...cp,spawn:forbidden,spawnSync:forbidden,execFile:forbidden,execFileSync:forbidden}))
mock.module(root+'/src/utils/execFileNoThrow.ts',()=>({execFileNoThrow:async(binary,args)=>{
 if(binary!=='icacls'||args[0]!==join(config,'.runtime/venv/Scripts/python.exe')||JSON.stringify(args.slice(1))!==JSON.stringify(['/setintegritylevel','Medium']))throw Error('unexpected bootstrap command')
 return {code:0,stdout:'',stderr:''}
},execFileNoThrowWithCwd:forbidden,execSyncWithDefaults_DEPRECATED:forbidden}))
let failureMode,openResult,cursor={x:0,y:0};let geometry={width:2560,height:1440,originX:2560,originY:0,scaleFactor:1.75,displayId:2}
mock.module(root+'/src/utils/computerUse/legacyHelperProcess.ts',()=>({LegacyHelperProcessError:class extends Error{},launchLegacyHelper(options){
 options.checkActive?.()
 const command=options.args[1],payload=JSON.parse(options.args[3])
 calls.push({command,payload})
 const receipt=()=>({owner:options.env.CC_HAHA_LEGACY_INPUT_OWNER,releaseConfirmed:true,keys:[],buttons:[]})
 if(command==='input_batch'||command==='move_mouse'){
  if(!options.env.CC_HAHA_LEGACY_INPUT_OWNER)throw Error('input batch did not enter input ownership')
  const actions=command==='input_batch'?payload.actions:[{command:'move_mouse',payload}]
  const child=Bun.spawn(['python',root+'/runtime/test_windows_batch.py','--transport',JSON.stringify(actions),scratch,...(failureMode?[failureMode==='cancelled'?'--fail-unicode':failureMode]:[])],{env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},stdout:'pipe',stderr:'pipe'})
  return {exited:child.exited.then(()=>{}),result:(async()=>{
   const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited])
   if(code!==0)throw Error('Python production fixture failed '+stderr)
   const observed=JSON.parse(stdout);observations.push(observed)
   for(const event of observed.events)if(event[0]==='move')cursor={x:event[1],y:event[2]}
   return {stdout:JSON.stringify({ok:true,result:observed.result,legacyInput:{...observed.legacyInput,owner:options.env.CC_HAHA_LEGACY_INPUT_OWNER}}),stderr:'',code:0,spawned:true,cancelled:failureMode==='cancelled',timedOut:false,outputLimited:false}
  })()}
 }
 const result=command==='get_display_size'?geometry:command==='cursor_position'?cursor:command==='list_installed_apps'?[{bundleId:'fixture.exe',displayName:'Fixture'}]:command==='open_app'?openResult:true
 return {exited:Promise.resolve(),result:Promise.resolve({stdout:JSON.stringify({ok:true,result,legacyInput:receipt()}),stderr:'',code:0,spawned:true,cancelled:false,timedOut:false,outputLimited:false})}
}}))
mock.module(root+'/src/utils/computerUse/legacyHelperKeeper.ts',()=>({launchLegacyKeeper(options){let closed=false;return {ready:Promise.resolve(),exited:Promise.resolve(),isClosed:()=>closed,assertLive(){},close:async()=>{closed=true;return {owner:options.owner,releaseConfirmed:true,keys:[],buttons:[]}}}}}))
const {getComputerUseRuntimeResources}=await import(root+'/src/utils/computerUse/runtimeResources.ts')
const runtime=join(config,'.runtime'),resources=getComputerUseRuntimeResources('win32')
await mkdir(join(runtime,'venv/Scripts'),{recursive:true});await mkdir(join(config,'cc-haha'),{recursive:true})
for(const name of ['python.exe','pip.exe'])await writeFile(join(runtime,'venv/Scripts',name),'not executable')
await writeFile(join(runtime,'requirements.sha256'),createHash('sha256').update(resources.requirements).digest('hex'))
await writeFile(join(config,'cc-haha/computer-use-config.json'),JSON.stringify({enabled:true}))
const {createCliExecutor}=await import(root+'/src/utils/computerUse/executor.ts')
const {withComputerUseRequest}=await import(root+'/src/utils/computerUse/requestGuard.ts')
const {cleanupLegacyComputerUseAfterTurn}=await import(root+'/src/utils/computerUse/pythonBridge.ts')
const {handleToolCall}=await import(root+'/src/vendor/computer-use-mcp/toolCalls.ts')
const controller=new AbortController(),executor=createCliExecutor({getMouseAnimationEnabled:()=>false,getHideBeforeActionEnabled:()=>false})
const adapter={serverName:'test',logger:{debug(){},warn(){},info(){},error(){},silly(){}},executor,isDisabled:()=>false,ensureOsPermissions:async()=>({granted:true}),getSubGates:()=>({pixelValidation:false,hideBeforeAction:false,clipboardGuard:false}),getAutoUnhideEnabled:()=>false}
const base={allowedApps:[],grantFlags:{clipboardRead:false,clipboardWrite:false,systemKeyCombos:false},userDeniedBundleIds:[],coordinateMode:'pixels',selectedDisplayId:2}
const invoke=(actions,overrides)=>withComputerUseRequest({signal:controller.signal,isCurrent:()=>true},()=>handleToolCall(adapter,'computer_batch',{actions},overrides))
const call=(name,args,overrides=base)=>withComputerUseRequest({signal:controller.signal,isCurrent:()=>true},()=>handleToolCall(adapter,name,args,overrides))
for(const display of [
 {width:2560,height:1440,originX:2560,originY:0,scaleFactor:1.5,displayId:2},
 {width:1920,height:1080,originX:-1920,originY:-1080,scaleFactor:2,displayId:2},
]){
 geometry=display
 const coordinate=[500,250]
 const moved=await call('mouse_move',{coordinate})
 if(moved.isError||cursor.x!==coordinate[0]+display.originX||cursor.y!==coordinate[1]+display.originY)throw Error('cold pointer incorrectly divided by DPI '+JSON.stringify({moved,cursor}))
 const position=JSON.parse((await call('cursor_position',{})).content[0].text)
 if(position.coordinateSpace!=='display_pixels'||position.x!==coordinate[0]||position.y!==coordinate[1])throw Error('cold pointer inverse mismatch '+JSON.stringify(position))
 const again=await call('mouse_move',{coordinate:[position.x,position.y]})
 if(again.isError||cursor.x!==coordinate[0]+display.originX||cursor.y!==coordinate[1]+display.originY)throw Error('cold pointer coordinates cannot roundtrip')
}
for(const status of ['restored','activation_unconfirmed','launched']){
 openResult={status,...(status==='launched'?{}:{windowHwnd:'123',foreground:status==='restored'})}
 const response=await call('open_application',{app:'Fixture'})
 const output=JSON.parse(response.content[0].text)
 if(output.status!==status||Boolean(response.isError)!==(status==='activation_unconfirmed'))throw Error('open status misreported '+JSON.stringify(response))
 if(status==='launched'&&!output.message.includes('not yet been observed'))throw Error('launch was reported as observed window')
}
for(const shot of [
 {width:1456,height:817,displayWidth:2560,displayHeight:1440,originX:2560,originY:0,coordinate:[814,346],expected:[3991,610]},
 {width:1920,height:1080,displayWidth:1920,displayHeight:1080,originX:-1920,originY:-1080,coordinate:[0,0],expected:[-1920,-1080]},
 {width:1000,height:500,displayWidth:2000,displayHeight:1000,originX:0,originY:0,coordinate:[500,250],expected:[1000,500]},
]){
 const start=calls.length
 const response=await invoke([{action:'left_click',coordinate:shot.coordinate},{action:'type',text:'中文😀'},{action:'key',text:'Return'}],{...base,lastScreenshot:{base64:'',...shot,displayId:2}})
 if(response.isError)throw Error(JSON.stringify(response))
 const emitted=calls.slice(start)
 if(emitted.length!==1||emitted[0].command!=='input_batch')throw Error('sequence was split into helpers '+JSON.stringify(emitted))
 const batch=emitted[0].payload.actions
 if(batch.length!==3||batch[0].payload.x!==shot.expected[0]||batch[0].payload.y!==shot.expected[1])throw Error('captured coordinate conversion mismatch '+JSON.stringify(batch))
 const content=JSON.parse(response.content[0].text)
 if(content.completed.length!==3)throw Error('batch result lost completed actions '+JSON.stringify(content))
 if(observations.at(-1).result.completed.length!==3)throw Error('production Python batch did not run all steps')
}
const start=calls.length
const failed=await invoke([{action:'left_click',coordinate:[10,20]},{action:'key',text:'DefinitelyNotAKey'},{action:'type',text:'must not type'}],{...base,lastScreenshot:{base64:'',width:1920,height:1080,displayWidth:1920,displayHeight:1080,originX:0,originY:0,displayId:2}})
if(!failed.isError)throw Error('failed second action was returned as success')
const details=JSON.parse(failed.content[0].text)
if(details.completed.length!==1||details.failed.index!==1||details.remaining!==1)throw Error('failure progress mismatch '+JSON.stringify(details))
const observed=observations.at(-1)
if(observed.result.failed.index!==1||observed.result.completed.length!==1)throw Error('Python progress was lost')
if(observed.events.some(event=>event[0]==='write'))throw Error('failed batch emitted the text tail')
if(calls.slice(start).filter(call=>call.command==='input_batch').length!==1)throw Error('failed sequence was retried')
for(const mode of ['--fail-unicode','cancelled','--partial-unicode']){
 failureMode=mode
 const before=calls.length
 const response=await invoke([{action:'left_click',coordinate:[10,20]},{action:'type',text:'中文'},{action:'key',text:'Return'}],{...base,lastScreenshot:{base64:'',width:1920,height:1080,displayWidth:1920,displayHeight:1080,originX:0,originY:0,displayId:2}})
 if(!response.isError)throw Error('OS failure was reported as success '+mode)
 const progress=JSON.parse(response.content[0].text)
 if(progress.completed.length!==1||progress.failed.index!==1||progress.remaining!==1)throw Error('OS failure lost prefix progress '+JSON.stringify(progress))
 if(!progress.failed.output.includes('SendInput delivered'))throw Error('OS error lost '+JSON.stringify(progress))
 const observed=observations.at(-1)
 if(observed.events.some(event=>event[0]==='down'&&event[1]==='enter'))throw Error('OS failure emitted the Enter tail')
 if(calls.slice(before).length!==1||calls[before].command!=='input_batch')throw Error('OS failure was retried or queried again')
 if(mode==='cancelled'&&!progress.failed.output.includes('cancelled'))throw Error('cancel receipt lost cancellation status')
}
await cleanupLegacyComputerUseAfterTurn(controller.signal)
console.log(JSON.stringify({passed:true,sequences:observations.length,inputBatchCalls:calls.filter(call=>call.command==='input_batch').length}))
`)
    const child = Bun.spawn([process.execPath, '--preload', path.join(root, 'preload.ts'), '--feature=TRANSCRIPT_CLASSIFIER', entry, root, scratch],
      { cwd: root, env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(scratch, 'config'), NODE_ENV: 'test', PYTHONDONTWRITEBYTECODE: '1' }, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout)).toMatchObject({ passed: true, sequences: 11, inputBatchCalls: 7 })
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 30_000)
