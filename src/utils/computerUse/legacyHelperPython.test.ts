import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// AST execution loads production action functions without importing desktop or clipboard libraries.
const fakeClipboardRegression = String.raw`
import ast,json,os,pathlib,sys,time
root=pathlib.Path(sys.argv[1]);scratch=pathlib.Path(sys.argv[2]);passed=[]
for name in ['win_helper.py']:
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

test('Windows production helper preserves clipboard ownership through cancellation and newer copies', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-python-clipboard-'))
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]!
  try {
    const child = Bun.spawn([process.platform === 'win32' ? 'python' : 'python3', '-c', fakeClipboardRegression, path.resolve(import.meta.dir, '../../..'), directory], { env, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout).passed).toHaveLength(5)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

// Executes the real helper functions with only Win32/keyboard calls replaced.
// The suite covers desktop input without app identities as well as cancel/release.
test('Windows physical input follows desktop focus and reports delivery failures', async () => {
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]!
  env.PYTHONDONTWRITEBYTECODE = '1'
  env.PYTHONIOENCODING = 'utf-8'
  const child = Bun.spawn([process.platform === 'win32' ? 'python' : 'python3',
    path.resolve(import.meta.dir, '../../../runtime/test_windows_input.py')], { env, stdout: 'pipe', stderr: 'pipe' })
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect({ code, failed: stderr.includes('FAILED'), traceback: stderr.includes('Traceback') }).toEqual({ code: 0, failed: false, traceback: false })
  expect(stderr).toContain('OK')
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
