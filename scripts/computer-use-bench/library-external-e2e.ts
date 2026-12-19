import { readFile, writeFile, mkdir, realpath, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

// Self-owned native receiver; no user application, profile, credentials, or OS input.
const root = resolve(import.meta.dir, '../..'), base = 'G:/tmp/cc-haha-cu-bench-20261219', run = process.argv[2]
if (!run || !resolve(run).toLowerCase().startsWith(resolve(base).toLowerCase() + '\\')) throw Error('fresh task directory required')
await mkdir(run)
const realBase = await realpath(base), realRun = await realpath(run)
if ((await lstat(run)).isSymbolicLink() || !realRun.toLowerCase().startsWith(realBase.toLowerCase() + '\\')) throw Error('unsafe run directory')
const sourcePath = join(root, 'src/utils/computerUse/planWrapperWorkflow.test.ts')
const source = await readFile(sourcePath, 'utf8'), marker = 'const script = String.raw`', boundary = '\nfor(const [behavior,name]'
const markerAt = source.indexOf(marker), start = markerAt + marker.length, end = source.indexOf(boundary, start)
if (markerAt < 0 || source.indexOf(marker, markerAt + marker.length) !== -1 || end < start || source.indexOf(boundary, end + boundary.length) !== -1) throw Error('fixture boundary incompatible')
const extracted = source.slice(start, end)
for (const required of ["let fixture=makeFixture", "data.window.id='w-1';if(stripEnabled", "const safeRequest=()=>JSON.parse(JSON.stringify(request))"]) {
  if (!extracted.includes(required) || extracted.indexOf(required) !== extracted.lastIndexOf(required)) throw Error('fixture prefix incompatible')
}
const prefix = extracted
  .replace('let fixture=makeFixture', 'let unknownCoverage=false;let fixture=makeFixture')
  .replace("data.window.id='w-1';if(stripEnabled", "data.window.id='w-1';if(unknownCoverage)data.complete=false;if(stripEnabled")
const body = String.raw`
const {createPlanLibrary}=await import(root+'/src/utils/computerUse/recipes/library/index.ts')
const {getCcHahaDir}=await import(root+'/src/utils/envUtils.ts')
const library=createPlanLibrary({root:join(getCcHahaDir(),'computer-use','plan-library')}),phase=process.env.CU_PHASE
const external=join(process.env.CU_RUN,'external'),summary={phase}
if(phase==='first'){
 await mkdir(external);const bytes=await readFile(root+'/src/utils/computerUse/recipes/examples/bench-preview-a.v1.json'),digest=createHash('sha256').update(bytes).digest('hex')
 await writeFile(join(external,'plan.json'),bytes)
 await writeFile(join(external,'manifest.json'),JSON.stringify({formatVersion:1,source:'external',entries:[{kind:'plan',id:recipe.id,revision:recipe.revision,digest,app:'CU Bench',intent:'preview',title:'fixture',path:'plan.json'}]}))
 assert.equal((await library.listSummaries()).entries.length,0)
 await library.linkDirectory(external,0)
 const found=await call('computer_find_plans',{app:'CU Bench',intent:'preview'});assert.equal(found.entries.length,1);assert.equal(found.entries[0].source,'external')
 const handle=found.entries[0].handle,outline=await call('computer_find_plans',{plan_handle:handle,node_id:'panelOpen'});assert.equal(outline.ok,true);assert.equal(outline.outline.items[0].id,'panelOpen')
 fixture=makeFixture('standard');const request=safeRequest();delete request.recipe;request.plan_handle=handle
 const result=await call('computer_run_plan',request);assert.equal(result.outcome,'success',JSON.stringify(result));assert.equal(fixture.received.length,10)
 summary.first={node:outline.outline.items[0].id,received:fixture.received,outcome:result.outcome}
 const imported=await library.importCopy({source:'external',id:recipe.id,revision:recipe.revision,digest},1)
 await library.unlinkDirectory('external',2);await import('node:fs/promises').then(fs=>fs.rename(join(external,'plan.json'),join(external,'source-unavailable.json')))
 summary.imported={source:imported.source,digest:imported.digest,externalUnlinked:true,sourceUnavailable:true}
}else{
 const found=await call('computer_find_plans',{app:'CU Bench',intent:'preview'});assert.equal(found.entries.length,1);assert.equal(found.entries[0].source,'local')
 const handle=found.entries[0].handle,outline=await call('computer_find_plans',{plan_handle:handle,node_id:'checkFormat'});assert.equal(outline.ok,true);assert.equal(outline.outline.items[0].id,'checkFormat')
 fixture=makeFixture('skip');const request=safeRequest();delete request.recipe;request.plan_handle=handle
 const result=await call('computer_run_plan',request);assert.equal(result.outcome,'success',JSON.stringify(result));assert.deepEqual(fixture.received,['倍率','2 倍','预览','图像信息'])
 summary.second={node:outline.outline.items[0].id,received:fixture.received,outcome:result.outcome}
 fixture=makeFixture('standard');unknownCoverage=true;const unknown=await call('computer_run_plan',request);unknownCoverage=false
 assert.notEqual(unknown.outcome,'success');assert.equal(fixture.received.length,0)
 summary.unknown={outcome:unknown.outcome,reason:unknown.reason,received:fixture.received}
}
await client.close();await server.close();console.log(JSON.stringify(summary))
`
const inputs = ['scripts/computer-use-bench/library-external-e2e.ts','preload.ts','src/utils/computerUse/planWrapperWorkflow.test.ts','scripts/computer-use-bench/offline-fixture.ts','src/utils/computerUse/recipes/examples/bench-preview-a.v1.json']
for await (const file of new Bun.Glob('src/**/*.{ts,tsx,json}').scan({ cwd: root, onlyFiles: true })) if (!inputs.includes(file)) inputs.push(file)
inputs.sort()
const hashes = async () => Object.fromEntries(await Promise.all(inputs.map(async file => [file, createHash('sha256').update(await readFile(join(root, file))).digest('hex')])))
const before = await hashes(), phases: object[] = []
for (const phase of ['first', 'second']) {
  const env: Record<string,string> = { OWN_SOURCE_ROOT: root, CLAUDE_CONFIG_DIR: join(run,'config'), USERPROFILE: join(run,'profile'), TEMP: run, TMP: run, TMPDIR: run, BUN_INSTALL_CACHE_DIR: join(run,'bun-cache'), CU_PHASE: phase, CU_RUN: run }
  for (const key of ['PATH','Path','SystemRoot','WINDIR']) if (process.env[key]) env[key] = process.env[key]!
  const child = Bun.spawn([process.execPath,'--no-install','--no-env-file','--feature=TRANSCRIPT_CLASSIFIER','--preload',join(root,'preload.ts'),'-e',prefix+body],{cwd:root,env,stdout:'pipe',stderr:'pipe',windowsHide:true})
  const timer = setTimeout(() => child.kill(), 60000)
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]).finally(() => clearTimeout(timer))
  phases.push({ phase, stdout, stderr, code })
  if (code !== 0) break
}
const after = await hashes(), stable = JSON.stringify(before) === JSON.stringify(after)
await writeFile(join(run,'receipt.json'), JSON.stringify({before,after,stable,phases,layer:'production wrapper and coordinator with controlled synthetic native receiver; isolated library, separate processes'},null,2))
if (!stable || phases.length !== 2 || phases.some((p: any) => p.code !== 0)) throw Error('test failed or source changed; inspect receipt')
console.log(JSON.stringify({stable,phases}))
