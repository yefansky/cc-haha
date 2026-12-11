// External test harness only. No production source or bundle modification.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const line = await new Promise(resolve => {
  const reader = createInterface({ input: process.stdin })
  reader.once('line', value => { reader.close(); resolve(value) })
})
const c = JSON.parse(line)
const require = createRequire(import.meta.url)
const { _electron, chromium } = require(c.playwrightModule)
mkdirSync(c.artifacts, { recursive: true })
// Keep the real main/preload/React code. Only suppress OS visibility and keychain
// access, and observe real child lifetimes. No gateway method is stubbed.
const bootstrap = join(c.root, 'electron-smoke.cjs')
mkdirSync(join(c.root, 'userData'), { recursive: true })
writeFileSync(join(c.root, 'userData', 'locale-preference.json'), JSON.stringify({locale:'en'}))
writeFileSync(bootstrap, `
const electron = require('electron');
electron.app.setPath('userData', ${JSON.stringify(join(c.root, 'userData'))});
electron.app.setPath('sessionData', ${JSON.stringify(join(c.root, 'sessionData'))});
electron.safeStorage.isEncryptionAvailable = () => false;
electron.safeStorage.encryptString = electron.safeStorage.decryptString = () => { throw Error('KEYCHAIN_FORBIDDEN'); };
for (const method of ['show','showInactive','focus']) electron.BrowserWindow.prototype[method] = function() {};
global.__gatewaySmokeChildren = [];
const lifecycle = event => require('node:fs').appendFileSync(${JSON.stringify(join(c.artifacts,'quit-lifecycle.jsonl'))},JSON.stringify({event})+'\\n');
electron.app.on('before-quit',()=>lifecycle('before-quit-enter'));
electron.app.on('will-quit',()=>lifecycle('will-quit'));
process.on('exit',()=>lifecycle('process-exit'));
const cp = require('node:child_process'); const original = cp.spawn;
const originalSync = cp.spawnSync;
cp.spawnSync = function(command,args,options) {
 const targetIndex = Array.isArray(args) ? args.indexOf('/PID') : -1;
 const target = targetIndex >= 0 ? global.__gatewaySmokeChildren.find(item=>item.child.pid===Number(args[targetIndex+1])) : undefined;
 const role = target && ['server','adapters'].includes(target.args[0]) ? target.args[0] : 'other';
 lifecycle('spawnSync-enter:'+require('node:path').basename(String(command))+':role='+role);
 try { return originalSync.apply(this,arguments) } finally { lifecycle('spawnSync-returned') }
};
cp.spawn = function(command,args,options) {
 const child = original.apply(this,arguments);
 const originalKill = child.kill;
 child.kill = function(...killArgs) {
  lifecycle('child.kill-enter:'+require('node:path').basename(String(command)));
  try { return originalKill.apply(this,killArgs) } finally { lifecycle('child.kill-returned') }
 };
 global.__gatewaySmokeChildren.push({child,command:String(command),args:args||[]});
 return child;
};
require(${JSON.stringify(join(c.desktop, 'electron-dist/main.cjs'))});
for (const listener of electron.app.listeners('before-quit')) {
 electron.app.removeListener('before-quit',listener);
 electron.app.on('before-quit',function(...args){
  try { return listener.apply(this,args) }
  catch(error) { lifecycle('before-quit-threw:'+error.name+':destroyed='+String(error.message).includes('destroyed')); throw error }
 });
}
electron.app.on('before-quit',()=>lifecycle('before-quit-returned'));
`)
const result = { storageMode: 'memory-test-harness', submissions: 0 }
let app, browser, desktop, phone, phase = 'launch'
const h5 = { sentTypes:{}, receivedTypes:{}, errorCodes:{}, invalidFrames:0, connections:0, closes:0,
  inputFilled:false, sendReady:false, sendClicked:false, completeObserved:false, echoObserved:false }
const count = (counts, value) => { const key = typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : 'UNKNOWN'; counts[key]=(counts[key]||0)+1 }
const observeFrame = (direction, payload) => {
  try {
    const message = JSON.parse(String(payload))
    count(direction==='sent' ? h5.sentTypes : h5.receivedTypes, message.type)
    if (direction==='received' && (message.type==='error' || message.code || message.error?.code))
      count(h5.errorCodes, message.code ?? message.error?.code ?? 'UNSPECIFIED')
    return message
  } catch { h5.invalidFrames++; return {} }
}
const redact = value => String(value).replaceAll(c.accessKey,'[redacted]').replaceAll(c.password,'[redacted]').slice(0,1024)
let quitClientPid, closedEvent = false
const alive = pid => { try { process.kill(pid,0); return true } catch(error) { if(error.code==='ESRCH')return false; throw error } }
const progressTimer = setInterval(() => writeFileSync(join(c.artifacts,'progress.json'), JSON.stringify({phase,runRoot:c.root})),1000)
progressTimer.unref()
const until = async predicate => {
  const deadline = Date.now() + 30000
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error('TIMEOUT')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
try {
  app = await _electron.launch({ executablePath: join(c.desktop, 'node_modules/electron/dist/electron.exe'),
    args: [bootstrap], cwd: c.desktop, env: c.env, timeout: 45000 })
  app.process().stdout?.resume()
  app.process().stderr?.resume()
  app.on('close', () => {closedEvent = true})
  desktop = await app.firstWindow()
  desktop.setDefaultTimeout(30000)
  // Locale is seeded in isolated userData before main starts; do not reload a
  // window while its initial local-server bootstrap/navigation is in flight.
  phase = 'navigate-settings'
  await desktop.getByTestId('sidebar-settings-dock').getByRole('button').first().click()
  await desktop.getByRole('button', { name: /^(H5 Access|H5 接入)$/ }).click()
  const panel = desktop.getByRole('region', { name: 'Remote gateway', exact: true })
  phase = 'save-ui'
  await panel.getByLabel('Gateway URL', { exact: true }).fill(c.gateway)
  await panel.getByLabel('Access key', { exact: true }).fill(c.accessKey)
  await panel.getByRole('button', { name: 'Save gateway settings', exact: true }).click()
  await until(async () => await panel.getByLabel('Access key', { exact: true }).inputValue() === '')
  result.inputCleared = true
  const metadata = await desktop.evaluate(() => window.desktopHost.gateway.getConfig())
  result.ipcSecretFree = metadata.hasKey === true && !JSON.stringify(metadata).includes(c.accessKey) &&
    Object.keys(metadata).every(key => ['gatewayUrl','hasKey','credentialStorage','autoStart'].includes(key))
  phase = 'test-ui'
  await panel.getByRole('button', { name: 'Test connection', exact: true }).click()
  for (const label of ['Local service ready', 'Gateway connected', 'Key and protocol accepted']) {
    await until(async () => await panel.locator('dl div').filter({ has: desktop.getByText(label, { exact: true }) }).locator('dd').textContent() === 'Verified')
  }
  result.threeStages = true
  phase = 'start-ui'
  await panel.getByRole('button', { name: 'Start connection', exact: true }).click()
  await until(async () => await panel.getByRole('status').textContent() === 'Online')
  result.online = true
  const childInfo = await app.evaluate(() => global.__gatewaySmokeChildren.filter(item => /cc-haha-tunnel(?:\.exe)?$/.test(item.command))
    .map(item => ({ pid: item.child.pid, exited: item.child.exitCode !== null, args: item.args })))
  if (!childInfo.some(item => !item.exited) || JSON.stringify(childInfo).includes(c.accessKey)) throw Error('CLIENT_EVIDENCE')
  phase = 'h5-login'
  browser = await chromium.launch({ executablePath:c.edgePath, headless: true })
  const context = await browser.newContext()
  phone = await context.newPage()
  await phone.goto(c.gateway + '/_gateway/login')
  await phone.locator('[name=username]').fill(c.username)
  await phone.locator('[name=password]').fill(c.password)
  await phone.getByRole('button', { name: 'Sign in', exact: true }).click()
  await phone.waitForURL(c.gateway + '/_gateway/account')
  const devices = await (await context.request.get(c.gateway + '/_gateway/devices')).json()
  const device = devices.devices.find(item => item.online)
  if (!device) throw Error('DEVICE_OFFLINE')
  const select = await context.request.post(`${c.gateway}/_gateway/devices/${device.key_id}/select`, {
    headers: { Origin: c.gateway, 'X-CSRF-Token': devices.csrf_token }, data: { csrf_token: devices.csrf_token } })
  if (!select.ok()) throw Error('SELECT_FAILED')
  phase = 'forwarder-health'
  const health = await context.request.get(c.gateway + '/health')
  if (health.status() !== 200 || (await health.json()).status !== 'ok') throw Error('FORWARDER_HEALTH_FAILED')
  result.forwarderHealth = true
  const created = await context.request.post(c.gateway + '/api/sessions', {
    headers: { Origin: c.gateway }, data: { workDir: c.workDir, permissionMode: 'default' } })
  if (created.status() !== 201) throw Error('SESSION_FAILED')
  const { sessionId } = await created.json()
  let socketClosed = false, complete = false
  phone.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== `/ws/${sessionId}`) return
    h5.connections++
    socket.on('framesent', event => { if (observeFrame('sent',event.payload).type === 'user_message') result.submissions++ })
    socket.on('framereceived', event => { if (observeFrame('received',event.payload).type === 'message_complete') {complete = true; h5.completeObserved = true} })
    socket.on('close', () => { socketClosed = true; h5.closes++ })
  })
  await phone.evaluate(id => {
    localStorage.setItem('cc-haha-locale', 'en')
    localStorage.setItem('cc-haha-open-tabs', JSON.stringify({ openTabs: [{sessionId:id,title:'Desktop gateway smoke',type:'session'}],activeTabId:id }))
  }, sessionId)
  phase = 'h5-operation'
  await phone.goto(c.gateway + '/')
  result.sentinel = `stage4-desktop-${crypto.randomUUID()}`
  await phone.getByRole('textbox').last().fill(result.sentinel)
  h5.inputFilled = true
  // Mounted textbox alone is not proof that the session WebSocket is ready.
  // Wait on actual protocol/UI conditions, then exercise the real send button.
  const runButton = phone.getByRole('button', {name:'Run',exact:true})
  await until(async () => (h5.receivedTypes.connected ?? 0)>0 && await runButton.isEnabled())
  h5.sendReady = true
  await runButton.click()
  h5.sendClicked = true
  await until(() => complete)
  result.complete = true
  await phone.getByText(`Echo: ${result.sentinel}`, { exact: false }).first().waitFor()
  result.echoDOM = true
  h5.echoObserved = true
  await phone.screenshot({ path: join(c.artifacts, 'h5-echo.png'), fullPage: true })
  phase = 'stop-ui'
  await panel.getByRole('button', { name: 'Stop connection', exact: true }).click()
  await until(async () => await panel.getByRole('status').textContent() === 'Stopped')
  result.stopped = true
  await until(() => socketClosed)
  result.socketClosed = true
  await until(() => app.evaluate(() => global.__gatewaySmokeChildren
    .filter(item => /cc-haha-tunnel(?:\.exe)?$/.test(item.command))
    .every(item => item.child.exitCode !== null || item.child.signalCode !== null)))
  result.clientReaped = true
  result.hidden = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(window => !window.isVisible()))
  await desktop.screenshot({ path: join(c.artifacts, 'desktop-stopped.png'), fullPage: true })
  phase = 'restart-before-quit'
  await panel.getByRole('button', { name: 'Start connection', exact: true }).click()
  await until(async () => await panel.getByRole('status').textContent() === 'Online')
  quitClientPid = await app.evaluate(() => global.__gatewaySmokeChildren
    .filter(item => /cc-haha-tunnel(?:\.exe)?$/.test(item.command) && item.child.exitCode===null && item.child.signalCode===null).at(-1)?.child.pid)
  if (!quitClientPid || !alive(quitClientPid)) throw Error('QUIT_CLIENT_NOT_ACTIVE')
  result.activeBeforeQuit = true
} catch (error) {
  // No raw exception, argv, headers, credentials or Electron logs in artifacts.
  const message = String(error.message).split('\n')[0].replaceAll(c.accessKey,'[redacted]').replaceAll(c.password,'[redacted]')
  writeFileSync(join(c.artifacts, 'failure.json'), JSON.stringify({ phase, code: 'SMOKE_FAILED', message }))
  if (phase === 'h5-operation' && phone) {
    // Read only the isolated H5 test UI, never a login form or desktop key input.
    try {
      h5.dom = await Promise.race([phone.evaluate(() => {
        const boxes = [...document.querySelectorAll('textarea,input:not([type=password]),[role=textbox],[contenteditable=true]')]
        const box = boxes.at(-1)
        return { inputContent: box ? (box.value ?? box.textContent ?? '') : null,
          buttons: [...document.querySelectorAll('button')].map(button => ({
            label:button.getAttribute('aria-label') || button.getAttribute('title') || button.textContent || '',
            disabled:button.disabled, ariaDisabled:button.getAttribute('aria-disabled')
          })).filter(button => /^(Run|Stop|Send|运行|停止|发送)$/.test(button.label.trim())) }
      }),new Promise((_,reject)=>setTimeout(()=>reject(Error('DOM_TIMEOUT')),3000))])
      if (h5.dom.inputContent !== null) h5.dom.inputContent = redact(h5.dom.inputContent)
      h5.echoObserved = result.sentinel ? await phone.getByText(`Echo: ${result.sentinel}`,{exact:false}).count()>0 : false
    } catch { h5.domUnavailable = true }
    await phone.screenshot({path:join(c.artifacts,'h5-failure.png'),fullPage:true,timeout:3000})
      .catch(()=>{h5.screenshotUnavailable=true})
  }
  if (phase === 'navigate-settings' && desktop) {
    const navigation = await desktop.getByRole('button').allTextContents().catch(() => [])
    writeFileSync(join(c.artifacts,'navigation-failure.json'), JSON.stringify({buttons:navigation}))
    await desktop.screenshot({path:join(c.artifacts,'navigation-failure.png'),timeout:3000}).catch(() => {})
  }
  process.exitCode = 1
} finally {
  writeFileSync(join(c.artifacts,'h5-diagnostics.json'),JSON.stringify({phase,...h5},null,2))
  const cleanupFailures = []
  const cleanupFailure = code => { process.exitCode=1; cleanupFailures.push({phase,code}); writeFileSync(join(c.artifacts,'cleanup-failure.json'),JSON.stringify(cleanupFailures)) }
  try {
    phase = 'cleanup-browser'
    if (browser) await Promise.race([browser.close(), new Promise((_, reject) => setTimeout(() => reject(Error('BROWSER_CLEANUP_TIMEOUT')),10000))])
  } catch { cleanupFailure('BROWSER_CLOSE_FAILED') }
  finally {
    try {
      if (app) {
        phase = 'cleanup-electron'
        const child = app.process()
        await Promise.race([app.close(), new Promise((_,reject) => setTimeout(()=>reject(Error('ELECTRON_CLOSE_TIMEOUT')),10000))]).catch(()=>cleanupFailure('ELECTRON_CLOSE_FAILED'))
        const snapshot = {pid:child.pid, osAlive:alive(child.pid), exitCode:child.exitCode, signalCode:child.signalCode, closedEvent}
        writeFileSync(join(c.artifacts,'quit-observation.json'),JSON.stringify(snapshot))
        if (snapshot.osAlive) {
          cleanupFailure('ELECTRON_QUIT_TIMEOUT')
          const { execFileSync } = require('node:child_process')
          try {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide:true, stdio:'ignore', timeout:5000 })
          } finally {
            if (alive(child.pid)) child.kill('SIGKILL')
          }
        } else if (quitClientPid) {
          result.quitClientReaped = !alive(quitClientPid)
          if (!result.quitClientReaped) cleanupFailure('QUIT_CLIENT_LEAK')
        }
      }
    } catch { cleanupFailure('ELECTRON_CLEANUP_FAILED') }
    finally { clearInterval(progressTimer) }
  }
  writeFileSync(join(c.artifacts, 'evidence.json'), JSON.stringify(result, null, 2))
}
if (!process.exitCode) process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0))
else process.exit(1)
