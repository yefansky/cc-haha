import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPlanHost } from '../../src/utils/computerUse/planHost.js'
import { runPlan } from '../../src/utils/computerUse/recipes/runtime.js'
import { runPlanInputSchema } from '../../src/utils/computerUse/planTool.js'
import { makeFixture } from './offline-fixture.js'

async function exercise(mode: 'unscoped' | 'scoped' | 'scope_changed' | 'scope_missing' | 'malicious_parent' | 'wrong_initial' | 'wrong_history' | 'duplicate_key' | 'similar_name') {
  const recipe=JSON.parse(readFileSync(resolve(import.meta.dir,'../../src/utils/computerUse/recipes/examples/bench-preview-a.v1.json'),'utf8'))
  if(mode==='malicious_parent') recipe.root.targets.option.within.name='画布缩放'
  // Caller permissions are independent of the untrusted, externally editable recipe.
  const callerTargets=[
    ...['文件','更多','导出子菜单','图片'].map(name=>({within:{role:'group',name:'文件菜单'},target:{role:'button',name}})),
    ...['PNG','范围','当前画板 A'].map(name=>({within:{role:'group',name:'图片设置'},target:{role:'button',name}})),
    ...['倍率','2 倍'].map(name=>({within:{role:'group',name:'导出倍率'},target:{role:'button',name}})),
    ...['预览','图像信息'].map(name=>({within:{role:'group',name:'预览信息'},target:{role:'button',name}})),
  ]
  const status={within:{role:'window',name:'CU Bench - virtual canvas'},target:{role:'textfield',automation_id:'preview-status'}}
  const previewAction={within:{role:'group',name:'预览信息'},target:{role:'button',name:'预览'}}
  const request=runPlanInputSchema.parse(JSON.parse(JSON.stringify({
    window_id:'w-1',recipe,inputs:{board:'画板 A',scale:'2 倍'},allowed_targets:callerTargets,batch_groups:[],
    allowed_outputs:[{...status,id:'previewText',field:'value'}],goals:[{...status,field:'value',output:'previewText',...(mode==='unscoped'?{}:{fresh_after:previewAction})}],
    ...(mode==='unscoped'?{}:{object_scope:{within:{role:'window',name:'CU Bench - virtual canvas'},target:{role:'textfield',automation_id:'current-settings'},field:'value',key:'当前设置',contains:'画板 A'}}),
  })))
  const f=makeFixture('standard'), abort=new AbortController()
  const host=createPlanHost(request,{
    windowId:'w-1',signal:abort.signal,isCurrent:()=>true,now:f.host.now,sleep:f.host.sleep,authorize:async()=>true,
    async execute(name,args,signal) {
      if(name==='computer_observe' && args.kind==='windows') return {ok:true,windows:[{id:'w-99',is_focused:true}]}
      if(name==='computer_observe' && args.kind==='controls') {
        const response=await f.host.observe(signal)
        if(response.kind!=='observed') return {ok:false}
        const snap=structuredClone(response.observation.snapshot) as {window:{id:string};tree:{children:Array<{native_id?:{value?:string};value?:string}>}}
        snap.window.id='w-1'
        if(['wrong_initial','wrong_history','duplicate_key','similar_name'].includes(mode) || ((mode==='scope_changed' || mode==='scope_missing') && f.received.includes('预览'))) {
          const node=snap.tree.children.find(item=>item.native_id?.value==='current-settings')
          if(node) { if(mode==='scope_missing') delete node.value; else if(mode==='wrong_history')node.value='当前设置：画板 B；上次：画板 A；格式 PNG；倍率 2 倍';else if(mode==='duplicate_key')node.value='当前设置：画板 A；当前设置：画板 B';else if(mode==='similar_name')node.value='当前设置：画板 AB；格式 PNG；倍率 2 倍';else node.value='当前设置：画板 B；格式 PNG；倍率 2 倍' }
        }
        return {ok:true,observation:{observation_id:response.observation.observationId},snapshot:snap}
      }
      if(name==='computer_batch') {
        const response=await f.host.guardedCall({name:'computer_batch',args,nodeIds:[],signal,deadline:Infinity})
        return response.kind==='allowed'?response.result:{ok:false}
      }
      return {ok:false}
    },
  })
  const result=await runPlan(recipe,request.inputs,host)
  return {result,received:f.received,counts:f.counts()}
}

test('production host fails closed without independently proven business scope', async () => {
  const {result,received,counts}=await exercise('unscoped')
  expect(result.reason).toBe('baseline_unknown')
  expect(result.outcome).not.toBe('success')
  expect(received).toEqual(['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍'])
  expect(counts.batches).toBe(8)
})

test('caller-scoped production host reaches ten receiver actions', async () => {
  const {result,received,counts}=await exercise('scoped')
  expect(result.reason).toBe('verified')
  expect(result.outcome).toBe('success')
  expect(received).toEqual(['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍','预览','图像信息'])
  expect(counts.batches).toBe(10)
})

test('changed scope after preview cannot trigger dependent info', async () => {
  const {result,received,counts}=await exercise('scope_changed')
  expect(result.outcome).not.toBe('success')
  expect(received).toEqual(['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍','预览'])
  expect(counts.batches).toBe(9)
})

test('missing scope after preview cannot trigger dependent info', async () => {
  const {result,received,counts}=await exercise('scope_missing')
  expect(result.outcome).not.toBe('success')
  expect(received).toEqual(['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍','预览'])
  expect(counts.batches).toBe(9)
})

test('recipe cannot expand caller permission to a same-named wrong parent', async () => {
  const {result,received,counts}=await exercise('malicious_parent')
  expect(result.outcome).not.toBe('success')
  expect(received).toEqual(['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率'])
  expect(counts.batches).toBe(7)
})

test('matching old result without independently received preview cannot satisfy caller freshness', async () => {
  const within={role:'group',name:'预览信息'}, preview={within,target:{role:'button',name:'预览'}}
  const status={within:{role:'window',name:'fixture'},target:{role:'textfield',automation_id:'status'}}
  const objectScope={within:{role:'window',name:'fixture'},target:{role:'textfield',automation_id:'settings'},field:'value',equals:'A PNG 2x'}
  const request=runPlanInputSchema.parse(JSON.parse(JSON.stringify({window_id:'w-1',recipe:{},inputs:{},allowed_targets:[preview],batch_groups:[],object_scope:objectScope,
    allowed_outputs:[{...status,id:'previewText',field:'value'}],goals:[{...status,field:'value',output:'previewText',fresh_after:preview}]})))
  const signal=new AbortController().signal
  const host=createPlanHost(request,{windowId:'w-1',signal,isCurrent:()=>true,now:()=>0,sleep:async()=>{},authorize:async()=>true,
    execute:async(name,args)=>name==='computer_observe' && args.kind==='windows' ? {ok:true,windows:[{id:'w-99',is_focused:true}]} : {ok:true,observation:{observation_id:'o1'},snapshot:{window:{id:'w-1'},snapshot_id:'s1',complete:true,ref_count:1,tree:{role:'window',name:'fixture',children:[
      {role:'textfield',native_id:{kind:'automation_id',value:'settings'},value:'A PNG 2x'},
      {role:'textfield',native_id:{kind:'automation_id',value:'status'},value:'2400 × 1600'},
      {role:'group',name:'预览信息',children:[{role:'button',name:'预览',ref_id:'@s1:e1',states:['enabled'],available_actions:['Click']}]},
    ]}}},
  })
  const observed=await host.observe(signal);if(observed.kind!=='observed')throw Error('fixture')
  expect(await host.verifyGoal(observed.observation,{previewText:'2400 × 1600'},signal)).toBe(false)
})

test('caller scope wrong initially stops before first action', async () => {
  const {result,received}=await exercise('wrong_initial')
  expect(result.outcome).not.toBe('success')
  expect(received).toEqual([])
})

for(const mode of ['wrong_history','duplicate_key','similar_name'] as const)test(`${mode} cannot authorize wrong object`,async()=>{const {result,received}=await exercise(mode);expect(result.outcome).not.toBe('success');expect(received).toEqual([])})
