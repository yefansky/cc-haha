import {expect,test} from 'bun:test'
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

// Separate process with a fake OS host only: real wrapper/queue/cleanup/lock.
// This prevents metadata permission setup from bootstrapping Python packages.
// PowerShell holds only this test's ordinary temporary lock file.
test.skipIf(process.platform!=='win32')('old turn cleanup cannot release a live later turn; failed unlink retains retry ownership',async()=>{
 const scratch=await mkdtemp(join(tmpdir(),'cu-cleanup-ownership-'))
 const root=resolve(import.meta.dir,'../../..')
 const holder=join(scratch,'hold-file.ps1'),worker=join(scratch,'worker.ts')
 await writeFile(holder,"$ErrorActionPreference='Stop';$f=[IO.File]::Open($args[0],[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);try{[Console]::WriteLine('ready');[Console]::ReadLine()|Out-Null}finally{$f.Dispose()}")
 await writeFile(worker,String.raw`
import {spawn} from 'node:child_process';import {mkdir,writeFile,access} from 'node:fs/promises';import {join} from 'node:path';
import {mock} from 'bun:test';
const root=process.argv[2],scratch=process.argv[3];
await mkdir(join(scratch,'cc-haha'),{recursive:true});await writeFile(join(scratch,'cc-haha/computer-use-config.json'),JSON.stringify({enabled:true,authorizedApps:[],grantFlags:{}}));
const logger={silly(){},debug(){},info(){},warn(){},error(){}};
mock.module(root+'/src/utils/computerUse/hostAdapter.ts',()=>({getComputerUseHostAdapter:()=>({serverName:'computer-use',logger,executor:{capabilities:{platform:'win32',screenshotFiltering:'none',hostBundleId:'owned-file-test'},listRunningApps:async()=>[],listInstalledApps:async()=>[]},ensureOsPermissions:async()=>({granted:true}),isDisabled:()=>false,getSubGates:()=>({}),getAutoUnhideEnabled:()=>true,cropRawPatch:()=>null})}));
mock.module(root+'/src/utils/computerUse/nativeArtifact.ts',()=>({resolveNativeArtifact:async()=>{throw Error('Native execution is forbidden in this read-only wrapper fixture')}}));
const {getComputerUseMCPToolOverrides,settleComputerUseCalls}=await import(root+'/src/utils/computerUse/wrapper.tsx');
const {cleanupComputerUseAfterTurn}=await import(root+'/src/utils/computerUse/cleanup.ts');
const {runCleanupFunctions}=await import(root+'/src/utils/cleanupRegistry.ts');
const {tryAcquireComputerUseLock,releaseComputerUseLock,isLockHeldLocally}=await import(root+'/src/utils/computerUse/computerUseLock.ts');
let state={computerUseMcpState:{allowedApps:[],grantFlags:{}}};const context=()=>({abortController:new AbortController(),getAppState:()=>state,setAppState:f=>state=f(state),sendOSNotification:()=>{},setToolJSX:()=>{throw Error('unexpected approval')}});
const lock=join(scratch,'computer-use.lock'),exists=()=>access(lock).then(()=>true,()=>false);const checks=[];
function check(name,pass){checks.push({name,pass});if(!pass)throw Error(name)}
async function hold(){const child=spawn(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-File',join(scratch,'hold-file.ps1'),lock],{windowsHide:true,stdio:['pipe','pipe','pipe']});const closed=new Promise((resolve,reject)=>child.once('close',code=>code===0?resolve():reject(Error('holder exit '+code))));await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('holder readiness timeout')),5000);child.stdout.once('data',data=>{clearTimeout(timer);String(data).trim()==='ready'?resolve():reject(Error('holder not ready'))});child.once('error',reject)});return async()=>{child.stdin.end('exit\n');await closed}}
const a=context(),b=context();let close;
try{
 await getComputerUseMCPToolOverrides('list_granted_applications').call({},a);await tryAcquireComputerUseLock();a.abortController.abort();await cleanupComputerUseAfterTurn(a);check('A released',!await exists());
 await getComputerUseMCPToolOverrides('list_granted_applications').call({},b);await tryAcquireComputerUseLock();close=await hold();
 await cleanupComputerUseAfterTurn(a);check('duplicate A leaves B local owner',isLockHeldLocally());check('duplicate A leaves B file',await exists());
 await close();close=undefined;b.abortController.abort();await cleanupComputerUseAfterTurn(b);check('B releases after holder exit',!await exists());check('B local owner retired',!isLockHeldLocally());
 await tryAcquireComputerUseLock();close=await hold();check('blocked unlink returns false',await releaseComputerUseLock()===false);check('failed unlink keeps local owner',isLockHeldLocally());check('failed unlink preserves file',await exists());await close();close=undefined;check('later direct retry succeeds',await releaseComputerUseLock()===true);check('retry retires local owner',!isLockHeldLocally());
 const c=context();await getComputerUseMCPToolOverrides('list_granted_applications').call({},c);await tryAcquireComputerUseLock();close=await hold();c.abortController.abort();let failed=false;try{await cleanupComputerUseAfterTurn(c)}catch{failed=true}check('finish reports first unlink failure',failed);check('failed finish retains local owner',isLockHeldLocally());await close();close=undefined;await runCleanupFunctions();check('shutdown callback releases after handle exit',!await exists());check('shutdown retry retires local ownership',!isLockHeldLocally());
 const d=context(),e=context(),events=[];await getComputerUseMCPToolOverrides('list_granted_applications').call({},d);let enter,release;const entered=new Promise(resolve=>enter=resolve),gate=new Promise(resolve=>release=resolve);d.abortController.abort();const finishing=settleComputerUseCalls(d.abortController.signal,async()=>{events.push('A finish enter');enter();await gate;events.push('A finish exit')});await entered;let nextDone=false;const next=getComputerUseMCPToolOverrides('list_granted_applications').call({},e).then(()=>{nextDone=true;events.push('B action')});await new Promise(resolve=>setTimeout(resolve,20));check('B waits for entire A finish',!nextDone);release();await finishing;await next;check('B follows full finish exit',events.join('|')==='A finish enter|A finish exit|B action');e.abortController.abort();await cleanupComputerUseAfterTurn(e);
 await writeFile(join(scratch,'receipt.json'),JSON.stringify({checks,desktopInputCalls:0,clipboardCalls:0}));
}finally{if(close)await close()}
`)
 const child=Bun.spawn([process.execPath,'--no-env-file','--feature=TRANSCRIPT_CLASSIFIER','--preload',join(root,'preload.ts'),worker,root,scratch],{windowsHide:true,env:{...process.env,CLAUDE_CONFIG_DIR:scratch,USERPROFILE:join(scratch,'profile'),APPDATA:join(scratch,'profile/AppData/Roaming'),LOCALAPPDATA:join(scratch,'profile/AppData/Local'),TEMP:scratch,TMP:scratch,TMPDIR:scratch,BUN_RUNTIME_TRANSPILER_CACHE_PATH:join(scratch,'cache')},stdout:'pipe',stderr:'pipe'})
 const deadline=setTimeout(()=>child.kill(),60000)
 try{
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited])
  expect({code,stdout,stderr}).toEqual({code:0,stdout:'',stderr:''})
  const receipt=JSON.parse(await readFile(join(scratch,'receipt.json'),'utf8'))
  expect(receipt.checks).toHaveLength(16)
  expect(receipt.checks.every((check:{pass:boolean})=>check.pass)).toBe(true)
  expect(receipt.desktopInputCalls).toBe(0);expect(receipt.clipboardCalls).toBe(0)
  console.log(JSON.stringify({cleanupOwnershipChecks:receipt.checks}))
 }finally{clearTimeout(deadline);await rm(scratch,{recursive:true,force:true})}
},65000)
