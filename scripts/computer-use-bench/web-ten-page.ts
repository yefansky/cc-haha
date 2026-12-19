import {createWebPlanHost} from '../../src/utils/computerUse/recipes/web/host.js'
import {assessDomTarget} from '../../src/utils/computerUse/recipes/web/observer.js'
import {runPlan} from '../../src/utils/computerUse/recipes/runtime.js'
const root=document.querySelector<HTMLElement>('#fixture')!,report=document.querySelector<HTMLElement>('#report')!
async function run(mode:'stable'|'dynamic'|'skip'|'cancel'|'unknown'|'postcheck'){
 root.replaceChildren();const section=document.createElement('section');section.setAttribute('aria-label','步骤');root.append(section)
 const field=document.createElement('input');field.readOnly=true;field.setAttribute('aria-label','结果');field.value=mode==='skip'?'skip':'start';section.append(field)
 const received:string[]=[];const controller=new AbortController();let now=0,focus=true
 const add=(i:number)=>{const b=document.createElement('button');b.textContent=`步骤 ${i+1}`;b.addEventListener('click',()=>{received.push(`步骤 ${i+1}`);b.remove();if(mode!=='stable'&&i<9)add(i+1);if(i===9)field.value='已完成'});section.append(b)}
 if(mode==='stable')for(let i=0;i<10;i++)add(i);else add(mode==='skip'?3:0)
 const scope={within:{role:'group',name:'步骤'},role:'textfield',name:'结果'},targets:Record<string,unknown>={result:scope},nodes:Record<string,unknown>={}
 for(let i=0;i<10;i++){targets[`step${i}`]={within:{role:'group',name:'步骤'},role:'button',name:`步骤 ${i+1}`};nodes[`n${i}`]={kind:'click',target:`step${i}`,effect:{target:`step${i}`,field:'exists',equals:{literal:false}},next:i===9?'read':`n${i+1}`}}
 nodes.start={kind:'branch',condition:{target:'result',field:'value',equals:{literal:'skip'}},whenTrue:'n3',whenFalse:'n0',whenUnknown:'pause'}
 nodes.read={kind:'read',target:'result',field:'value',output:'result',next:'finish'}
 nodes.finish={kind:'finish',outcome:'success',verify:[{target:'result',field:'value',equals:{literal:'已完成'}}]}
 nodes.pause={kind:'finish',outcome:'pause',verify:[],reason:'unknown'}
 const recipe={formatVersion:1,id:'web.ten',revision:1,title:'Ten step self-owned page',appliesTo:{app:'fixture',page:mode},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:30,maxActions:10,totalMs:30000},subplans:{},root:{inputs:{},outputs:{result:'string'},targets,entry:'start',nodes}}
 const host=createWebPlanHost({document,root,windowId:'self',frameId:'self',authorizedOrigin:location.origin,signal:controller.signal,isAuthorized:()=>true,isCurrent:()=>true,isCoverageComplete:()=>true,assessLive:assessDomTarget,now:()=>now,sleep:async ms=>{now+=ms},focus:async()=> focus?'confirmed':'changed',authorize:async()=>true,allowedTarget:t=>/^步骤 \d+$/.test(t.name??''),allowedElement:(e,t)=>e.parentElement===section&&e.textContent===t.name,readObjectScope:async()=> 'fixture-own',verify:async(_o,outputs)=>outputs.result==='已完成'&&field.value==='已完成',dispatch:e=>{(e as HTMLButtonElement).click();if(received.length===3&&mode==='cancel')controller.abort();if(received.length===3&&mode==='unknown')return 'unknown';if(received.length===3&&mode==='postcheck')focus=false;return 'delivered'}})
 const result=await runPlan(recipe as never,{},host);host.dispose()
 return {mode,outcome:result.outcome,reason:result.reason,received,visible:field.value,actions:result.metrics.actions,batches:result.metrics.batches,receipts:result.receipts}
}
Promise.all([]).then(async()=>{const results=[];for(const mode of ['stable','dynamic','skip','cancel','unknown','postcheck'] as const)results.push(await run(mode));report.textContent=JSON.stringify({results})}).catch(e=>{report.textContent=JSON.stringify({error:String(e)})})
