import { describe, expect, test } from 'bun:test'
import { JSDOM } from '../../desktop/node_modules/jsdom/lib/api.js'
import { assessDomTarget, createWebObserver } from '../../src/utils/computerUse/recipes/web/observer.js'
import { runPlan } from '../../src/utils/computerUse/recipes/runtime.js'
import { createWebPlanHost } from '../../src/utils/computerUse/recipes/web/host.js'

function fixture(html='<section aria-label="设置"><button>打开</button></section>', limits: {maxNodes?:number;maxDepth?:number}={}) {
  const dom=new JSDOM(`<!doctype html><body>${html}</body>`,{url:'https://fixture.invalid/'})
  const document=dom.window.document as unknown as Document, controller=new AbortController()
  let authorized=true, current=true, coverage=true, actionable:'actionable'|'disabled'|'unknown'='actionable'
  const observer=createWebObserver({document,root:document.body,windowId:'w-1',frameId:'test-frame',authorizedOrigin:'https://fixture.invalid',signal:controller.signal,
    isAuthorized:()=>authorized,isCurrent:()=>current,isCoverageComplete:()=>coverage,assessLive:async()=>actionable,...limits})
  return {dom,document,controller,observer,revoke:()=>{authorized=false},navigate:()=>{current=false},unknownCoverage:()=>{coverage=false},setActionable:(v:typeof actionable)=>{actionable=v}}
}
function find(tree: unknown, role: string, name: string): Record<string,unknown> | undefined {
  if(!tree || typeof tree!=='object') return
  const node=tree as Record<string,unknown>
  if(node.role===role && node.name===name) return node
  if(Array.isArray(node.children)) for(const child of node.children){const result=find(child,role,name);if(result)return result}
}

describe('authorized web observation adapter in an isolated DOM simulation',()=>{
  test('reads only the passed scope and rejects a stale ref after redraw',async()=>{
    const f=fixture(), result=f.observer.observe(); expect(result.kind).toBe('observed'); if(result.kind!=='observed')return
    const target=find(result.observation.snapshot.tree,'button','打开'); expect(target?.ref_id).toBeDefined()
    expect((await f.observer.resolveAction(String(target!.ref_id),result.observation.observationId)).kind).toBe('resolved')
    f.document.querySelector('button')!.replaceWith(f.document.createElement('button'))
    expect((await f.observer.resolveAction(String(target!.ref_id),result.observation.observationId)).kind).toBe('stopped')
    f.observer.dispose(); f.dom.window.close()
  })
  test('denies changed authorization, navigation, abort, and live obstruction',async()=>{
    for(const reason of ['revoke','navigate','abort','obstruct'] as const){
      const f=fixture(), result=f.observer.observe(); if(result.kind!=='observed')throw Error('fixture')
      const ref=String(find(result.observation.snapshot.tree,'button','打开')?.ref_id)
      if(reason==='revoke')f.revoke(); if(reason==='navigate')f.navigate(); if(reason==='abort')f.controller.abort(); if(reason==='obstruct')f.setActionable('unknown')
      expect((await f.observer.resolveAction(ref,result.observation.observationId)).kind).toBe('stopped')
      f.observer.dispose(); f.dom.window.close()
    }
  })
  test('unobserved frames and uncertain coverage are never complete',()=>{
    const f=fixture('<section><iframe src="https://other.invalid/"></iframe></section>')
    const result=f.observer.observe(); if(result.kind!=='observed')throw Error('fixture')
    expect(result.observation.snapshot.complete).toBe(false)
    const g=fixture(); g.unknownCoverage(); const second=g.observer.observe(); if(second.kind!=='observed')throw Error('fixture')
    expect(second.observation.snapshot.complete).toBe(false)
    f.observer.dispose();g.observer.dispose();f.dom.window.close();g.dom.window.close()
  })
  test('same-named buttons keep distinct parent and instance identities',()=>{
    const f=fixture('<section aria-label="导出"><button>2 倍</button></section><section aria-label="画布"><button>2 倍</button></section>')
    const result=f.observer.observe(); if(result.kind!=='observed')throw Error('fixture')
    const output=find(result.observation.snapshot.tree,'group','导出'), canvas=find(result.observation.snapshot.tree,'group','画布')
    const a=find(output,'button','2 倍'), b=find(canvas,'button','2 倍')
    expect(a?.ref_id).toBeDefined();expect(b?.ref_id).toBeDefined();expect(a?.ref_id).not.toBe(b?.ref_id)
    f.observer.dispose();f.dom.window.close()
  })
  test('partial scope cannot resolve even an observed button',async()=>{
    const f=fixture('<section><button>打开</button><iframe src="https://other.invalid/"></iframe></section>')
    const result=f.observer.observe(); if(result.kind!=='observed')throw Error('fixture')
    const ref=String(find(result.observation.snapshot.tree,'button','打开')?.ref_id)
    expect(result.observation.snapshot.complete).toBe(false)
    expect((await f.observer.resolveAction(ref,result.observation.observationId)).kind).toBe('stopped')
    f.observer.dispose();f.dom.window.close()
  })
  test('wrong origin or a change during assessment stops without action',async()=>{
    const f=fixture()
    const race=createWebObserver({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=>{f.document.body.setAttribute('data-redraw','yes');return 'actionable'}})
    const result=race.observe();if(result.kind!=='observed')throw Error('fixture')
    const ref=String(find(result.observation.snapshot.tree,'button','打开')?.ref_id)
    expect((await race.resolveAction(ref,result.observation.observationId)).kind).toBe('stopped')
    const other=createWebObserver({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://else.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable'})
    expect(other.observe().kind).toBe('stopped')
    other.dispose();race.dispose();f.observer.dispose();f.dom.window.close()
  })
  test('live hit test rejects an overlay and disabled control',async()=>{
    const f=fixture('<section><button>打开</button><div>遮挡</div></section>')
    const button=f.document.querySelector('button')!, overlay=f.document.querySelector('div')!
    button.getBoundingClientRect=()=>({left:10,top:10,width:20,height:20,right:30,bottom:30,x:10,y:10,toJSON(){return {}}})
    f.document.elementFromPoint=()=>overlay
    expect(await assessDomTarget(button)).toBe('unknown')
    f.document.elementFromPoint=()=>button
    expect(await assessDomTarget(button)).toBe('actionable')
    button.disabled=true
    expect(await assessDomTarget(button)).toBe('disabled')
    f.observer.dispose();f.dom.window.close()
  })
  test('an unresponsive assessment cannot hang indefinitely',async()=>{
    const f=fixture()
    const bounded=createWebObserver({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:()=>new Promise(()=>{}),maxMs:20})
    const result=bounded.observe();if(result.kind!=='observed')throw Error('fixture')
    const ref=String(find(result.observation.snapshot.tree,'button','打开')?.ref_id)
    expect((await bounded.resolveAction(ref,result.observation.observationId)).kind).toBe('stopped')
    bounded.dispose();f.observer.dispose();f.dom.window.close()
  })
  test('concurrent observe and new observer cannot accept an old reference',async()=>{
    const f=fixture();let unblock:((value:'actionable')=>void)|undefined
    const pending=createWebObserver({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:()=>new Promise(resolve=>{unblock=resolve})})
    const first=pending.observe();if(first.kind!=='observed')throw Error('fixture')
    const ref=String(find(first.observation.snapshot.tree,'button','打开')?.ref_id)
    const resolving=pending.resolveAction(ref,first.observation.observationId)
    const newer=pending.observe();expect(newer.kind).toBe('observed');unblock!('actionable')
    expect((await resolving).kind).toBe('stopped')
    const other=f.observer.observe();if(other.kind!=='observed')throw Error('fixture')
    expect((await f.observer.resolveAction(ref,first.observation.observationId)).kind).toBe('stopped')
    pending.dispose();f.observer.dispose();f.dom.window.close()
  })
  test('nested labels, disabled ancestors and sensitive inputs are handled conservatively',async()=>{
    const f=fixture('<section aria-label="面板"><button><span>打开</span></button><div aria-disabled="true"><button>不可用</button></div><input readonly autocomplete="email" value="sensitive"><input type="hidden" value="hidden"></section>')
    const result=f.observer.observe();if(result.kind!=='observed')throw Error('fixture')
    expect(find(result.observation.snapshot.tree,'button','打开')?.ref_id).toBeDefined()
    const disabled=find(result.observation.snapshot.tree,'button','不可用')!
    expect((await f.observer.resolveAction(String(disabled.ref_id),result.observation.observationId)).kind).toBe('stopped')
    expect(JSON.stringify(result)).not.toContain('sensitive');expect(JSON.stringify(result)).not.toContain('hidden')
    f.observer.dispose();f.dom.window.close()
  })
  test('frame target without trusted outer hit test is unknown',async()=>{
    const f=fixture('<iframe></iframe>'), frame=f.document.querySelector('iframe')!
    const inside=frame.contentDocument!;inside.body.innerHTML='<button>目标</button>'
    expect(await assessDomTarget(inside.querySelector('button')!)).toBe('unknown')
    f.observer.dispose();f.dom.window.close()
  })
  test('web host refuses a same-named button outside caller parent',async()=>{
    const f=fixture('<section aria-label="导出"><button>2 倍</button></section><section aria-label="画布"><button>2 倍</button></section>')
    const allowed=f.document.querySelector('section')!
    const host=createWebPlanHost({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,
      isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',now:()=>0,sleep:async()=>{},focus:async()=> 'confirmed',authorize:async()=>true,
      allowedTarget:()=>true,allowedElement:e=>e.parentElement===allowed,readObjectScope:async()=>undefined,verify:async()=>true,dispatch:()=>{throw Error('must not dispatch')}})
    const observed=await host.observe(f.controller.signal);if(observed.kind!=='observed')throw Error('fixture')
    const decoy=find(find(observed.observation.snapshot && (observed.observation.snapshot as {tree:unknown}).tree,'group','画布'),'button','2 倍')!
    const target={id:'x',role:'button',name:'2 倍',ref:String(decoy.ref_id),observationId:observed.observation.observationId}
    expect(host.permitTarget(target)).toBe(true)
    expect(await host.assessTarget(target,f.controller.signal)).toBe('unknown')
    const call=await host.guardedCall({name:'computer_batch',args:{observation_id:target.observationId,steps:[{action:'click',target:{kind:'ref',observation_id:target.observationId,ref:target.ref}}]},nodeIds:['x'],signal:f.controller.signal,deadline:100})
    expect(call.kind).toBe('stopped');host.dispose();f.observer.dispose();f.dom.window.close()
  })
  test('established business scope cannot disappear or change',async()=>{
    for(const next of [undefined,'board-B']){
      const f=fixture();let scope:string|undefined='board-A'
      const host=createWebPlanHost({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,
        isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',now:()=>0,sleep:async()=>{},focus:async()=> 'confirmed',authorize:async()=>true,
        allowedTarget:()=>true,allowedElement:()=>true,readObjectScope:async()=>scope,verify:async()=>true,dispatch:()=> 'delivered'})
      expect((await host.observe(f.controller.signal)).kind).toBe('observed');scope=next
      expect((await host.observe(f.controller.signal)).kind).toBe('stopped')
      host.dispose();f.observer.dispose();f.dom.window.close()
    }
  })
  test('focus change during async assessment prevents dispatch',async()=>{
    const f=fixture();let focused=true,sends=0
    const host=createWebPlanHost({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,
      isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=>{focused=false;return 'actionable'},now:()=>0,sleep:async()=>{},focus:async()=>focused?'confirmed':'changed',authorize:async()=>true,
      allowedTarget:()=>true,allowedElement:()=>true,readObjectScope:async()=>undefined,verify:async()=>true,dispatch:()=>{sends++;return 'delivered'}})
    const observed=await host.observe(f.controller.signal);if(observed.kind!=='observed')throw Error('fixture')
    const item=find((observed.observation.snapshot as {tree:unknown}).tree,'button','打开')!
    const target={id:'x',role:'button',name:'打开',ref:String(item.ref_id),observationId:observed.observation.observationId}
    expect(host.permitTarget(target)).toBe(true);expect(await host.assessTarget(target,f.controller.signal)).toBe('unknown');expect(sends).toBe(0)
    host.dispose();f.observer.dispose();f.dom.window.close()
  })
  test('bounds and sensitive field do not expose a password',()=>{
    const f=fixture('<section><input type="password" value="not-for-export"><button>打开</button></section>',{maxNodes:3})
    const result=f.observer.observe()
    if(result.kind==='observed')expect(result.observation.snapshot.complete).toBe(false)
    else expect(result.kind).toBe('stopped')
    expect(JSON.stringify(result)).not.toContain('not-for-export')
    f.observer.dispose();f.dom.window.close()
  })
  test('real runPlan uses caller-owned DOM and an independent receiver',async()=>{
    const f=fixture('<section aria-label="设置"><button>打开</button><input readonly aria-label="结果" value="未完成"></section>')
    const receiver:string[]=[]; let serial=0
    const section=f.document.querySelector('section')!, first=section.querySelector('button')!, resultField=section.querySelector('input')!
    first.addEventListener('click',()=>{receiver.push('打开');first.remove(); const next=f.document.createElement('button');next.textContent='继续';next.addEventListener('click',()=>{receiver.push('继续');next.remove();resultField.value='已完成'});section.append(next)})
    const status={within:{role:'group',name:'设置'},role:'textfield',name:'结果'}, target=(name:string)=>({within:{role:'group',name:'设置'},role:'button',name})
    const recipe={formatVersion:1,id:'test.web',revision:1,title:'Web test',appliesTo:{app:'fixture',page:'test-frame'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:20,maxActions:2,totalMs:10000},subplans:{},root:{inputs:{},outputs:{result:'string'},targets:{open:target('打开'),next:target('继续'),status},entry:'open',nodes:{
      open:{kind:'click',target:'open',effect:{target:'open',field:'exists',equals:{literal:false}},next:'next'},
      next:{kind:'click',target:'next',effect:{target:'status',field:'value',equals:{literal:'已完成'}},next:'read'},
      read:{kind:'read',target:'status',field:'value',output:'result',next:'finish'},
      finish:{kind:'finish',outcome:'success',verify:[{target:'status',field:'value',equals:{literal:'已完成'}}]},
    }}}
    const host=createWebPlanHost({document:f.document,root:f.document.body,windowId:'w-1',frameId:'test-frame',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,
      isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',now:()=>serial,sleep:async ms=>{serial+=ms},
      focus:async()=> 'confirmed',authorize:async()=>true,allowedTarget:t=>['打开','继续'].includes(t.name??''),
      allowedElement:(element,target)=>element.parentElement===section && element.textContent===target.name,
      readObjectScope:async()=>undefined,dispatch:element=>{(element as HTMLButtonElement).click();return 'delivered'},
      verify:async(_observation,outputs)=>outputs.result==='已完成' && resultField.value==='已完成' && receiver.join(',')==='打开,继续',
    })
    const result=await runPlan(recipe as never,{},host)
    expect(result.outcome).toBe('success');expect(receiver).toEqual(['打开','继续'])
    host.dispose();f.observer.dispose();f.dom.window.close()
  })
})
test('web dispatch invalidates binding before callback, including reentry and thrown delivery',async()=>{
 for(const shouldThrow of [false,true]){
  const f=fixture();let deliveries=0,reentered:Promise<unknown>|undefined,call:any
  const section=f.document.querySelector('section')!
  const host=createWebPlanHost({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',now:()=>0,sleep:async()=>{},focus:async()=> 'confirmed',authorize:async()=>true,allowedTarget:()=>true,allowedElement:e=>e.parentElement===section,readObjectScope:async()=>undefined,verify:async()=>true,dispatch:()=>{deliveries++;reentered=host.guardedCall(call);if(shouldThrow)throw Error('unknown');return 'delivered'}})
  const observed=await host.observe(f.controller.signal);if(observed.kind!=='observed')throw Error('fixture')
  const ref=String(find(observed.observation.snapshot.tree,'button','打开')?.ref_id),id=observed.observation.observationId
  expect(host.permitTarget({id:'button',role:'button',name:'打开',ref,observationId:id})).toBe(true)
  call={name:'computer_batch',args:{observation_id:id,steps:[{action:'click',target:{kind:'ref',observation_id:id,ref}}]},nodeIds:['one'],signal:f.controller.signal,deadline:1000}
  const first=await host.guardedCall(call),again=await reentered,after=await host.guardedCall(call)
  expect(deliveries).toBe(1);expect(again).toMatchObject({kind:'stopped',delivery:'not_sent'});expect(after).toMatchObject({kind:'stopped',delivery:'not_sent'})
  if(shouldThrow)expect(first).toMatchObject({kind:'allowed',result:{receipts:[{delivery:'unknown',effect:'not_verified'}]}})
  else expect(first).toMatchObject({kind:'allowed',result:{receipts:[{delivery:'delivered',effect:'not_verified'}]}})
  host.dispose();f.dom.window.close()
 }
})
test('protected descendants never leak text or become actionable',async()=>{
 for(const html of [
  '<section><div data-sensitive="true"><span>密例甲</span><button aria-label="密例乙">触发</button></div><button>安全</button></section>',
  '<section><div data-protected="true"><span>密例甲</span><button>密例乙</button></div><button>安全</button></section>',
  '<section><div contenteditable="true">密例甲<button>密例乙</button></div><button>安全</button></section>',
  '<section><textarea>密例甲</textarea><div role="textbox">密例乙</div><button>安全</button></section>',
 ]){
  const f=fixture(html),observed=f.observer.observe();if(observed.kind!=='observed')throw Error('fixture')
  const serialized=JSON.stringify(observed);expect(serialized).not.toContain('密例甲');expect(serialized).not.toContain('密例乙');expect(observed.observation.snapshot.complete).toBe(false)
  const sensitive=find(observed.observation.snapshot.tree,'button','密例乙');expect(sensitive?.ref_id).toBeUndefined()
  f.observer.dispose();f.dom.window.close()
 }
})
test('protected ancestor above supplied root is rejected and newly protected ancestor invalidates old refs',async()=>{
 const f=fixture('<div id="outer"><section id="scope"><button>安全</button></section></div>'),root=f.document.querySelector('#scope')!,outer=f.document.querySelector('#outer')!
 const observer=createWebObserver({document:f.document,root,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable'})
 const first=observer.observe();if(first.kind!=='observed')throw Error('fixture');const ref=String(find(first.observation.snapshot.tree,'button','安全')?.ref_id)
 outer.setAttribute('data-sensitive','true');expect((await observer.resolveAction(ref,first.observation.observationId)).kind).toBe('stopped');expect(observer.observe().kind).toBe('stopped')
 observer.dispose();f.observer.dispose();f.dom.window.close()
})
test('unresolved aria references stop rather than borrow text from outside scope',async()=>{
 const f=fixture('<div id="secret" data-sensitive="true">密例引用</div><section id="scope"><button aria-labelledby="secret">普通按钮</button></section>'),root=f.document.querySelector('#scope')!
 const observer=createWebObserver({document:f.document,root,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable'})
 const result=observer.observe();if(result.kind!=='observed')throw Error('fixture');expect(JSON.stringify(result)).not.toContain('密例引用');expect(result.observation.snapshot.complete).toBe(false)
 const button=find(result.observation.snapshot.tree,'button','普通按钮');if(button?.ref_id)expect((await observer.resolveAction(String(button.ref_id),result.observation.observationId)).kind).toBe('stopped')
 observer.dispose();f.observer.dispose();f.dom.window.close()
})
test('protected attributes prevent even reading protected text, labels and values',()=>{
 const f=fixture('<section aria-label="密例父"><div data-private="true"><span>密例子</span><input type="password" value="密例值"></div><button>安全</button></section>')
 const text=f.document.querySelector('[data-private] span')!.firstChild!,input=f.document.querySelector('input')!,parent=f.document.querySelector('section')!;let reads=0
 Object.defineProperty(text,'nodeValue',{get(){reads++;throw Error('protected text read')}})
 Object.defineProperty(input,'value',{get(){reads++;throw Error('protected value read')}})
 const get=parent.getAttribute.bind(parent);parent.getAttribute=(name:string)=>{if(name==='aria-label'){reads++;throw Error('tainted parent label read')}return get(name)}
 const result=f.observer.observe();expect(reads).toBe(0);expect(result.kind).toBe('observed');expect(JSON.stringify(result)).not.toContain('密例')
 f.observer.dispose();f.dom.window.close()
})
test('protected mutations and unresolved label relations prevent host dispatch',async()=>{
 for(const html of ['<section><button>安全</button><div data-sensitive>密例</div></section>','<section><label for="outside">密例标签</label><button>安全</button></section>','<section><button aria-describedby="outside">安全</button></section>']){
  const f=fixture(html);let sends=0
  const host=createWebPlanHost({document:f.document,root:f.document.body,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',now:()=>0,sleep:async()=>{},focus:async()=> 'confirmed',authorize:async()=>true,allowedTarget:()=>true,allowedElement:()=>true,readObjectScope:async()=>undefined,verify:async()=>true,dispatch:()=>{sends++;return 'delivered'}})
  expect((await host.observe(f.controller.signal)).kind).toBe('stopped');expect(sends).toBe(0);host.dispose();f.observer.dispose();f.dom.window.close()
 }
 const f=fixture('<section><button>安全</button></section>'),result=f.observer.observe();if(result.kind!=='observed')throw Error('fixture')
 const ref=String(find(result.observation.snapshot.tree,'button','安全')?.ref_id);f.document.querySelector('button')!.setAttribute('data-protected','true')
 expect((await f.observer.resolveAction(ref,result.observation.observationId)).kind).toBe('stopped');f.observer.dispose();f.dom.window.close()
})
test('protected aliases and multi-level outer ancestry remain private',()=>{
 for(const attr of ['sensitive','is_sensitive','is_protected','data-is-sensitive','data-is-protected','aria-sensitive','aria-protected']){
  const f=fixture(`<section><div ${attr}="true"><span>密例深层</span></div><button>安全</button></section>`),r=f.observer.observe()
  expect(JSON.stringify(r)).not.toContain('密例深层');if(r.kind==='observed')expect(r.observation.snapshot.complete).toBe(false);else expect(r.kind).toBe('stopped')
  f.observer.dispose();f.dom.window.close()
 }
 const f=fixture('<div data-private="true"><div><section id="scope"><button>安全</button></section></div></div>'),root=f.document.querySelector('#scope')!
 const observer=createWebObserver({document:f.document,root,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable'})
 expect(observer.observe().kind).toBe('stopped');observer.dispose();f.observer.dispose();f.dom.window.close()
})
test('independent authorized toolbar stays usable when unrelated outside page has protected inputs and unresolved labels',async()=>{
 const f=fixture('<main><input value="外部密例"><label for="missing">外部标注</label><div aria-labelledby="missing">外部失效引用</div><section id="toolbar" aria-label="工具栏"><button>打开</button><input readonly aria-label="结果" value="未完成"></section></main>'),root=f.document.querySelector('#toolbar')!,button=root.querySelector('button')!,field=root.querySelector('input')!;let received=0
 button.addEventListener('click',()=>{received++;field.value='已完成'})
 const host=createWebPlanHost({document:f.document,root,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',now:()=>0,sleep:async()=>{},focus:async()=> 'confirmed',authorize:async()=>true,allowedTarget:t=>t.name==='打开',allowedElement:e=>e===button,readObjectScope:async()=> 'own',verify:async(_o,outputs)=>outputs.result==='已完成'&&field.value==='已完成',dispatch:e=>{(e as HTMLButtonElement).click();return 'delivered'}})
 const recipe={formatVersion:1,id:'test.isolated',revision:1,title:'isolated root',appliesTo:{app:'fixture',page:'toolbar'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:10,maxActions:1,totalMs:5000},subplans:{},root:{inputs:{},outputs:{result:'string'},targets:{open:{within:{role:'group',name:'工具栏'},role:'button',name:'打开'},result:{within:{role:'group',name:'工具栏'},role:'textfield',name:'结果'}},entry:'open',nodes:{open:{kind:'click',target:'open',effect:{target:'result',field:'value',equals:{literal:'已完成'}},next:'read'},read:{kind:'read',target:'result',field:'value',output:'result',next:'done'},done:{kind:'finish',outcome:'success',verify:[{target:'result',field:'value',equals:{literal:'已完成'}}]}}}}
 const run=await runPlan(recipe as never,{},host);expect(run.outcome).toBe('success');expect(received).toBe(1);expect(JSON.stringify(run)).not.toContain('外部密例');host.dispose();f.observer.dispose();f.dom.window.close()
})
test('wide protected prescan is bounded before queueing every child',()=>{
 const f=fixture('<section id="wide"></section>'),root=f.document.querySelector('#wide')!;let traversed=0
 for(let i=0;i<100;i++){const child=f.document.createElement('span');Object.defineProperty(child,'previousElementSibling',{get(){traversed++;return this.previousSibling}});root.append(child)}
 const observer=createWebObserver({document:f.document,root,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable',maxNodes:5})
 expect(observer.observe().kind).toBe('stopped');expect(traversed).toBeLessThanOrEqual(5);observer.dispose();f.observer.dispose();f.dom.window.close()
})
test('shadow-root scope and overly deep ancestor chain stop',()=>{
 const f=fixture('<div id="host"></div>'),host=f.document.querySelector('#host')!,shadow=host.attachShadow({mode:'open'}),root=f.document.createElement('section');root.innerHTML='<button>安全</button>';shadow.append(root)
 const make=(scope:Element)=>createWebObserver({document:f.document,root:scope,windowId:'w-1',frameId:'f',authorizedOrigin:'https://fixture.invalid',signal:f.controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:async()=> 'actionable'})
 const a=make(root);expect(a.observe().kind).toBe('stopped');a.dispose()
 let parent=f.document.body;for(let i=0;i<140;i++){const child=f.document.createElement('div');parent.append(child);parent=child}const scope=f.document.createElement('section');scope.innerHTML='<button>安全</button>';parent.append(scope)
 const b=make(scope);expect(b.observe().kind).toBe('stopped');b.dispose();f.observer.dispose();f.dom.window.close()
})
