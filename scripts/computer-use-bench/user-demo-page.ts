import {parsePlanJson} from '../../src/utils/computerUse/recipes/parse.js'
import {validateRecipe} from '../../src/utils/computerUse/recipes/validate.js'
import {runPlan} from '../../src/utils/computerUse/recipes/runtime.js'
import {createWebPlanHost} from '../../src/utils/computerUse/recipes/web/host.js'
import {assessDomTarget} from '../../src/utils/computerUse/recipes/web/observer.js'
declare global {interface Window { demoInput:{onPlan:(callback:(bytes:Uint8Array)=>void)=>void} }}
const root=document.querySelector<HTMLElement>('#fixture')!, report=document.querySelector<HTMLElement>('#report')!, received:string[]=[]
const area=document.createElement('section');area.setAttribute('aria-label','步骤');root.append(area)
const initial=document.createElement('input');initial.readOnly=true;initial.value='ready';initial.setAttribute('aria-label','初始状态');area.append(initial)
const resultField=document.createElement('input');resultField.readOnly=true;resultField.value='未完成';resultField.setAttribute('aria-label','结果');area.append(resultField)
for(let i=0;i<10;i++){const button=document.createElement('button');button.textContent=`步骤 ${i+1}`;button.addEventListener('click',()=>{received.push(`步骤 ${i+1}`);button.remove();if(i===9)resultField.value='已完成'});area.append(button)}
window.demoInput.onPlan(async bytes=>{
 let accepted=false
 try{
  const parsed=validateRecipe(parsePlanJson(new Uint8Array(bytes)))
  if(!parsed.ok)throw Error('INVALID_SCHEMA')
  accepted=true
  const controller=new AbortController(),host=createWebPlanHost({document,root,windowId:'own',frameId:'demo',authorizedOrigin:location.origin,signal:controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:assessDomTarget,now:()=>performance.now(),sleep:(ms,signal)=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);signal.addEventListener('abort',()=>{clearTimeout(timer);resolve()},{once:true})}),focus:async()=> 'confirmed',authorize:async t=>/^步骤 (?:[1-9]|10)$/.test(t.name??''),allowedTarget:t=>/^步骤 (?:[1-9]|10)$/.test(t.name??''),allowedElement:(e,t)=>e.parentElement===area&&e.textContent===t.name,readObjectScope:async()=> 'self-demo',verify:async(_o,outputs)=>outputs.result==='已完成'&&resultField.value==='已完成',dispatch:e=>{(e as HTMLButtonElement).click();return 'delivered'}})
  const run=await runPlan(parsed.recipe,{},host);host.dispose()
  report.textContent=JSON.stringify({kind:'run',outcome:run.outcome,reason:run.outcome==='success'?'verified':'执行暂停或失败',nodeId:run.nodeId,stack:run.stack,received,visible:resultField.value,actions:run.metrics.actions,batches:run.metrics.batches,receipts:run.receipts})
 }catch(e){const text=String(e);const error=accepted?'执行器异常，未确认完成':text.includes('Duplicate JSON key')?'JSON 包含重复键':text.includes('262144')?'计划超过字节上限':text.includes('INVALID_SCHEMA')?'计划结构或语义校验未通过':'计划不是有效 UTF-8 JSON';report.textContent=JSON.stringify({kind:accepted?'execution_error':'invalid_plan',error,received,visible:resultField.value})}
})
