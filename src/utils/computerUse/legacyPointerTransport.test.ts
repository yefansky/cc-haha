import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Keep the real dispatcher, coordinate conversion, executor, bridge and ALS.
// Only the OS subprocess boundary is fake; a real subprocess would be unsafe here.
test.skipIf(process.platform !== 'win32')('Windows scaled click reaches the real helper transport without app permission lookups', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cu-pointer-transport-'))
  const root = path.resolve(import.meta.dir, '../../..').replaceAll('\\', '/')
  const entry = path.join(scratch, 'transport.ts')
  try {
    await mkdir(path.join(scratch, 'config'), { recursive: true })
    await writeFile(entry, String.raw`
import {mock} from 'bun:test'
import {mkdir,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
const root=process.argv[2], config=join(process.argv[3],'config'), calls=[]
const identity={pid:123,rootHwnd:'456',executable:'G:/fixture.exe',processCreated:'123.5'}
const cp=await import('node:child_process')
const forbidden=()=>{throw Error('unexpected OS subprocess')}
mock.module('node:child_process',()=>({...cp,spawn:forbidden,spawnSync:forbidden,execFile:forbidden,execFileSync:forbidden}))
mock.module(root+'/src/utils/execFileNoThrow.ts',()=>({execFileNoThrow:async(binary,args)=>{
 if(binary!=='icacls'||args[0]!==join(config,'.runtime/venv/Scripts/python.exe')||JSON.stringify(args.slice(1))!==JSON.stringify(['/setintegritylevel','Medium']))throw Error('unexpected bootstrap command')
 return {code:0,stdout:'',stderr:''}
},execFileNoThrowWithCwd:forbidden,execSyncWithDefaults_DEPRECATED:forbidden}))
mock.module(root+'/src/utils/computerUse/legacyHelperProcess.ts',()=>({LegacyHelperProcessError:class extends Error{},launchLegacyHelper(options){
 options.checkActive?.()
 const command=options.args[1],payload=JSON.parse(options.args[3]),context=options.env.CC_HAHA_LEGACY_WINDOWS_INPUT_CONTEXT
 let result=true
 if(command==='frontmost_app'||command==='app_under_point')result={bundleId:'fixture',displayName:'fixture',windowsInputIdentity:identity}
 if(command==='get_display_size')result={width:2560,height:1440,originX:0,originY:0,scaleFactor:1,displayId:1}
 if(command==='click'){
  if(context!==undefined)throw Error('obsolete application permission context still present')
  if(payload.x!==1431||payload.y!==610)throw Error('coordinate conversion was inconsistent')
 }
 calls.push(command)
 return {exited:Promise.resolve(),result:Promise.resolve({stdout:JSON.stringify({ok:true,result,legacyInput:{owner:options.env.CC_HAHA_LEGACY_INPUT_OWNER,releaseConfirmed:true,keys:[],buttons:[]}}),stderr:'',code:0,spawned:true,cancelled:false,timedOut:false,outputLimited:false})}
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
const overrides={allowedApps:[{bundleId:'fixture',displayName:'fixture',tier:'full'}],grantFlags:{clipboardRead:false,clipboardWrite:false,systemKeyCombos:false},userDeniedBundleIds:[],coordinateMode:'pixels',lastScreenshot:{base64:'',width:1456,height:817,displayWidth:2560,displayHeight:1440,originX:0,originY:0,displayId:1,scaleFactor:1}}
const response=await withComputerUseRequest({signal:controller.signal,isCurrent:()=>true},()=>handleToolCall(adapter,'left_click',{coordinate:[814,346]},overrides))
if(response.isError)throw Error(JSON.stringify(response))
await cleanupLegacyComputerUseAfterTurn(controller.signal)
if(calls.filter(c=>c==='click').length!==1)throw Error('unexpected repeated click')
if(calls.some(c=>c==='frontmost_app'||c==='app_under_point'))throw Error('unnecessary application permission query')
console.log(JSON.stringify({passed:true,calls}))
`)
    const child = Bun.spawn([process.execPath, '--preload', path.join(root, 'preload.ts'), '--feature=TRANSCRIPT_CLASSIFIER', entry, root, scratch],
      { cwd: root, env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(scratch, 'config'), NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout).passed).toBe(true)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
