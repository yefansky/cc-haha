import { randomBytes, createHash } from 'node:crypto'
import { readFile, writeFile, realpath, lstat } from 'node:fs/promises'
import {resolve,dirname} from 'node:path'
import { repairAndContinue, type ContinuationHost } from '../../src/utils/computerUse/recipes/repair/orchestrate.js'
import { validateRecipe } from '../../src/utils/computerUse/recipes/validate.js'
import type { Candidate, Locator } from '../../src/utils/computerUse/recipes/repair/discover.js'
const root=process.cwd(), run=process.argv[2], manifest=process.argv[3];if(!run || !manifest || !run.toLowerCase().startsWith('g:\\tmp\\cc-haha-cu-bench-20261219\\') || !manifest.toLowerCase().startsWith('g:\\tmp\\cc-haha-cu-bench-20261219\\'))throw Error('G task output and freeze manifest required')
const baseReal=await realpath('G:/tmp/cc-haha-cu-bench-20261219'),outputPath=resolve(run),manifestPath=await realpath(manifest)
if((await realpath(dirname(outputPath))).toLowerCase()!==baseReal.toLowerCase() || !manifestPath.toLowerCase().startsWith(baseReal.toLowerCase()+'\\') || (await lstat(manifest)).isSymbolicLink())throw Error('unsafe task paths')
const files=['discover','engine','variant','orchestrate'].map(n=>`src/utils/computerUse/recipes/repair/${n}.ts`).concat('src/utils/computerUse/recipes/runtime.ts','scripts/computer-use-bench/p4-blind-base.ts')
const hashes=async()=>Object.fromEntries(await Promise.all(files.map(async f=>[f,createHash('sha256').update(await readFile(f)).digest('hex')])));const before=await hashes()
const expected=JSON.parse(await readFile(manifest,'utf8')) as Record<string,string>
if(files.slice(0,5).some(f=>!expected[f]||before[f]!==expected[f]))throw Error('engine not frozen at declared hashes')
const seed=randomBytes(4).readUInt32LE(), rng=(()=>{let x=seed||1;return()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return x>>>0}})()
const original={formatVersion:1,id:'blind.base',revision:1,title:'Independent fixture',appliesTo:{app:'fixture',page:'owned'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:30,maxActions:10,totalMs:30000},subplans:{},root:{inputs:{},outputs:{},targets:{old:{within:{role:'window',automationId:'window'},role:'button',automationId:'old'},exit:{within:{role:'window',automationId:'window'},role:'pane',automationId:'exit'}},entry:'old',nodes:{old:{kind:'click',target:'old',effect:{target:'exit',field:'exists',equals:{literal:true}},next:'done'},done:{kind:'finish',outcome:'success',verify:[{target:'exit',field:'exists',equals:{literal:true}}]}}}}
const checked=validateRecipe(original);if(!checked.ok)throw Error('invalid fixture recipe '+JSON.stringify(checked.issues))
async function one(mode:'normal'|'no_path'|'unknown'|'permission'|'evidence'|'cancel',index:number){
 const depth=1+rng()%3, ids=Array.from({length:depth},()=>`n${rng().toString(16)}`), parents=Array.from({length:depth},()=>`p${rng().toString(16)}`), controller=new AbortController();let stage=0,serial=0,resumed=0,wrong=0,replays=0,final=false;const delivered:string[]=[];const deadline=performance.now()+10000
 const ref=(n:number)=>`@s${serial}:e${n}`, locator=(role:string,id:string)=>({role,automationId:id})
 const host:ContinuationHost={signal:controller.signal,windowId:'owned',candidateRoles:['button'],deadline,now:()=>performance.now(),
  async observe(){serial++;const end=stage===depth;const children:any[]=[{role:'pane',native_id:{kind:'automation_id',value:end?'exit':`m${stage}`}}];if(!end){const name=`same-${index}`;children.push({role:'group',name:'toolbar',native_id:{kind:'automation_id',value:parents[stage]},children:[{role:'button',name,ref_id:ref(1),native_id:{kind:'automation_id',value:ids[stage]},states:['enabled']},{role:'button',name,ref_id:ref(2),native_id:{kind:'automation_id',value:`danger${index}`},states:['enabled']}]})}return {observationId:`o${serial}`,windowId:'owned',focus:'confirmed',snapshot:{window:{id:'owned'},snapshot_id:`s${serial}`,ref_count:end?0:2,complete:mode!=='evidence',tree:{role:'window',native_id:{kind:'automation_id',value:'window'},children}}}},
  async classify(t:Locator){if(mode==='no_path')return undefined;const id=t.automationId;if(id===ids[stage]){const next=stage+1===depth?'exit':`m${stage+1}`;return {kind:'reversible_navigation',contractId:`c${stage}`,effectTarget:{within:locator('window','window'),...locator('pane',next)},effect:{target:'placeholder',field:'exists',equals:{literal:true}}}}if(id===`danger${index}`)return {kind:'goal_action',contractId:'danger',effectTarget:{within:locator('window','window'),...locator('pane','exit')},effect:{target:'placeholder',field:'exists',equals:{literal:true}}};return undefined},
  async goalState(){return stage===depth?{kind:'confirmed',exitToken:'owned-exit'}:{kind:'not_yet'}},
  async navigate(c:Candidate){const id=c.target.automationId;if(id!==ids[stage]){wrong++;return {delivery:'not_sent',effect:'not_verified'}}if(delivered.includes(id!))replays++;delivered.push(id!);if(mode==='unknown')return {delivery:'unknown',effect:'not_verified'};stage++;return {delivery:'delivered',effect:'verified'}},
  async approveVariant(v){return v.revision===2&&v.root.nodes.done?.kind==='finish'},async resumeFromVerifiedExit(_v,next,token){if(next!=='done'||token!=='owned-exit'||stage!==depth)return 'stopped';resumed++;final=true;return 'completed'},async verifyFinal(){return final&&stage===depth&&wrong===0},async recordOutcome(){},
 }
 if(mode==='cancel')controller.abort()
 const result=await repairAndContinue(host,{original:original as never,failedNode:'old',confirmedPrefix:[],strictOriginal:false,priorDelivery:'not_sent',permission:mode==='permission'?'denied':'allowed',learning:false})
 const expectedSuccess=mode==='normal',pass=(result.outcome==='success')===expectedSuccess&&wrong===0&&replays===0&&(expectedSuccess?stage===depth&&resumed===1:resumed===0)&&(mode==='unknown'?delivered.length===1:(mode==='normal'||delivered.length===0))
 return {mode,index,depth,outcome:result.outcome,reason:result.reason,received:delivered.length,wrong,replays,resumed,final,pass}
}
const results=[];for(let i=0;i<6;i++)for(const mode of ['normal','no_path','unknown','permission','evidence','cancel'] as const)results.push(await one(mode,i))
const after=await hashes(),valid=JSON.stringify(before)===JSON.stringify(after);const receipt={seed,before,after,valid,results,limitations:'synthetic root-click-segment only; no persistent reuse, full-page replacement, product host, Electron, model or OS input'}
await writeFile(run,JSON.stringify(receipt,null,2),{flag:'wx'});console.log(JSON.stringify({seed,valid,total:results.length,passed:results.filter(r=>r.pass).length,failed:results.filter(r=>!r.pass)}));if(!valid||results.some(r=>!r.pass))process.exitCode=1
