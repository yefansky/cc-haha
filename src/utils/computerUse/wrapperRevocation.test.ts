import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('real legacy wrapper reloads app and flag revocations in an isolated process', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cu-wrapper-revoke-'))
  const root = resolve(import.meta.dir, '../../..')
  const script = String.raw`
    import { mock } from 'bun:test'; import { mkdir, writeFile } from 'node:fs/promises';
    const root=process.env.OWN_SOURCE_ROOT, config=process.env.CLAUDE_CONFIG_DIR;
    if(!root||!config)throw Error('isolated test environment required');
    await mkdir(config+'/cc-haha',{recursive:true});
    const save=async(allowed)=>writeFile(config+'/cc-haha/computer-use-config.json',JSON.stringify({enabled:true,authorizedApps:allowed?[{bundleId:'ReviewOnlyApp',displayName:'ReviewOnlyApp'}]:[],grantFlags:{clipboardRead:allowed,clipboardWrite:allowed,systemKeyCombos:allowed}}));
    await save(true);
    const logger={silly(){},debug(){},info(){},warn(){},error(){}};
    mock.module(root+'/src/utils/computerUse/hostAdapter.ts',()=>({getComputerUseHostAdapter:()=>({serverName:'computer-use',logger,executor:{capabilities:{platform:'win32',screenshotFiltering:'none',hostBundleId:'review-host'},listRunningApps:async()=>[],listInstalledApps:async()=>[]},ensureOsPermissions:async()=>({granted:true}),isDisabled:()=>false,getSubGates:()=>({}),getAutoUnhideEnabled:()=>true,cropRawPatch:()=>null})}));
    mock.module(root+'/src/utils/computerUse/gates.ts',()=>({getChicagoCoordinateMode:()=> 'pixels',getChicagoEnabled:()=>true,getChicagoSubGates:()=>({})}));
    mock.module(root+'/src/utils/computerUse/nativeArtifact.ts',()=>({resolveNativeArtifact:async()=>{throw Error('Native execution is forbidden in this read-only wrapper fixture')}}));
const {getComputerUseMCPToolOverrides,settleComputerUseCalls}=await import(root+'/src/utils/computerUse/wrapper.tsx');
    const abort=new AbortController();let state={computerUseMcpState:{allowedApps:[],grantFlags:{}}};
    const ctx={abortController:abort,getAppState:()=>state,setAppState:f=>{state=f(state)},setToolJSX:()=>{},sendOSNotification:()=>{}};
    const tool=getComputerUseMCPToolOverrides('list_granted_applications');
    const first=await tool.call({},ctx);await save(false);const second=await tool.call({},ctx);
    await settleComputerUseCalls(abort.signal);
    console.log(JSON.stringify({first:first.data,second:second.data,flags:state.computerUseMcpState.grantFlags}));
  `
  const env: Record<string, string> = { OWN_SOURCE_ROOT: root, CLAUDE_CONFIG_DIR: join(directory, 'config'), USERPROFILE: join(directory, 'profile') }
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const child = Bun.spawn([process.execPath, '--feature=TRANSCRIPT_CLASSIFIER', '--preload', join(root, 'preload.ts'), '-e', script], { cwd: root, env, stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 20_000)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timer))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    const result = JSON.parse(stdout)
    expect(JSON.stringify(result.first)).toContain('ReviewOnlyApp')
    expect(JSON.stringify(result.second)).not.toContain('ReviewOnlyApp')
    for (const flag of ['clipboardRead', 'clipboardWrite', 'systemKeyCombos']) expect(result.flags[flag]).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
