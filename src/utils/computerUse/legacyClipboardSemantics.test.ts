import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Load actual production functions without importing any desktop library.
// Only Win32/pyperclip/OS-input boundaries below are fake; snapshot, format
// encoding, paste, ownership ledger, restore, release and JSON dispatch are real.
const pythonSeam = String.raw`
import argparse,ast,base64,contextlib,io,json,os,pathlib,sys,time,types
source=pathlib.Path(sys.argv[1]);scratch=pathlib.Path(sys.argv[2]);scratch.mkdir(parents=True,exist_ok=True)
tree=ast.parse(source.read_text(encoding='utf8'))
nodes=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0)]
for node in tree.body:
 if isinstance(node,(ast.FunctionDef,ast.ClassDef)):nodes.append(node)
 elif isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and (t.id.startswith('_legacy_') or t.id=='KEY_MAP') for t in node.targets):nodes.append(node)
code=compile(ast.fix_missing_locations(ast.Module(body=nodes,type_ignores=[])),str(source),'exec')
class World:
 def __init__(self,case):
  self.case=case;self.sequence=100;self.formats={13:'UNIT_original',50001:b'unit-rich-format'};self.initial=dict(self.formats)
  self.opened=False;self.windows=set();self.keys=set();self.events=[];self.fixture='';self.fail_read=False;self.cancel=None
 def create(self,*args):self.windows.add(9000);self.events.append('create-owner');return 9000
 def destroy(self,window):assert window in self.windows;self.windows.remove(window);self.events.append('destroy-owner')
 def open(self,window):assert window in self.windows and not self.opened;self.opened=True;self.events.append('open')
 def close(self):assert self.opened;self.opened=False;self.events.append('close')
 def enum(self,previous):
  assert self.opened
  return next((value for value in sorted(self.formats) if value>previous),0)
 def get(self,kind):assert self.opened;return self.formats[kind]
 def empty(self):assert self.opened;self.formats={};self.sequence+=1;self.events.append('empty')
 def set(self,kind,value):assert self.opened;self.formats[kind]=value;self.sequence+=1;self.events.append('set')
 def down(self,key):
  self.keys.add(key);self.events.append('down:'+key)
  if self.case=='cancel' and key=='ctrl':self.cancel.write_text('cancelled')
  if key=='v':self.fixture=self.formats.get(13,'');self.events.append('paste')
 def up(self,key):self.keys.discard(key);self.events.append('up:'+key)
 def paste(self):
  if self.fail_read:raise RuntimeError('unit read failure')
  return self.formats.get(13,'')
def load(case):
 world=World(case);state=scratch/(case+'.json');cancel=scratch/(case+'.cancel');world.cancel=cancel
 state.write_text(json.dumps({'version':1,'owner':case,'keys':[],'buttons':[]}))
 os.environ.update(CC_HAHA_LEGACY_INPUT_OWNER=case,CC_HAHA_LEGACY_INPUT_STATE=str(state),CC_HAHA_LEGACY_CANCEL_FILE=str(cancel))
 gui=types.SimpleNamespace(CreateWindowEx=world.create,DestroyWindow=world.destroy,GetAncestor=lambda hwnd,kind:hwnd,IsWindow=lambda hwnd:hwnd==101,GetForegroundWindow=lambda:101)
 winclip=types.SimpleNamespace(OpenClipboard=world.open,CloseClipboard=world.close,EnumClipboardFormats=world.enum,GetClipboardData=world.get,EmptyClipboard=world.empty,SetClipboardData=world.set)
 class Process:
  def __init__(self,pid):assert pid==17236
  def exe(self):return 'G:/Unit/AgentDeskFixture.exe'
  def create_time(self):return 1796920000.25
 user32=types.SimpleNamespace(GetClipboardSequenceNumber=lambda:world.sequence,GetAsyncKeyState=lambda vk:0x8000 if {17:'ctrl',86:'v'}.get(vk) in world.keys else 0)
 sys.modules.update(win32gui=gui,win32clipboard=winclip,win32process=types.SimpleNamespace(GetWindowThreadProcessId=lambda hwnd:(1,17236)),psutil=types.SimpleNamespace(Process=Process),ctypes=types.SimpleNamespace(windll=types.SimpleNamespace(user32=user32)),pyperclip=types.SimpleNamespace(paste=world.paste))
 pyautogui=types.SimpleNamespace(platformModule=types.SimpleNamespace(keyboardMapping={'ctrl':17,'v':86}),keyDown=world.down,keyUp=world.up)
 ns={'argparse':argparse,'base64':base64,'json':json,'os':os,'Path':pathlib.Path,'sys':sys,'time':time,'Any':object,'pyautogui':pyautogui}
 exec(code,ns);ns['load_owned_input']()
 ns['_legacy_input_context']={'foreground':ns['window_input_identity'](101),'hits':[]}
 return ns,world,state
results=[]
for case in ['normal','cancel','new-copy']:
 ns,w,state=load(case);ns['begin_temporary_clipboard']('UNIT_temporary_中文')
 assert ns['_legacy_state']['clipboard']['sequence']==w.sequence
 assert w.formats=={13:'UNIT_temporary_中文'}
 if case=='cancel':
  try:ns['paste_clipboard']()
  except ns['LegacyCancelled']:pass
  else:raise AssertionError('cancel was not observed')
  assert 'paste' not in w.events
 else:
  ns['paste_clipboard']();assert w.fixture=='UNIT_temporary_中文'
 if case=='new-copy':w.formats={13:'UNIT_external_copy'};w.sequence+=1
 before_restore_writes=w.events.count('empty')
 ns['release_owned_input']()  # Actual cleanup path, even with cancellation marker present.
 expected={13:'UNIT_external_copy'} if case=='new-copy' else w.initial
 assert w.formats==expected and not w.keys and not w.opened and not w.windows
 assert not ns['_legacy_state'].get('clipboard') and ns['input_receipt']()['releaseConfirmed']
 assert ns['input_receipt']()['clipboardPending'] is False
 if case=='new-copy':assert w.events.count('empty')==before_restore_writes
 ns['release_owned_input']();assert w.formats==expected  # Idempotent ownership retirement.
 results.append({'case':case,'passed':True,'sameOriginalFormats':case!='new-copy','externalCopyNotOverwritten':case=='new-copy'})
ns,w,state=load('read-error');w.fail_read=True
# File-gate boundary is fake too; main, error/JSON receipt and release remain production.
gate_state={'closed':False}
ns['acquire_input_gate']=lambda:object();ns['close_input_gate']=lambda gate:gate_state.update(closed=True)
saved_argv=sys.argv;sys.argv=[str(source),'read_clipboard','--payload','{}'];output=io.StringIO()
try:
 with contextlib.redirect_stdout(output):status=ns['main']()
finally:sys.argv=saved_argv
envelope=json.loads(output.getvalue())
print(json.dumps({'restoreCases':results,'readFailure':{'status':status,'ok':envelope['ok'],'errorCode':envelope.get('error',{}).get('code'),'returnedEmpty':envelope.get('result')=='','clipboardUnchanged':w.formats==w.initial,'releaseConfirmed':envelope['legacyInput']['releaseConfirmed'],'gateClosed':gate_state['closed']}}))
`

let pythonEvidence: Promise<any> | undefined
function clipboardEvidence(): Promise<any> {
  return pythonEvidence ??= (async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'legacy-clipboard-lowlevel-'))
    const env: Record<string, string> = { PYTHONDONTWRITEBYTECODE: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]!
    const child = Bun.spawn([process.platform === 'win32' ? 'python' : 'python3', '-c', pythonSeam,
      path.resolve(import.meta.dir, '../../../runtime/win_helper.py'), directory], { env, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    await writeFile(path.join(directory, 'unit-outcome.json'), stdout)
    return JSON.parse(stdout)
  })()
}

test.skipIf(process.platform !== 'win32')('legacy clipboard uses production snapshot/paste/release for normal, cancel and newer-copy ownership', async () => {
  const evidence = await clipboardEvidence()
  expect(evidence.restoreCases.map((item: any) => [item.case, item.passed])).toEqual([
    ['normal', true], ['cancel', true], ['new-copy', true],
  ])
})

test.skipIf(process.platform !== 'win32')('real TS executor and bridge restore after normal paste and cancellation with fake transport only', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-clipboard-bridge-'))
  const root = path.resolve(import.meta.dir, '../../..').replaceAll('\\', '/')
  const entry = path.join(directory, 'bridge-test.ts')
  await mkdir(path.join(directory, 'config'), { recursive: true })
  await writeFile(entry, String.raw`
import {mock} from 'bun:test';import {mkdir,writeFile} from 'node:fs/promises';import {createHash} from 'node:crypto';import {join} from 'node:path';
const root=process.argv[2],scratch=process.argv[3],calls=[];let controller,mode='normal',pending=false,closed=false,bootstrapCalls=0;
const check=(value,label)=>{if(!value)throw Error(label)};
const childProcess=await import('node:child_process');const forbidden=()=>{throw Error('unexpected real OS subprocess')};
mock.module('node:child_process',()=>({...childProcess,spawn:forbidden,spawnSync:forbidden,exec:forbidden,execSync:forbidden,execFile:forbidden,execFileSync:forbidden}));
mock.module(root+'/src/utils/execFileNoThrow.ts',()=>({execFileNoThrow:async(binary,args)=>{
 check(binary==='icacls'&&args[0]===join(config,'.runtime/venv/Scripts/python.exe')&&JSON.stringify(args.slice(1))===JSON.stringify(['/setintegritylevel','Medium']),'only the single runtime executable bootstrap command is allowed');
 bootstrapCalls++;return {code:0,stdout:'',stderr:''};
},execFileNoThrowWithCwd:forbidden,execSyncWithDefaults_DEPRECATED:forbidden}));
mock.module(root+'/src/utils/computerUse/legacyHelperProcess.ts',()=>({LegacyHelperProcessError:class extends Error{},launchLegacyHelper(options){
 options.checkActive?.();const command=options.args[1];calls.push({command,cleanupSignalAbsent:options.signal===undefined});
 if(command==='temporary_clipboard_begin')pending=true;if(command==='temporary_clipboard_restore')pending=false;
 if(command==='key'&&mode==='cancel')controller.abort();
 return {exited:Promise.resolve(),result:Promise.resolve({stdout:JSON.stringify({ok:true,result:true,legacyInput:{owner:options.env.CC_HAHA_LEGACY_INPUT_OWNER,releaseConfirmed:true,keys:[],buttons:[],clipboardPending:pending}}),stderr:'',code:0,spawned:true,cancelled:false,timedOut:false,outputLimited:false})};
}}));
mock.module(root+'/src/utils/computerUse/legacyHelperKeeper.ts',()=>({launchLegacyKeeper(options){closed=false;return {ready:Promise.resolve(),exited:Promise.resolve(),isClosed:()=>closed,isReady:()=>true,assertLive(){},close:async()=>{closed=true;return {owner:options.owner,releaseConfirmed:true,keys:[],buttons:[],clipboardPending:false}}}}}));
const {getComputerUseRuntimeResources}=await import(root+'/src/utils/computerUse/runtimeResources.ts');const resources=getComputerUseRuntimeResources('win32');
const config=join(scratch,'config'),runtime=join(config,'.runtime');await mkdir(join(config,'cc-haha'),{recursive:true});await mkdir(join(runtime,'venv/Scripts'),{recursive:true});
await writeFile(join(config,'cc-haha/computer-use-config.json'),JSON.stringify({enabled:true}));
for(const binary of ['python.exe','pip.exe'])await writeFile(join(runtime,'venv/Scripts',binary),'not executable; never launched');
await writeFile(join(runtime,'requirements.sha256'),createHash('sha256').update(resources.requirements).digest('hex'));
const {withComputerUseRequest}=await import(root+'/src/utils/computerUse/requestGuard.ts');const {createCliExecutor}=await import(root+'/src/utils/computerUse/executor.ts');const {cleanupLegacyComputerUseAfterTurn,isLegacyComputerUseIsolated}=await import(root+'/src/utils/computerUse/pythonBridge.ts');
const executor=createCliExecutor({getMouseAnimationEnabled:()=>false,getHideBeforeActionEnabled:()=>false});
const results=[];
for(mode of ['normal','cancel']){
 controller=new AbortController();const start=calls.length;let failed=false;
 try{await withComputerUseRequest({signal:controller.signal,isCurrent:()=>true},()=>executor.type('UNIT_中文',{viaClipboard:true}))}catch{failed=true}
 const actual=calls.slice(start);check(JSON.stringify(actual.map(item=>item.command))===JSON.stringify(['temporary_clipboard_begin','key','temporary_clipboard_restore']),'production command order');
 check(actual.at(-1).cleanupSignalAbsent,'restore must ignore aborted operation signal');check(failed===(mode==='cancel'),'cancel propagation');
 await cleanupLegacyComputerUseAfterTurn(controller.signal);check(!isLegacyComputerUseIsolated(),'cleanup is confirmed');results.push({mode,passed:true});
}
check(bootstrapCalls===1,'runtime normalization must run once across clipboard operations');
console.log(JSON.stringify({results}));
`)
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(directory, 'config'), NODE_ENV: 'test', PYTHONDONTWRITEBYTECODE: '1' }
  const child = Bun.spawn([process.execPath, '--preload', path.join(root, 'preload.ts'), '--feature=TRANSCRIPT_CLASSIFIER', entry, root, directory],
    { env, cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  expect(JSON.parse(stdout).results).toEqual([{ mode: 'normal', passed: true }, { mode: 'cancel', passed: true }])
  await writeFile(path.join(directory, 'unit-outcome.json'), stdout)
})

test.skipIf(process.platform !== 'win32')('Windows read failure preserves BASE empty-string contract and cleanup', async () => {
  const evidence = await clipboardEvidence()
  expect(evidence.readFailure.clipboardUnchanged).toBe(true)
  expect(evidence.readFailure.releaseConfirmed).toBe(true)
  expect(evidence.readFailure.ok).toBe(true)
  expect(evidence.readFailure.status).toBe(0)
  expect(evidence.readFailure.returnedEmpty).toBe(true)
  expect(evidence.readFailure.errorCode).toBeNull()
  expect(evidence.readFailure.gateClosed).toBe(true)
})
