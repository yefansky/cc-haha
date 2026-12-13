import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('production zoom projects image pixels to helper virtual pixels once for mixed DPI and negative origins; mac stays local', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'cc-haha-zoom-')), root = resolve(import.meta.dir, '../../..')
  const script = String.raw`
import {mock} from 'bun:test'
import assert from 'node:assert/strict'
const root=process.env.OWN_SOURCE_ROOT,calls=[]
const cp=await import('node:child_process'),forbidden=()=>{throw Error('real OS process is forbidden')}
mock.module('node:child_process',()=>({...cp,spawn:forbidden,spawnSync:forbidden,execFile:forbidden,execFileSync:forbidden}))
let origin={x:-1920,y:100},scale=1.5
mock.module(root+'/src/utils/computerUse/pythonBridge.ts',()=>({callPythonHelper:async(command,payload)=>{
 calls.push({command,payload});if(command==='get_display_size')return {width:1920,height:1080,originX:origin.x,originY:origin.y,scaleFactor:scale,displayId:2}
 if(command==='zoom')return {base64:'fixture',width:200,height:100};throw Error('unexpected helper '+command)
},withLegacyTemporaryClipboard:forbidden}))
const {createCliExecutor}=await import(root+'/src/utils/computerUse/executor.ts')
const {handleToolCall}=await import(root+'/src/vendor/computer-use-mcp/toolCalls.ts')
const executor=createCliExecutor({getMouseAnimationEnabled:()=>false,getHideBeforeActionEnabled:()=>false})
const adapter={serverName:'fixture',logger:{debug(){},info(){},error(){},warn(){},silly(){}},executor,isDisabled:()=>false,ensureOsPermissions:async()=>({granted:true}),getSubGates:()=>({}),getAutoUnhideEnabled:()=>false}
const overrides={allowedApps:[],grantFlags:{clipboardRead:false,clipboardWrite:false,systemKeyCombos:false},userDeniedBundleIds:[],coordinateMode:'pixels',lastScreenshot:{base64:'',width:960,height:540,displayWidth:1920,displayHeight:1080,originX:-1920,originY:100,displayId:2}}
for(const sample of [{x:-1920,y:100,scale:1.5},{x:2560,y:-300,scale:2},{x:0,y:0,scale:1}]){
 origin=sample;scale=sample.scale;overrides.lastScreenshot.originX=sample.x;overrides.lastScreenshot.originY=sample.y
 const response=await handleToolCall(adapter,'zoom',{region:[100,50,200,100]},overrides)
 assert(!response.isError);const payload=calls.at(-1).payload
 assert.equal(payload.x,sample.x+200);assert.equal(payload.y,sample.y+100);assert.equal(payload.width,200);assert.equal(payload.height,100)
}
const descriptor=Object.getOwnPropertyDescriptor(process,'platform');Object.defineProperty(process,'platform',{value:'darwin',configurable:true})
try{await executor.zoom({x:200,y:100,w:200,h:100},[],2);assert.equal(calls.at(-1).payload.x,200);assert.equal(calls.at(-1).payload.y,100)}finally{Object.defineProperty(process,'platform',descriptor)}
console.log(JSON.stringify({passed:true,samples:3}))
`
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--preload', join(root, 'preload.ts'), '--feature=TRANSCRIPT_CLASSIFIER', '-e', script], { cwd: root, env: { ...process.env, OWN_SOURCE_ROOT: root, CLAUDE_CONFIG_DIR: join(scratch, 'config'), USERPROFILE: join(scratch, 'profile'), TEMP: scratch, TMP: scratch, NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout)).toEqual({ passed: true, samples: 3 })
  } finally { await rm(scratch, { recursive: true, force: true }) }
})
