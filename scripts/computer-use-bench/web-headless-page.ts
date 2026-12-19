import { assessDomTarget, createWebObserver } from '../../src/utils/computerUse/recipes/web/observer.js'
import { createWebPlanHost } from '../../src/utils/computerUse/recipes/web/host.js'
import { runPlan } from '../../src/utils/computerUse/recipes/runtime.js'
import { validateRecipe } from '../../src/utils/computerUse/recipes/validate.js'

const report = document.querySelector<HTMLPreElement>('#report')!
const root = document.querySelector<HTMLElement>('#fixture')!
const panel = document.querySelector<HTMLElement>('#panel')!
const open = document.querySelector<HTMLButtonElement>('#open')!
const resultField = document.querySelector<HTMLInputElement>('#status')!
const overlay = document.querySelector<HTMLElement>('#overlay')!
const receiver: string[] = []

async function main() {
  const controller = new AbortController()
  const observed = createWebObserver({ document,root,windowId:'w-test',frameId:'test-frame',authorizedOrigin:location.origin,signal:controller.signal,
    isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:assessDomTarget })
  const first=observed.observe()
  if(first.kind!=='observed') throw Error('initial observation failed')
  const covered=await assessDomTarget(open)
  overlay.remove()
  const openId=(first.observation.snapshot.tree.children?.[0]?.children?.[0]?.children?.find(node=>node.name==='打开'))?.ref_id
  if(!openId) throw Error('target missing in own scope')
  panel.setAttribute('data-redraw','yes')
  const old=await observed.resolveAction(openId,first.observation.observationId)
  observed.dispose()
  open.addEventListener('click',()=>{
    receiver.push('打开'); open.remove()
    const next=document.createElement('button');next.textContent='继续';next.id='next'
    next.addEventListener('click',()=>{receiver.push('继续');next.remove();resultField.value='已完成'})
    panel.append(next)
  })
  let now=0
  const host=createWebPlanHost({document,root,windowId:'w-test',frameId:'test-frame',authorizedOrigin:location.origin,signal:controller.signal,
    isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:assessDomTarget,
    now:()=>now,sleep:async ms=>{now+=ms},focus:async()=> 'confirmed',authorize:async()=>true,
    allowedTarget:t=>['打开','继续'].includes(t.name??''),allowedElement:(element,target)=>element.parentElement===panel && element.textContent===target.name,
    readObjectScope:async()=>undefined,verify:async(_observation,outputs)=>outputs.result==='已完成' && resultField.value==='已完成',
    dispatch:element=>{(element as HTMLButtonElement).click();return 'delivered'},
  })
  const target=(name:string)=>({within:{role:'group',name:'设置'},role:'button',name})
  const recipe={formatVersion:1,id:'headless.web',revision:1,title:'Headless fixture',appliesTo:{app:'fixture',page:'test-frame'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:20,maxActions:2,totalMs:10000},subplans:{},root:{inputs:{},outputs:{result:'string'},targets:{open:target('打开'),next:target('继续'),status:{within:{role:'group',name:'设置'},role:'textfield',name:'结果'}},entry:'open',nodes:{
    open:{kind:'click',target:'open',effect:{target:'open',field:'exists',equals:{literal:false}},next:'next'},
    next:{kind:'click',target:'next',effect:{target:'status',field:'value',equals:{literal:'已完成'}},next:'read'},
    read:{kind:'read',target:'status',field:'value',output:'result',next:'finish'},
    finish:{kind:'finish',outcome:'success',verify:[{target:'status',field:'value',equals:{literal:'已完成'}}]},
  }}}
  const validation=validateRecipe(recipe); const result=await runPlan(recipe as never,{},host);host.dispose()
  return {covered,stale:old.kind,runOutcome:result.outcome,reason:result.reason,trace:result.trace,receipts:result.receipts,fieldValue:resultField.value,receiver,validation,bufferType:typeof (globalThis as {Buffer?:unknown}).Buffer}
}
main().then(value=>{report.textContent=JSON.stringify(value)}).catch(error=>{report.textContent=JSON.stringify({error:String(error)})})
