import { expect, test } from 'bun:test'
import { createUnifiedCoordinator } from './unifiedCoordinator.js'
import type { AgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import type { CuCallToolResult } from '../../vendor/computer-use-mcp/toolCalls.js'
const capture={coordinate_space:'screen_physical_pixels',bounds:{x:-1920,y:0,width:1920,height:1080},target:{kind:'display',index:1,id:'secondary'},displays:[{id:'secondary',bounds:{x:-1920,y:0,width:1920,height:1080},scale:1.5,is_primary:false}]}
function read(result:CuCallToolResult){const item=result.content.find(item=>item.type==='text');return JSON.parse(item?.type==='text'?item.text:'{}')}
function response(command:string,data:unknown):CuCallToolResult{return {content:[{type:'text',text:JSON.stringify({ok:true,command,data})},...(command==='screenshot'?[{type:'image' as const,data:'AQ==',mimeType:'image/png'}]:[])]}}

test('raw screenshot and structured point share one image source and one legacy projection',async()=>{
 const coordinator=createUnifiedCoordinator('host'),calls:AgentDesktopInput[]=[]
 const execute=async(input:AgentDesktopInput)=>{calls.push(input);return input.command==='screenshot'?response('screenshot',{width:960,height:540,capture}):response('batch',{results:[{ok:true,command:'mouse-click',data:{disposition:{delivery:'delivered_unverified'}}}]})}
 const raw=read(await coordinator.executeRaw({command:'screenshot'},execute))
 expect(raw.observation.kind).toBe('screenshot')
 expect(coordinator.getLegacyScreenshot()).toMatchObject({base64:'AQ==',width:960,displayWidth:1920,originX:-1920})
 expect(coordinator.getLegacyScreenshot()).not.toHaveProperty('displayId')
 coordinator.setLegacyDisplayId(7)
 expect(coordinator.getLegacyScreenshot()?.displayId).toBe(7)
 const point={kind:'point',observation_id:raw.observation.observation_id,x:100,y:50}
 expect(read(await coordinator.execute('computer_click',{target:point},execute)).ok).toBe(true)
 expect(JSON.parse(calls[1]!.args![0]!)[0].args.xy).toBe('-1720,100')
 await coordinator.executeRaw({command:'snapshot'},async()=>response('snapshot',{snapshot_id:'s-raw',window:{id:'w-42',title:'Fixture'}}))
 expect(coordinator.getLegacyScreenshot()).toBeUndefined()
 expect(read(await coordinator.execute('computer_click',{target:point},execute)).error.code).toBe('observation_stale')
})

test('raw physical mouse input is not scaled and explicit window changes invalidate the same image',async()=>{
 const coordinator=createUnifiedCoordinator('host')
 await coordinator.executeRaw({command:'screenshot'},async()=>response('screenshot',{width:960,height:540,capture}))
 const input={command:'mouse-click',args:['--xy=-1800,100']}
 let forwarded:AgentDesktopInput|undefined
 const physical=read(await coordinator.executeRaw(input,async value=>{forwarded=value;return response('mouse-click',{disposition:{delivery:'delivered_unverified'}})}))
 expect(forwarded).toEqual(input)
 expect(physical.computer_use.receipts[0]).toMatchObject({route:'keyboard_mouse',delivery:'delivered'})
 expect(coordinator.getLegacyScreenshot()).toBeDefined()
 await coordinator.executeRaw({command:'move-window',args:['w-42','1','2']},async()=>response('move-window',{disposition:{delivery:'delivered_unverified'}}))
 expect(coordinator.getLegacyScreenshot()).toBeUndefined()
})

test('unlocated window screenshot preserves raw output but does not fabricate a clickable source',async()=>{
 const coordinator=createUnifiedCoordinator('host')
 await coordinator.executeRaw({command:'screenshot'},async()=>response('screenshot',{width:960,height:540,capture}))
 const raw=await coordinator.executeRaw({command:'screenshot',args:['--window-id','w-42']},async()=>response('screenshot',{width:800,height:600,scale_factor:1.5}))
 expect(raw.content.some(item=>item.type==='image')).toBe(true)
 expect(read(raw).observation).toBeUndefined()
 expect(coordinator.getLegacyScreenshot()).toBeUndefined()
})



test('formal point does not silently promote legacy capture into a native guard source',async()=>{
 const coordinator=createUnifiedCoordinator('host')
 const observation=coordinator.recordLegacyScreenshot({base64:'AQ==',width:960,height:540,displayWidth:1920,displayHeight:1080,originX:-1920,originY:0,displayId:7})
 let calls=0
 const result=read(await coordinator.execute('computer_click',{target:{kind:'point',observation_id:observation.observation_id,x:10,y:20}},async()=>{calls++;return response('batch',{})}))
 expect(result.error).toMatchObject({code:'unsupported',delivery:'not_sent'})
 expect(calls).toBe(0)
})

test('unlocated first raw image is not confused with a session that never observed an image',async()=>{
 const coordinator=createUnifiedCoordinator('host')
 await coordinator.executeRaw({command:'screenshot',args:['--window-id','w-42']},async()=>response('screenshot',{width:800,height:600,scale_factor:1.5}))
 expect(()=>coordinator.session.getLegacyPointerObservation()).toThrow('observation_stale')
})


test('legacy selected display is matched by geometry rather than assuming equal native ordinal',async()=>{
 const coordinator=createUnifiedCoordinator('host'),calls:AgentDesktopInput[]=[]
 const primary={id:'primary',bounds:{x:0,y:0,width:1920,height:1080},scale:1,is_primary:true}
 const executor=async(input:AgentDesktopInput)=>{
  calls.push(input)
  if(input.command==='list-displays')return response('list-displays',[primary,...capture.displays])
  return response('screenshot',{width:960,height:540,capture})
 }
 await coordinator.observeLegacyScreenshot(7,async id=>{expect(id).toBe(7);return {originX:-1920,originY:0,width:1920,height:1080}},executor)
 expect(calls.map(call=>call.command)).toEqual(['list-displays','screenshot'])
 expect(calls[1]!.args).toEqual(['--screen','1'])
 expect(coordinator.getLegacyScreenshot()?.displayId).toBe(7)
 await coordinator.executeRaw({command:'screenshot'},async()=>response('screenshot',{width:960,height:540,capture}))
 expect(coordinator.getLegacyScreenshot()).not.toHaveProperty('displayId')
})


test('confirmed raw native session end retires the host observation and aliases',async()=>{
 const coordinator=createUnifiedCoordinator('host')
 await coordinator.executeRaw({command:'screenshot'},async()=>response('screenshot',{width:960,height:540,capture}))
 const old=coordinator.session.getCurrentObservation()!
 await coordinator.executeRaw({command:'session',args:['end']},async()=>response('session',{session_id:'owned',ended_at:'2026-12-13T00:00:00Z'}))
 expect(coordinator.getLegacyScreenshot()).toBeUndefined()
 expect(()=>coordinator.session.assertCurrentObservation(old.observation_id)).toThrow('observation_stale')
})


test('a native deadline inside expanded repeat preserves partial progress instead of completing the original action',async()=>{
 const coordinator=createUnifiedCoordinator('host')
 let calls=0
 const result=read(await coordinator.execute('computer_key',{keys:'a',repeat:2},async()=>{
  calls++
  return response('batch',{results:[{index:0,command:'press',execution:'completed',ok:true,data:{disposition:{delivery:'delivered_unverified'}}}],total_entries:2,completed_entries:1,not_started_entries:1,stopped:{reason:'deadline',after_index:0}})
 }))
 expect(calls).toBe(1)
 expect(result.ok).toBe(false)
 expect(result.completed).toBe(0)
 expect(result.receipts[0]).toMatchObject({delivery:'unknown',native_progress:{expected_commands:2,returned_commands:1,completed_commands:1}})
 expect(result.native_progress).toMatchObject({not_started_commands:1,stopped:{reason:'deadline',after_index:0}})
})
