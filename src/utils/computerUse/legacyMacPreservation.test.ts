import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const base = '954b68a8804e07075389ed2dd23ec683042c1621'
const root = path.resolve(import.meta.dir, '../../..')

test('Mac helper bytes preserve BASE954', async () => {
  // Git object bytes, not a normalized text fixture or a reimplementation.
  const git = Bun.spawn(['git', 'show', `${base}:runtime/mac_helper.py`], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const [original, stderr, code] = await Promise.all([new Response(git.stdout).arrayBuffer(), new Response(git.stderr).text(), git.exited])
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  const actual = await Bun.file(path.join(root, 'runtime/mac_helper.py')).arrayBuffer()
  expect(Buffer.from(actual).equals(Buffer.from(original))).toBe(true)
  const { getComputerUseRuntimeResources } = await import('./runtimeResources.js')
  expect(Buffer.from(getComputerUseRuntimeResources('darwin').helper).equals(Buffer.from(original))).toBe(true)
})

test('Darwin BASE executor and bridge avoid Windows owned-input protocol', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cu-mac-base-route-'))
  const entry = path.join(directory, 'darwin-route.ts')
  await writeFile(entry, String.raw`
import {mock} from 'bun:test';import {mkdir,writeFile} from 'node:fs/promises';import {createHash} from 'node:crypto';import {join} from 'node:path';
Object.defineProperty(process,'platform',{value:'darwin'});
const root=process.argv[2],scratch=process.argv[3],calls=[];let mode='normal';
const check=(value,label)=>{if(!value)throw Error(label)};
mock.module(root+'/src/utils/execFileNoThrow.ts',()=>({execFileNoThrow:async(binary,args,options)=>{
 const command=args[1],payload=JSON.parse(args[3]);calls.push({command,payload});
 check(binary.replaceAll('\\','/').endsWith('/bin/python3'),'BASE Mac Python path');
 check(args[0].replaceAll('\\','/').endsWith('/mac_helper.py'),'BASE Mac helper');
 check(options.useCwd===false&&options.env===undefined,'BASE launch options');
 check(['read_clipboard','write_clipboard','paste_clipboard'].includes(command),'no new Windows lifecycle commands');
 const fail=mode==='read-error'&&command==='read_clipboard'||mode==='restore-error'&&command==='write_clipboard'&&payload.text==='UNIT_saved';
 return {code:fail?1:0,stderr:'',stdout:JSON.stringify(fail?{ok:false,error:{message:'unit refused'}}:{ok:true,result:command==='read_clipboard'?'UNIT_saved':true})};
},execFileNoThrowWithCwd(){throw Error('unexpected external command')},execSyncWithDefaults_DEPRECATED(){throw Error('unexpected external command')}}));
mock.module(root+'/src/utils/computerUse/legacyHelperKeeper.ts',()=>({launchLegacyKeeper(){throw Error('Darwin must not start keeper')}}));
mock.module(root+'/src/utils/computerUse/legacyHelperProcess.ts',()=>({LegacyHelperProcessError:class extends Error{},launchLegacyHelper(){throw Error('Darwin must use BASE helper route')}}));
const {getComputerUseRuntimeResources}=await import(root+'/src/utils/computerUse/runtimeResources.ts');const resources=getComputerUseRuntimeResources('darwin');
const runtime=join(scratch,'.runtime');await mkdir(join(runtime,'venv/bin'),{recursive:true});
for(const name of ['python3','pip'])await writeFile(join(runtime,'venv/bin',name),'non-executable fixture; never launched');
await writeFile(join(runtime,'requirements.sha256'),createHash('sha256').update(resources.requirements).digest('hex'));
const {createCliExecutor}=await import(root+'/src/utils/computerUse/executor.ts');
const {cleanupLegacyComputerUseAfterTurn,hasLegacyHeldInput,isLegacyComputerUseIsolated}=await import(root+'/src/utils/computerUse/pythonBridge.ts');
const executor=createCliExecutor({getMouseAnimationEnabled:()=>false,getHideBeforeActionEnabled:()=>false});const checks=[];
for(mode of ['normal','read-error','restore-error']){
 const start=calls.length;await executor.type('UNIT_temporary',{viaClipboard:true});
 const actual=calls.slice(start);const expected=mode==='read-error'?['read_clipboard','write_clipboard','paste_clipboard']:['read_clipboard','write_clipboard','paste_clipboard','write_clipboard'];
 check(JSON.stringify(actual.map(item=>item.command))===JSON.stringify(expected),'BASE clipboard command sequence');
 check(actual[1].payload.text==='UNIT_temporary','temporary text');if(mode!=='read-error')check(actual.at(-1).payload.text==='UNIT_saved','best-effort saved text restoration');
 await cleanupLegacyComputerUseAfterTurn(new AbortController().signal);check(calls.length===start+expected.length,'Mac cleanup must not send new protocol');
 check(!hasLegacyHeldInput()&&!isLegacyComputerUseIsolated(),'Mac does not acquire Windows ownership state');checks.push({mode,passed:true});
}
console.log(JSON.stringify({checks}));
`)
  const env = { ...process.env, CLAUDE_CONFIG_DIR: directory, NODE_ENV: 'test', PYTHONDONTWRITEBYTECODE: '1' }
  const child = Bun.spawn([process.execPath, '--preload', path.join(root, 'preload.ts'), '--feature=TRANSCRIPT_CLASSIFIER', entry, root.replaceAll('\\', '/'), directory],
    { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  expect(JSON.parse(stdout).checks).toEqual([
    { mode: 'normal', passed: true }, { mode: 'read-error', passed: true }, { mode: 'restore-error', passed: true },
  ])
})
