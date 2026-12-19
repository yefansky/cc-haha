import { readFile, writeFile, mkdir, rm, realpath, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
const root=resolve(import.meta.dir,'../..'), run=process.argv[2]
if(!run || !resolve(run).toLowerCase().startsWith('g:\\tmp\\cc-haha-cu-bench-20261219\\')) throw Error('fresh G task directory required')
await mkdir(run) // exclusive; preserve prior evidence
const baseReal=await realpath('G:\\tmp\\cc-haha-cu-bench-20261219'), runReal=await realpath(run),runStat=await lstat(run)
if(runStat.isSymbolicLink()||!runReal.toLowerCase().startsWith(baseReal.toLowerCase()+'\\'))throw Error('unsafe run path')
const sourcePath=join(root,'src/utils/computerUse/planWrapperWorkflow.test.ts')
const source=await readFile(sourcePath,'utf8'), start=source.indexOf('const script = String.raw`')+'const script = String.raw`'.length, end=source.indexOf('\nfor(const [behavior,name]',start)
if(start<25||end<start)throw Error('fixture version incompatible')
const prefix=source.slice(start,end).replace('let fixture=makeFixture',"let snapshots=[];let fixture=makeFixture").replace("   if(command==='batch') {","   if(command==='snapshot') snapshots.push(JSON.parse(JSON.stringify(data)))\n   if(command==='batch') {")
const body=String.raw`
const sampleCount=Number(process.env.BENCH_COUNT||1), warmups=Number(process.env.BENCH_WARMUPS||0)
if(!Number.isInteger(sampleCount)||sampleCount<1||sampleCount>100||!Number.isInteger(warmups)||warmups<0||warmups>5)throw Error('sample limit')
const results=[]
const rec=(scenario,group,index,ms,success,top,counts,error)=>results.push({scenario,group,index,ms,success,top,calls:counts,error:error||null})
let random=0x5198a2c7;const nextRandom=()=>{random^=random<<13;random^=random>>>17;random^=random<<5;return random>>>0}
const groups=['文件菜单','文件菜单','文件菜单','图片设置','图片设置','图片设置','导出倍率','导出倍率','预览信息','预览信息']
const names=['文件','导出子菜单','图片','PNG','范围','当前画板 A','倍率','2 倍','预览','图像信息']
const allNodes=node=>[node,...(node.children||[]).flatMap(allNodes)]
const groupSetup=()=>{groupMode=true;groupSize=10;groupValues=Array(10).fill(false);groupReceived=[]}
const within={role:'group',name:'Independent'},scopes=Array.from({length:10},(_,i)=>({within,target:{role:'button',name:'Button '+i}}))
const locators=Object.fromEntries(scopes.map((s,i)=>['t'+i,{within,role:'button',name:s.target.name}]))
const actions=scopes.map((_,i)=>({target:'t'+i,effect:{target:'t'+i,field:'value',equals:{literal:true}}}))
const groupRecipe={formatVersion:1,id:'fixture.group',revision:1,title:'Independent actions',appliesTo:{app:'Fixture',page:'Group'},requires:['controls.observe','controls.click','controls.read'],limits:{maxExpandedNodes:10,maxActions:16,totalMs:30000},root:{inputs:{},outputs:{},targets:locators,entry:'group',nodes:{group:{kind:'independentGroup',actions,verify:actions.map(a=>a.effect),next:'done'},done:{kind:'finish',outcome:'success',verify:actions.map(a=>a.effect)}}},subplans:{}}
const groupRequest={window_id:'w-1',recipe:groupRecipe,inputs:{},allowed_targets:scopes,allowed_outputs:[],goals:[{...scopes[0],field:'value',equals:true}],batch_groups:[{targets:scopes,effects:scopes.map(s=>({...s,field:'value',equals:true})),stable_layout:true,allow_inflight:true}]}
async function runOne(scenario,group,index){
 groupMode=scenario==='stable';if(groupMode)groupSetup();else fixture=makeFixture('standard')
 let top=0,auditTop=0,mainMs=0,err=null,success=false,planPhysical=null;const before=calls.length,snapBefore=snapshots.length,t0=performance.now()
 const invoke=async(n,a)=>{top++;return call(n,a)};const audit=async(n,a)=>{auditTop++;return call(n,a)}
 try {
  const first=await invoke('computer_observe',{kind:'controls',window_id:'w-1'});assert.equal(first.ok,true)
  if(group==='plan'){
   const report=await invoke('computer_run_plan',scenario==='stable'?JSON.parse(JSON.stringify(groupRequest)):safeRequest());planPhysical=report.physicalMetrics??null;assert.equal(report.outcome,'success',JSON.stringify(report))
  }else if(scenario==='stable'){
   const observation=first.observation.observation_id,parents=allNodes(first.snapshot.tree).filter(x=>x.role==='group'&&x.name==='Independent');assert.equal(parents.length,1);const nodes=allNodes(parents[0]);const steps=scopes.map((s)=>{const matches=nodes.filter(n=>n.role==='button'&&n.name===s.target.name);assert.equal(matches.length,1);return {action:'click',target:{kind:'ref',observation_id:observation,ref:matches[0].ref_id}}})
   assert.equal((await invoke('computer_batch',{observation_id:observation,steps})).ok,true)
  }else{
   let observed=first
   for(const [i,name] of names.entries()){
    const parents=allNodes(observed.snapshot.tree).filter(x=>x.role==='group'&&x.name===groups[i]);assert.equal(parents.length,1,'unique expected parent')
    const found=allNodes(parents[0]).filter(x=>x.role==='button'&&x.name===name);assert.equal(found.length,1,'unique expected target')
    const id=observed.observation.observation_id
    assert.equal((await invoke('computer_batch',{observation_id:id,steps:[{action:'click',target:{kind:'ref',observation_id:id,ref:found[0].ref_id}}]})).ok,true)
    observed=await invoke('computer_observe',{kind:'controls',window_id:'w-1'});assert.equal(observed.ok,true)
   }
  }
  mainMs=performance.now()-t0;const snapEnd=snapshots.length
  const audited=await audit('computer_observe',{kind:'controls',window_id:'w-1'});const nodes=allNodes(audited.snapshot.tree)
  if(groupMode){assert.deepEqual(groupReceived,Array.from({length:10},(_,i)=>i));assert(groupValues.every(Boolean));assert.equal(nodes.filter(n=>n.role==='button'&&n.value===true).length,10)}else {
   assert.deepEqual(fixture.received,names)
   assert(nodes.some(n=>n.native_id?.value==='preview-status'&&n.value==='图像信息：画板 A；PNG；2 倍；2400 × 1600'))
   assert(nodes.some(n=>n.native_id?.value==='current-settings'&&n.value==='当前设置：画板 A；格式 PNG；倍率 2 倍'))
   const history=snapshots.slice(snapBefore,snapEnd).map(s=>allNodes(s.tree)),pre=history.find(ns=>ns.some(n=>n.role==='button'&&n.name==='预览'))
   assert(pre?.some(n=>n.native_id?.value==='current-settings'&&n.value==='当前设置：画板 A；格式 PNG；倍率 2 倍'))
   assert(pre?.some(n=>n.native_id?.value==='preview-status'&&n.value.includes('旧预览')))
   assert(history.some(ns=>ns.some(n=>n.native_id?.value==='preview-status'&&n.value==='图像信息：画板 A；PNG；2 倍；2400 × 1600')))
  }
  success=true
 }catch(e){err=String(e)}
 const elapsed=performance.now()-t0, slice=calls.slice(before);rec(scenario,group,index,elapsed,success,top,{observe:slice.filter(x=>x==='snapshot').length-auditTop,batch:slice.filter(x=>x==='batch').length,windows:slice.filter(x=>x==='list-windows').length,is:slice.filter(x=>x==='is').length,auditTop,auditObserve:auditTop,mainMs,planPhysical},err)
}
for(const scenario of ['stable','dynamic'])for(let i=-warmups;i<sampleCount;i++){
 const order=(nextRandom()&1)?['old','plan']:['plan','old']
 for(const group of order)await runOne(scenario,group,i)
}
groupMode=false;fixture=makeFixture('standard')
const {createPlanLibrary}=await import(root+'/src/utils/computerUse/recipes/library/index.ts')
const {getCcHahaDir}=await import(root+'/src/utils/envUtils.ts')
const libraryRoot=join(getCcHahaDir(),'computer-use','plan-library'),library=createPlanLibrary({root:libraryRoot})
let t=performance.now();await library.importFile(root+'/src/utils/computerUse/recipes/examples/bench-preview-a.v1.json','preview',0);const importMs=performance.now()-t
t=performance.now();const search=await call('computer_find_plans',{app:'CU Bench',intent:'preview'});const searchMs=performance.now()-t;assert.equal(search.entries.length,1)
const replay=safeRequest();delete replay.recipe;replay.plan_handle=search.entries[0].handle
await call('computer_observe',{kind:'controls',window_id:'w-1'});t=performance.now();const replayReport=await call('computer_run_plan',replay);const replayMs=performance.now()-t
assert.equal(replayReport.outcome,'success');assert.deepEqual(fixture.received,names)
const libraryCost={importMs,searchMs,replayMs,physical:replayReport.physicalMetrics}
await client.close();await server.close();console.log(JSON.stringify({results,modelMeasured:false,seed:'0x5198a2c7',libraryCost}))
`
const files=['scripts/computer-use-bench/controlled-comparison.ts','preload.ts','src/Tool.ts','src/utils/permissions/permissions.ts','src/tools/MCPTool/MCPTool.ts','src/utils/computerUse/planWrapperWorkflow.test.ts','scripts/computer-use-bench/offline-fixture.ts','src/utils/computerUse/wrapper.tsx','src/utils/computerUse/unifiedCoordinator.ts','src/utils/computerUse/recipes/runtime.ts','src/utils/computerUse/planHost.ts','src/utils/computerUse/recipes/examples/bench-preview-a.v1.json']
async function hashes(){const inventory=[...files],glob=new Bun.Glob('src/**/*.{ts,tsx,json}');for await(const f of glob.scan({cwd:root,onlyFiles:true}))if(!inventory.includes(f))inventory.push(f);inventory.sort();const out:Record<string,string>={};for(const f of inventory){try{out[f]=createHash('sha256').update(await readFile(join(root,f))).digest('hex')}catch{out[f]='missing'}}return out}
const before=await hashes(),env:Record<string,string>={OWN_SOURCE_ROOT:root,CLAUDE_CONFIG_DIR:join(run,'config'),USERPROFILE:join(run,'profile'),TEMP:run,TMP:run,TMPDIR:run,BUN_INSTALL_CACHE_DIR:join(run,'bun-cache'),BENCH_COUNT:process.env.BENCH_COUNT??'1',BENCH_WARMUPS:process.env.BENCH_WARMUPS??'0'}
for(const key of ['PATH','Path','SystemRoot','WINDIR'])if(process.env[key])env[key]=process.env[key]!
const child=Bun.spawn([process.execPath,'--no-install','--no-env-file','--feature=TRANSCRIPT_CLASSIFIER','--preload',join(root,'preload.ts'),'-e',prefix+body],{cwd:root,env,stdout:'pipe',stderr:'pipe',windowsHide:true})
const timer=setTimeout(()=>child.kill(),180000)
const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]).finally(()=>clearTimeout(timer))
const after=await hashes();await writeFile(join(run,'receipt.json'),JSON.stringify({before,after,code,stdout,stderr},null,2))
const realRun=await realpath(run);for(const name of ['config','profile']){const path=resolve(run,name);try{const info=await lstat(path),real=await realpath(path);if(info.isSymbolicLink()||!real.toLowerCase().startsWith(realRun.toLowerCase()+'\\'))throw Error('unsafe cleanup');await rm(real,{recursive:true,force:true})}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}}
if(code!==0||JSON.stringify(before)!==JSON.stringify(after))throw Error('fixture failed or source changed; see receipt')
const parsed=JSON.parse(stdout)
const sorted=(values:number[])=>values.sort((a,b)=>a-b), percentile=(values:number[],p:number)=>{const a=sorted([...values]);if(p===.5&&a.length%2===0)return (a[a.length/2-1]!+a[a.length/2]!)/2;return a[Math.ceil(a.length*p)-1]}
const summary:Record<string,unknown>={};for(const scenario of ['stable','dynamic']){
 const rows=parsed.results.filter((r:{scenario:string;index:number})=>r.scenario===scenario&&r.index>=0), groups:Record<string,unknown>={}
 for(const group of ['old','plan']){
  const a=rows.filter((r:{group:string})=>r.group===group)
  const metrics=(values:number[])=>({p50:percentile(values,.5),p95:percentile(values,.95)})
  groups[group]={n:a.length,success:a.filter((r:{success:boolean})=>r.success).length,
   // Retain the historical elapsed fields; these include the independent final audit and assertions.
   p50:percentile(a.map((r:{ms:number})=>r.ms),.5),p95:percentile(a.map((r:{ms:number})=>r.ms),.95),
   mainMs:metrics(a.map((r:{calls:{mainMs:number}})=>r.calls.mainMs)),
   auditedTotalMs:metrics(a.map((r:{ms:number})=>r.ms)),
   auditAndAssertionsMs:metrics(a.map((r:{ms:number;calls:{mainMs:number}})=>r.ms-r.calls.mainMs)),
   calls:a[0]?.calls,top:a[0]?.top,auditTop:a[0]?.calls.auditTop,totalTop:(a[0]?.top??0)+(a[0]?.calls.auditTop??0)}
 }
 const deltas=[],allDeltas=[],mainDeltas=[],extraMs=[],savedTopCalls=[];for(let i=0;i<Number(env.BENCH_COUNT);i++){
  const old=rows.find((r:{group:string;index:number})=>r.group==='old'&&r.index===i),plan=rows.find((r:{group:string;index:number})=>r.group==='plan'&&r.index===i)
  if(old&&plan&&old.ms>0){const d=(old.ms-plan.ms)/old.ms;allDeltas.push(d);if(old.success&&plan.success){deltas.push(d);extraMs.push(plan.ms-old.ms);savedTopCalls.push(old.top-plan.top);if(old.calls.mainMs>0)mainDeltas.push((old.calls.mainMs-plan.calls.mainMs)/old.calls.mainMs)}}
 }
 summary[scenario]={groups,pairedAll:allDeltas.length,pairedAllMedian:allDeltas.length?percentile(allDeltas,.5):null,pairedSuccess:deltas.length,pairedSuccessMedian:deltas.length?percentile(deltas,.5):null,pairedSuccessMainMedian:mainDeltas.length?percentile(mainDeltas,.5):null,
  pairedExtraMs:extraMs.length?{p50:percentile(extraMs,.5),p95:percentile(extraMs,.95)}:null,
  pairedSavedTopCalls:savedTopCalls.length?{p50:percentile(savedTopCalls,.5),p95:percentile(savedTopCalls,.95),minimum:Math.min(...savedTopCalls),maximum:Math.max(...savedTopCalls)}:null}
}
await writeFile(join(run,'summary.json'),JSON.stringify({summary,libraryCost:parsed.libraryCost,modelMeasured:false,seed:parsed.seed},null,2));console.log(JSON.stringify({summary,libraryCost:parsed.libraryCost,modelMeasured:false}));if(parsed.results.some((r:{success:boolean})=>!r.success))process.exitCode=1
