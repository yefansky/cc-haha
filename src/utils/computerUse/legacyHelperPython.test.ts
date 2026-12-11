import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// AST execution loads production action functions without importing desktop or clipboard libraries.
const fakeClipboardRegression = String.raw`
import ast,json,os,pathlib,sys,time
root=pathlib.Path(sys.argv[1]);scratch=pathlib.Path(sys.argv[2]);passed=[]
for name in ['win_helper.py','mac_helper.py']:
 for case in ['normal','cancel','newer-copy','snapshot-error','restore-error']:
  state=scratch/(name+'-'+case+'.json');cancel=scratch/(name+'-'+case+'.cancel')
  state.write_text(json.dumps({'version':1,'owner':case,'keys':[],'buttons':[]}))
  os.environ.update(CC_HAHA_LEGACY_INPUT_OWNER=case,CC_HAHA_LEGACY_INPUT_STATE=str(state),CC_HAHA_LEGACY_CANCEL_FILE=str(cancel))
  source=ast.parse((root/'runtime'/name).read_text(encoding='utf8'))
  nodes=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0)]
  for node in source.body:
   if isinstance(node,(ast.FunctionDef,ast.ClassDef)):nodes.append(node)
   elif isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and t.id.startswith('_legacy_') for t in node.targets):nodes.append(node)
  ns={'os':os,'json':json,'sys':sys,'time':time,'Path':pathlib.Path,'Any':object}
  exec(compile(ast.fix_missing_locations(ast.Module(body=nodes,type_ignores=[])),name,'exec'),ns)
  ns['load_owned_input']()
  clip={'sequence':1,'value':[{'rich':'own-test'}],'writes':0}
  ns['with_clipboard_access']=lambda operation:operation()
  def snapshot():
   if case=='snapshot-error':raise RuntimeError('snapshot unavailable')
   return clip['value']
  ns['snapshot_clipboard_formats']=snapshot
  ns['clipboard_sequence']=lambda:clip['sequence']
  def replace(value):
   if case=='restore-error' and not isinstance(value,str):raise RuntimeError('restore refused')
   clip.update(value=value,sequence=clip['sequence']+1,writes=clip['writes']+1)
  ns['replace_clipboard_formats']=replace
  if case=='snapshot-error':
   try:ns['begin_temporary_clipboard']('temporary')
   except RuntimeError:pass
   else:raise AssertionError('snapshot failure did not reject')
   assert clip['writes']==0 and not ns['_legacy_state'].get('clipboard')
  else:
   ns['begin_temporary_clipboard']('temporary')
   if case=='cancel':cancel.write_text('cancelled')
   if case=='newer-copy':clip.update(value='external-new-copy',sequence=clip['sequence']+1)
   if case=='restore-error':
    try:ns['release_owned_input']()
    except RuntimeError:pass
    else:raise AssertionError('restoration failure did not reject')
    assert ns['_legacy_state']['clipboard'] and not ns['input_receipt']()['releaseConfirmed']
   else:
    ns['restore_temporary_clipboard']();ns['restore_temporary_clipboard']()
    assert clip['value']==('external-new-copy' if case=='newer-copy' else [{'rich':'own-test'}])
    assert not ns['_legacy_state'].get('clipboard')
  passed.append(name+':'+case)
print(json.dumps({'passed':passed}))
`

test('both production Python helpers preserve clipboard ownership through cancellation and newer copies', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-python-clipboard-'))
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const child = Bun.spawn([process.platform === 'win32' ? 'python' : 'python3', '-c', fakeClipboardRegression, path.resolve(import.meta.dir, '../../..'), directory], { env, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout).passed).toHaveLength(10)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const fakeWindowsInputRegression = String.raw`
import ast,json,os,pathlib,sys,time,types
root=pathlib.Path(sys.argv[1]);scratch=pathlib.Path(sys.argv[2]);passed=[]
source=ast.parse((root/'runtime/win_helper.py').read_text(encoding='utf8'))
nodes=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0)]
for node in source.body:
 if isinstance(node,(ast.FunctionDef,ast.ClassDef)):nodes.append(node)
 elif isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and (t.id.startswith('_legacy_') or t.id=='KEY_MAP') for t in node.targets):nodes.append(node)
code=compile(ast.fix_missing_locations(ast.Module(body=nodes,type_ignores=[])),'win_helper.py','exec')
class Fake:
 def __init__(self):self.events=[];self.keys=set();self.buttons=set();self.xy=(10,20);self.hook=lambda event:None
 def emit(self,*event):self.events.append(event);self.hook(event)
 def keyDown(self,key):self.keys.add(key);self.emit('down',key)
 def keyUp(self,key):self.keys.discard(key);self.emit('up',key)
 def mouseDown(self,button='left'):self.buttons.add(button);self.emit('mouse-down',button)
 def mouseUp(self,button='left'):self.buttons.discard(button);self.emit('mouse-up',button)
 def position(self):return self.xy
 def moveTo(self,x,y):self.xy=(x,y);self.emit('move',x,y)
 def write(self,text,interval=0):self.emit('write',text)
 def scroll(self,*a,**k):self.emit('scroll')
 def hscroll(self,*a,**k):self.emit('hscroll')
def load(case):
 state=scratch/(case+'.json');cancel=scratch/(case+'.cancel')
 state.write_text(json.dumps({'version':1,'owner':case,'keys':[],'buttons':[]}))
 os.environ.update(CC_HAHA_LEGACY_INPUT_OWNER=case,CC_HAHA_LEGACY_INPUT_STATE=str(state),CC_HAHA_LEGACY_CANCEL_FILE=str(cancel))
 world={'foreground':101,'hits':{(10,20):202,(30,40):303},'pid':{101:11,202:22,303:33,404:44},'generation':{11:1.0,22:2.0,33:3.0,44:4.0}}
 gui=types.SimpleNamespace(GetAncestor=lambda hwnd,kind:hwnd,IsWindow=lambda hwnd:hwnd in world['pid'],GetForegroundWindow=lambda:world['foreground'],WindowFromPoint=lambda point:world['hits'].get(tuple(point),404))
 processes=types.SimpleNamespace(GetWindowThreadProcessId=lambda hwnd:(1,world['pid'][hwnd]))
 class Process:
  def __init__(self,pid):self.pid=pid
  def exe(self):return 'G:/fixture-%s.exe'%self.pid
  def name(self):return 'fixture-%s.exe'%self.pid
  def create_time(self):return world['generation'][self.pid]
 sys.modules.update(win32gui=gui,win32process=processes,psutil=types.SimpleNamespace(Process=Process))
 fake=Fake();ns={'os':os,'json':json,'sys':sys,'time':time,'Path':pathlib.Path,'Any':object,'pyautogui':fake}
 exec(code,ns);ns['key_is_down']=lambda key:key in fake.keys;ns['mouse_is_down']=lambda button:button in fake.buttons
 ns['load_owned_input']();ns['_legacy_input_context']={'foreground':ns['frontmost_app']()['windowsInputIdentity'],'hits':[{'x':x,'y':y,'identity':ns['app_under_point'](x,y)['windowsInputIdentity']} for x,y in [(10,20),(30,40)]]}
 return ns,fake,world,state,cancel
def refuse(ns,run):
 try:run()
 except ns['LegacyTargetChanged']:return
 raise AssertionError('Expected pre-delivery identity refusal')

for case in ['missing','foreground','recycled-generation','recycled-root']:
 ns,f,w,state,cancel=load(case)
 if case=='missing':ns['_legacy_input_context']=None
 if case=='foreground':w['foreground']=404
 if case=='recycled-generation':w['generation'][11]=99.0
 if case=='recycled-root':w['pid'][101]=44
 refuse(ns,lambda:ns['key_action']('ctrl+a'))
 assert f.events==[] and json.loads(state.read_text())['keys']==[] and ns['input_receipt']()['releaseConfirmed']
 passed.append(case+': no down or unsent up')

ns,f,w,state,cancel=load('loss-after-ledger');save=ns['save_owned_input']
def save_then_lose():
 save()
 if ns['_legacy_state']['keys']:w['foreground']=404
ns['save_owned_input']=save_then_lose
refuse(ns,lambda:ns['key_action']('ctrl+a'))
assert f.events==[] and json.loads(state.read_text())['keys']==[]
passed.append('loss after durable ownership records no unsent release')

ns,f,w,state,cancel=load('partial-chord');f.hook=lambda e:w.update(foreground=404) if e==('down','ctrl') else None
refuse(ns,lambda:ns['key_action']('ctrl+a'))
assert f.events==[('down','ctrl'),('up','ctrl')] and not f.keys and not ns['_legacy_state']['keys']
passed.append('lost focus during chord releases only sent keys')

ns,f,w,state,cancel=load('cross-window-doubleclick')
f.hook=lambda e:w.update(foreground=202) if e==('mouse-down','left') else None
ns['click'](10,20,'left',2,None)
assert [e for e in f.events if e[0].startswith('mouse')]==[('mouse-down','left'),('mouse-up','left')]*2 and not f.buttons
passed.append('authorized pointer target may differ from foreground and doubleclick remains usable')

ns,f,w,state,cancel=load('pointer-overlay')
f.hook=lambda e:w['hits'].update({(10,20):404}) if e[0]=='move' else None
refuse(ns,lambda:ns['click'](10,20,'left',1,None))
assert f.events==[('move',10,20)] and not ns['_legacy_state']['buttons']
passed.append('overlay appearing after pointer positioning refuses button down')

ns,f,w,state,cancel=load('drag-target-loss')
f.hook=lambda e:w['hits'].update({(30,40):404}) if e[0]=='mouse-down' else None
refuse(ns,lambda:ns['drag_to']({'x':10,'y':20},{'x':30,'y':40}))
assert f.events==[('move',10,20),('mouse-down','left'),('mouse-up','left')] and not f.buttons
passed.append('changed drag destination refuses movement and releases owned button')

ns,f,w,state,cancel=load('drag-source-covers-destination')
f.hook=lambda e:w['hits'].update({(30,40):202}) if e[0]=='mouse-down' else None
ns['drag_to']({'x':10,'y':20},{'x':30,'y':40})
assert len([e for e in f.events if e[0]=='move'])==21 and f.events[-1]==('mouse-up','left') and not f.buttons
passed.append('authorized dragged source may cover the authorized destination without accepting a third window')

ns,f,w,state,cancel=load('opaque-text-loss')
f.hook=lambda e:w.update(foreground=404) if e[0]=='write' else None
refuse(ns,lambda:ns['type_text']('ab'))
assert f.events==[('write','a')] and not ns['_legacy_state']['opaqueInputPending'] and ns['input_receipt']()['releaseConfirmed']
passed.append('text rechecks each character without reporting a refused call as unknown delivery')

ns,f,w,state,cancel=load('paste-loss');w['foreground']=404
refuse(ns,ns['paste_clipboard']);assert f.events==[]
passed.append('clipboard paste cannot send ctrl+v after foreground loss')

ns,f,w,state,cancel=load('scroll-loss');w['hits'][(10,20)]=404
refuse(ns,lambda:ns['scroll'](10,20,1,1));assert f.events==[]
passed.append('scroll cannot move or wheel into replaced target')

ns,f,w,state,cancel=load('cancel-release')
ns['owned_key_down']('shift');ns['owned_mouse_down']('left');cancel.write_text('cancelled');ns['_legacy_input_context']=None;w['foreground']=404
ns['release_owned_input']()
assert not f.keys and not f.buttons and f.events[-2:]==[('up','shift'),('mouse-up','left')] and ns['input_receipt']()['releaseConfirmed']
passed.append('cancel and missing target do not gate owned key or mouse releases')
print(json.dumps({'passed':passed}))
`

test('Windows input rechecks authorization identities at delivery while cleanup remains ungated', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-windows-target-'))
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const child = Bun.spawn([process.platform === 'win32' ? 'python' : 'python3', '-c', fakeWindowsInputRegression,
      path.resolve(import.meta.dir, '../../..'), directory], { env, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout).passed).toHaveLength(14)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Windows observations preserve mixed-case legacy bundle grants and normalized private identities', async () => {
  const script = String.raw`
import ast,json,os,pathlib,sys,types
source=ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf8'))
names={'LegacyTargetChanged','window_input_identity','frontmost_app','app_under_point'}
nodes=[ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0)]
nodes.extend(node for node in source.body if isinstance(node,(ast.FunctionDef,ast.ClassDef)) and node.name in names)
executable='G:/Legacy/AgentDeskFixture.exe'
class Process:
 def __init__(self,pid):assert pid==17236
 def exe(self):return executable
 def name(self):return 'AgentDeskFixture.exe'
 def create_time(self):return 1796920000.25
sys.modules.update(win32gui=types.SimpleNamespace(GetForegroundWindow=lambda:101,GetAncestor=lambda hwnd,kind:hwnd,IsWindow=lambda hwnd:hwnd in [101,202],WindowFromPoint=lambda point:202),win32process=types.SimpleNamespace(GetWindowThreadProcessId=lambda hwnd:(1,17236)),psutil=types.SimpleNamespace(Process=Process))
ns={'os':os,'Path':pathlib.Path,'Any':object}
exec(compile(ast.fix_missing_locations(ast.Module(body=nodes,type_ignores=[])),'win_helper.py','exec'),ns)
observations=[ns['frontmost_app'](),ns['app_under_point'](10,20)]
for observation in observations:
 assert observation['bundleId']=='AgentDeskFixture',observation
 assert observation['windowsInputIdentity']['executable']==os.path.normcase(os.path.realpath(executable)),observation
 assert observation['windowsInputIdentity']['pid']==17236
print(json.dumps(observations))
`
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]!
  const child = Bun.spawn([process.platform === 'win32' ? 'python' : 'python3', '-c', script,
    path.resolve(import.meta.dir, '../../../runtime/win_helper.py')], { env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  const existingGrants = new Map([['AgentDeskFixture', 'full']])
  for (const observation of JSON.parse(stdout)) {
    expect(existingGrants.get(observation.bundleId)).toBe('full')
  }
})
