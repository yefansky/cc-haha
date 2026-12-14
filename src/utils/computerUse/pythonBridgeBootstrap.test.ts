import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { normalizeWindowsPythonIntegrity } from './pythonBridge.js'

test('Python runtime delivery normalizes only its Windows executable, once', async () => {
  const calls: unknown[] = []
  const executable = 'G:\\private profile\\.runtime\\venv\\Scripts\\python.exe'
  await normalizeWindowsPythonIntegrity(executable, 'win32', async (...args) => { calls.push(args); return '' })
  expect(calls).toEqual([['icacls', [executable, '/setintegritylevel', 'Medium'], 'Python runtime integrity normalization']])
})

test('Python runtime delivery leaves other platforms unchanged', async () => {
  for (const platform of ['darwin', 'linux'] as const) {
    await normalizeWindowsPythonIntegrity('/runtime/bin/python3', platform, async () => { throw new Error('unexpected OS call') })
  }
})

test('Python runtime delivery reports the one failed normalization without retry', async () => {
  let calls = 0
  await expect(normalizeWindowsPythonIntegrity('G:/fixture/python.exe', 'win32', async () => {
    calls++
    throw new Error('icacls fixture denied')
  })).rejects.toThrow('icacls fixture denied')
  expect(calls).toBe(1)
})

test.skipIf(process.platform !== 'win32')('bootstrap normalizes new and existing venv Python before ensurepip and only once', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cu-bootstrap-integrity-'))
  const root = path.resolve(import.meta.dir, '../../..').replaceAll('\\', '/')
  const entry = path.join(scratch, 'bootstrap.ts')
  try {
    await writeFile(entry, String.raw`
import {mock} from 'bun:test'
import {mkdir,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
const root=process.argv[2],scratch=process.argv[3],mode=process.argv[4],calls=[]
const runtime=join(scratch,'.runtime'),venv=join(runtime,'venv'),bin=join(venv,'Scripts'),python=join(bin,'python.exe')
const {getComputerUseRuntimeResources}=await import(root+'/src/utils/computerUse/runtimeResources.ts')
const resources=getComputerUseRuntimeResources('win32')
await mkdir(bin,{recursive:true})
if(mode!=='new')await writeFile(python,'fixture only; never executed')
await writeFile(join(runtime,'requirements.sha256'),createHash('sha256').update(resources.requirements).digest('hex'))
mock.module(root+'/src/utils/execFileNoThrow.ts',()=>({execFileNoThrow:async(file,args,options)=>{
 if(options.useCwd!==false)throw Error('bootstrap command unexpectedly used shell cwd')
 calls.push({file,args})
 if(args[0]==='-m'&&args[1]==='venv'){
  if(file!=='python'||args[2]!==venv)throw Error('unexpected venv creation')
  await writeFile(python,'new fixture; never executed')
 }else if(file==='icacls'){
  if(args[0]!==python||JSON.stringify(args.slice(1))!==JSON.stringify(['/setintegritylevel','Medium']))throw Error('normalization escaped the single runtime executable')
  if(mode==='fail')return {code:5,stdout:'',stderr:'fixture normalization failed'}
 }else if(file===python&&JSON.stringify(args)===JSON.stringify(['-m','ensurepip','--upgrade'])){
  if(calls.at(-2)?.file!=='icacls')throw Error('ensurepip ran before executable normalization')
  await writeFile(join(bin,'pip.exe'),'fixture pip')
 }else throw Error('unexpected command or dependency download '+JSON.stringify({file,args}))
 return {code:0,stdout:'',stderr:''}
},execFileNoThrowWithCwd(){throw Error('unexpected external command')},execSyncWithDefaults_DEPRECATED(){throw Error('unexpected external command')}}))
const {ensureBootstrapped}=await import(root+'/src/utils/computerUse/pythonBridge.ts')
let failure
try{await Promise.all([ensureBootstrapped(),ensureBootstrapped()]);await ensureBootstrapped()}catch(error){failure=error.message}
console.log(JSON.stringify({mode,calls,failure}))
`)
    for (const mode of ['new', 'existing', 'fail']) {
      const config = path.join(scratch, mode)
      const child = Bun.spawn([process.execPath, '--preload', path.join(root, 'preload.ts'), '--feature=TRANSCRIPT_CLASSIFIER', entry, root, config, mode], {
        cwd: root, env: { ...process.env, CLAUDE_CONFIG_DIR: config, NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      const result = JSON.parse(stdout)
      expect(result.calls.map((call: { file: string; args: string[] }) => call.file === 'icacls' ? 'icacls' : call.args[1]))
        .toEqual(mode === 'new' ? ['venv', 'icacls', 'ensurepip'] : mode === 'fail' ? ['icacls'] : ['icacls', 'ensurepip'])
      if (mode === 'fail') expect(result.failure).toContain('Python runtime integrity normalization failed with code 5: fixture normalization failed')
      else expect(result.failure).toBeUndefined()
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 15_000)
