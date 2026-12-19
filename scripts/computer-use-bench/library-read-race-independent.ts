import { mock } from 'bun:test'
import { strict as assert } from 'node:assert'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const base = resolve('G:/tmp/cc-haha-cu-bench-20261219'), run = process.argv[2]
if (!run || !resolve(run).toLowerCase().startsWith(base.toLowerCase() + '\\')) throw Error('fresh task directory required')
await mkdir(run)
const files = ['scripts/computer-use-bench/library-read-race-independent.ts']
for await (const f of new Bun.Glob('src/utils/computerUse/recipes/**/*.{ts,json}').scan({onlyFiles:true})) files.push(f)
files.sort()
const hashes = async () => Object.fromEntries(await Promise.all(files.map(async f => [f,createHash('sha256').update(await readFile(f)).digest('hex')])))
const before = await hashes(), seed = randomBytes(4).readUInt32LE()
const ioPath = resolve('src/utils/computerUse/recipes/library/io.ts'), originalIo = await import(ioPath)
const originalExports = { ...originalIo }, originalRead = originalIo.readSourceFile
let intercept = false, reached!: () => void, release!: () => void, waiting: Promise<void>, gate: Promise<void>
const arm = () => { waiting = new Promise<void>(r => { reached = r }); gate = new Promise<void>(r => { release = r }); intercept = true }
mock.module(ioPath, () => ({ ...originalExports, readSourceFile: async (root: string, relative: string) => {
  const bytes = await originalRead(root, relative)
  if (intercept && relative === 'variant.json') { intercept = false; reached(); await gate }
  return bytes
} }))
const {createPlanLibrary} = await import('../../src/utils/computerUse/recipes/library/index.js')
const {buildRepairVariant} = await import('../../src/utils/computerUse/recipes/repair/variant.js')
const original = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
const suffix = seed.toString(16), step = { target: { within: { role:'toolbar', automationId:'toolbar'+suffix }, role:'button', automationId:'navigate'+suffix }, contractId:'nav', effectTarget:{ within:{role:'window',automationId:'window'+suffix},role:'pane',automationId:'panel'+suffix }, effect:{target:'panel',field:'exists',equals:{literal:true}} } as const
const variant = buildRepairVariant(original,'more',[step],'exportNarrow'); assert(variant)
const bytes = Buffer.from(JSON.stringify(variant,null,2)+'\n'), digest = createHash('sha256').update(bytes).digest('hex')
const external = join(run,'external'); await mkdir(external); await writeFile(join(external,'variant.json'),bytes)
await writeFile(join(external,'manifest.json'),JSON.stringify({formatVersion:1,source:'alias',entries:[{kind:'plan',id:variant.id,revision:variant.revision,digest,app:variant.appliesTo.app,intent:'preview',title:variant.title,path:'variant.json'}]}))
const library = createPlanLibrary({root:join(run,'library')}); await library.linkDirectory(external,0)
const selection = {source:'alias',id:variant.id,revision:variant.revision,digest}
assert.equal((await library.resolveSelection(selection)).kind,'plan')
arm()
const pending = library.resolveSelection(selection).then(() => ({ accepted:true, error:'' }), error => ({ accepted:false, error:String(error) }))
await Promise.race([waiting,new Promise((_,reject)=>setTimeout(()=>reject(Error('read barrier timeout')),5000))])
await library.storeVerifiedRepair(variant,original,{id:'repairB',app:'fixture',intent:'preview',layout:'B',version:'v1',baseDigest:'a'.repeat(64),status:'verified',reason:'confirmed',relation:[{parentContractId:'root',contractId:'nav'}]},1)
release(); const result = await pending
assert.equal(result.accepted,false); assert.match(result.error,/generation changed|restricted/i)
// A pre-feature index must accept a real generation write and retain defaulted fields.
const legacyRoot = join(run,'legacy'); await mkdir(legacyRoot)
await writeFile(join(legacyRoot,'index.json'),JSON.stringify({formatVersion:1,generation:0,sources:[],copies:[]}))
const legacy = createPlanLibrary({root:legacyRoot})
await legacy.linkDirectory(external,0)
arm()
const selectionPending = legacy.resolveSelection(selection).then(() => ({ accepted:true, error:'' }), error => ({ accepted:false, error:String(error) }))
await Promise.race([waiting!,new Promise((_,reject)=>setTimeout(()=>reject(Error('selection read barrier timeout')),5000))])
await legacy.select(selection,1); release()
const selectionRace = await selectionPending
assert.equal(selectionRace.accepted,false); assert.match(selectionRace.error,/generation changed|restricted/i)
const migrated = await originalExports.readIndex(legacyRoot)
assert.equal(migrated.generation,2); assert.equal(migrated.sources[0]?.id,'alias')
assert.deepEqual(migrated.practiceFailures,[]); assert.deepEqual(migrated.practiceLessons,[]); assert.equal(migrated.practiceEnabled,false)
const after = await hashes(), stable = JSON.stringify(before) === JSON.stringify(after)
await writeFile(join(run,'receipt.json'),JSON.stringify({seed,result,selectionRace,legacy:{generation:migrated.generation,source:migrated.sources[0]?.id,practiceFailures:migrated.practiceFailures.length,practiceLessons:migrated.practiceLessons.length,practiceEnabled:migrated.practiceEnabled},stable,before,after,layer:'injected barrier around real file read; concurrent real library registration and selection; no dispatch'},null,2))
assert(stable,'source changed during test'); console.log(JSON.stringify({seed,result,stable}))
