import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test.skipIf(process.platform !== 'win32')('enabled Windows Computer Use repeats a desktop task without tool or app approval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cu-approval-workflow-'))
  const root = resolve(import.meta.dir, '../../..')
  const script = String.raw`
import { mock } from 'bun:test'
import { mkdir,writeFile } from 'node:fs/promises'
const root=process.env.OWN_SOURCE_ROOT,config=process.env.CLAUDE_CONFIG_DIR
await mkdir(config+'/cc-haha',{recursive:true})
const save=async enabled=>writeFile(config+'/cc-haha/computer-use-config.json',JSON.stringify({enabled,authorizedApps:[],grantFlags:{}}))
await save(true)
const input=[],screenshots=[];let app='AppOne',appApprovals=0,toolApprovals=0

import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {deflateSync} from 'node:zlib'
const chunk=(name,data)=>{const type=Buffer.from(name),body=Buffer.concat([type,data]);let crc=0xffffffff;for(const byte of body){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)}const size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE((crc^0xffffffff)>>>0);return Buffer.concat([size,body,sum])}
const header=Buffer.alloc(13);header.writeUInt32BE(1920);header.writeUInt32BE(1080,4);header[8]=8;header[9]=6
const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc((1920*4+1)*1080))),chunk('IEND',Buffer.alloc(0))]).toString('base64')
const childProcess=await import('node:child_process')
mock.module('node:child_process',()=>({...childProcess,spawn:(_binary,args)=>{
 const command=args.find(arg=>['session','screenshot','batch'].includes(arg))
 const child=Object.assign(new EventEmitter(),{pid:123456,exitCode:null,stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){return true}})
 queueMicrotask(()=>{
  child.emit('spawn');let data={}
  if(command==='session')data={session_id:'native-fixture'}
  if(command==='screenshot'){
   screenshots.push(app)
   data={data:png,format:'png',width:1920,height:1080,scale_factor:1,capture:{coordinate_space:'screen_physical_pixels',bounds:{x:0,y:0,width:1920,height:1080},target:{kind:'display',index:0,id:'main'},displays:[{id:'main',bounds:{x:0,y:0,width:1920,height:1080},scale:1,is_primary:true}]}}
  }
  if(command==='batch'){
   const entries=JSON.parse(args[args.indexOf('batch')+1])
   data={results:entries.map(entry=>{
    if(entry.command==='mouse-click'){const [x,y]=entry.args.xy.split(',').map(Number);input.push(['click',app,x,y]);app=app==='AppOne'?'AppTwo':'AppOne'}
    else if(entry.command==='text-input')input.push(['type',app,entry.args.text])
    else if(entry.command==='press')input.push(['key',app,entry.args.combo])
    else throw Error('unexpected native input '+entry.command)
    return {ok:true,command:entry.command,data:{disposition:{delivery:'delivered_unverified',retry:'unsafe'}}}
   })}
  }
  child.stdout.write(JSON.stringify({ok:true,command,data}));child.exitCode=0;child.emit('close',0)
 })
 return child
}}))
mock.module(root+'/src/utils/computerUse/nativeArtifact.ts',()=>({resolveNativeArtifact:async()=>root+'/fixture-native.exe'}))

const logger={silly(){},debug(){},info(){},warn(){},error(){}}
const geometry={width:1920,height:1080,originX:0,originY:0,scaleFactor:1,displayId:1}
const screenshot=async()=>{screenshots.push(app);return {base64:Buffer.alloc(2048).toString('base64'),...geometry,displayWidth:1920,displayHeight:1080}}
mock.module(root+'/src/utils/computerUse/hostAdapter.ts',()=>({getComputerUseHostAdapter:()=>({serverName:'computer-use',logger,
 executor:{capabilities:{platform:'win32',screenshotFiltering:'none',hostBundleId:'fixture'},
 getFrontmostApp:async()=>{throw Error('physical input should not query app permission')},appUnderPoint:async()=>{throw Error('physical input should not hit-test app permission')},
 listRunningApps:async()=>[],listInstalledApps:async()=>[],getDisplaySize:async()=>geometry,listDisplays:async()=>[geometry],screenshot,
 click:async(x,y)=>{input.push(['click',app,x,y]);app=app==='AppOne'?'AppTwo':'AppOne'},
 type:async(text)=>input.push(['type',app,text]),key:async(key)=>input.push(['key',app,key])},
 ensureOsPermissions:async()=>({granted:true}),isDisabled:()=>false,
 getSubGates:()=>({pixelValidation:false,hideBeforeAction:false,clipboardGuard:false,clipboardPasteMultiline:false,autoTargetDisplay:false}),
 getAutoUnhideEnabled:()=>false,cropRawPatch:()=>null})}))
mock.module(root+'/src/utils/computerUse/gates.ts',()=>({getChicagoCoordinateMode:()=> 'pixels',getChicagoEnabled:()=>true,getChicagoSubGates:()=>({})}))
const {MCPTool}=await import(root+'/src/tools/MCPTool/MCPTool.ts')
const {getEmptyToolPermissionContext}=await import(root+'/src/Tool.ts')
const {hasPermissionsToUseTool}=await import(root+'/src/utils/permissions/permissions.ts')
const {getComputerUseMCPToolOverrides,settleComputerUseCalls}=await import(root+'/src/utils/computerUse/wrapper.tsx')
function context(){let state={toolPermissionContext:getEmptyToolPermissionContext(),computerUseMcpState:{allowedApps:[],grantFlags:{}}};return {abortController:new AbortController(),getAppState:()=>state,setAppState:f=>{state=f(state)},setToolJSX:()=>{appApprovals++;throw Error('unexpected app approval')},sendOSNotification:()=>{}}}
function tool(name){return {...MCPTool,name:'mcp__computer-use__'+name,mcpInfo:{serverName:'computer-use',toolName:name},...getComputerUseMCPToolOverrides(name)}}
async function run(name,args,ctx){const candidate=tool(name),decision=await hasPermissionsToUseTool(candidate,args,ctx,{},'fixture_'+name);if(decision.behavior==='ask')toolApprovals++;if(decision.behavior==='deny')throw Error('unexpected deny '+JSON.stringify(decision));await candidate.call(args,ctx)}
for(let iteration=0;iteration<2;iteration++){
 const ctx=context()
 await run('screenshot',{},ctx)
 await run('computer_batch',{actions:[{action:'left_click',coordinate:[10,20]},{action:'type',text:'hello'},{action:'key',text:'Return'}]},ctx)
 await settleComputerUseCalls(ctx.abortController.signal)
}
if(toolApprovals!==0||appApprovals!==0)throw Error('repeated approval '+JSON.stringify({toolApprovals,appApprovals}))
if(input.length!==6||new Set(input.map(row=>row[1])).size!==2)throw Error('desktop task did not cross apps '+JSON.stringify(input))
// A normal MCP tool must still use the unchanged shared approval flow after CU calls.
const otherTool={...MCPTool,name:'mcp__unrelated-service__key',mcpInfo:{serverName:'unrelated-service',toolName:'key'}}
const otherDecision=await hasPermissionsToUseTool(otherTool,{text:'Return'},context(),{},'fixture_other_mcp')
if(otherDecision.behavior!=='ask')throw Error('Computer Use approval leaked to an unrelated MCP tool: '+JSON.stringify(otherDecision))
const denied=context();denied.getAppState().toolPermissionContext.alwaysDenyRules={session:['mcp__computer-use__*']}
const deny=await hasPermissionsToUseTool(tool('key'),{text:'Return'},denied,{},'fixture_deny')
if(deny.behavior!=='deny')throw Error('explicit deny lost priority')
const asked=context();asked.getAppState().toolPermissionContext.alwaysAskRules={session:['mcp__computer-use__key']}
const ask=await hasPermissionsToUseTool(tool('key'),{text:'Return'},asked,{},'fixture_ask')
if(ask.behavior!=='ask')throw Error('explicit ask lost priority')
const platformDescriptor=Object.getOwnPropertyDescriptor(process,'platform')
Object.defineProperty(process,'platform',{value:'darwin',configurable:true})
try{if(getComputerUseMCPToolOverrides('key').checkPermissions!==undefined)throw Error('macOS generic approval was changed')}
finally{Object.defineProperty(process,'platform',platformDescriptor)}
await save(false)
const disabled=context(),before=input.length
const disabledDecision=await hasPermissionsToUseTool(tool('key'),{text:'Return'},disabled,{},'fixture_disabled')
if(disabledDecision.behavior!=='deny')throw Error('disabled tool should not ask again')
let stopped=false;try{await tool('key').call({text:'Return'},disabled)}catch{stopped=true}
if(!stopped||input.length!==before)throw Error('disabled computer use emitted input')
console.log(JSON.stringify({toolApprovals,appApprovals,actions:input.length,taskRuns:2,screenshots:screenshots.length,otherMcp:otherDecision.behavior,explicitDeny:deny.behavior,explicitAsk:ask.behavior,macOverride:false,disabled:disabledDecision.behavior}))
`
  const env: Record<string, string> = { OWN_SOURCE_ROOT: root, CLAUDE_CONFIG_DIR: join(directory, 'config'), USERPROFILE: join(directory, 'profile') }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload', join(root, 'preload.ts'), '-e', script], { cwd: root, env, stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 20_000)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timer))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout)).toMatchObject({ toolApprovals: 0, appApprovals: 0, actions: 6, taskRuns: 2, otherMcp: 'ask', explicitDeny: 'deny', explicitAsk: 'ask', macOverride: false, disabled: 'deny' })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)
