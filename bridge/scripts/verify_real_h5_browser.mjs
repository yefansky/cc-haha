import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const line = await new Promise(resolveLine => {
  const reader = createInterface({ input: process.stdin })
  reader.once('line', value => { reader.close(); resolveLine(value) })
})
const config = JSON.parse(line)
const require = createRequire(import.meta.url)
const { chromium } = require(config.playwrightModule || 'playwright')
const browser = await chromium.launch({ headless: true,
  ...(config.edgePath ? { executablePath: config.edgePath } : { channel: 'msedge' }) })
const results = []
const wait = async predicate => {
  const deadline = Date.now() + 30000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('browser evidence timeout')
    await new Promise(r => setTimeout(r, 50))
  }
}
try {
  mkdirSync(config.artifacts, { recursive: true })
  if (config.diagnose || config.formOnly) {
    const probes = []
    for (const policy of config.formOnly ? ['original'] : ['original', 'same-origin']) {
      const context = await browser.newContext()
      const page = await context.newPage()
      try {
        if (policy !== 'original') await page.route('**/_gateway/login', async route => {
          if (route.request().method() !== 'GET') return route.continue()
          const response = await route.fetch()
          await route.fulfill({ response, headers: { ...response.headers(), 'referrer-policy': policy } })
        })
        const response = await page.goto(`${config.gateway}/_gateway/login`)
        const probe = { policy, servedPolicy: response.headers()['referrer-policy'] }
        await page.locator('[name=username]').fill(config.username)
        await page.locator('[name=password]').fill(config.password)
        const post = page.waitForRequest(r => r.method() === 'POST' && r.url() === `${config.gateway}/_gateway/login`)
        const reply = page.waitForResponse(r => r.request().method() === 'POST' && r.url() === `${config.gateway}/_gateway/login`)
        await page.getByRole('button', { name: 'Sign in' }).click()
        const request = await post
        const headers = await request.allHeaders()
        Object.assign(probe, { url: request.url(), origin: headers.origin ?? null, referer: headers.referer ?? null, status: (await reply).status() })
        if (config.formOnly) {
          await page.waitForURL(`${config.gateway}/_gateway/account`)
          probe.authenticatedDevicesStatus = (await context.request.get(`${config.gateway}/_gateway/devices`)).status()
          if (probe.servedPolicy !== 'same-origin' || probe.origin !== config.gateway ||
              probe.referer !== `${config.gateway}/_gateway/login` || probe.status !== 303 ||
              probe.authenticatedDevicesStatus !== 200) throw new Error('unaltered real form acceptance failed')
        }
        probes.push(probe)
      } finally { await context.close() }
    }
    writeFileSync(resolve(config.artifacts, config.formOnly ? 'form-acceptance.json' : 'form-diagnostics.json'), JSON.stringify(probes, null, 2))
    if (config.formOnly) console.log(JSON.stringify(probes))
  }
  for (const mode of config.formOnly ? [] : ['streaming', 'missed_complete']) {
    const context = await browser.newContext()
    const page = await context.newPage()
    const failures = []
    let evidence
    page.on('pageerror', error => console.error('PAGE_ERROR', error.message))
    page.on('requestfailed', request => {
      const failure = { path: new URL(request.url()).pathname, error: request.failure()?.errorText }
      failures.push(failure)
      console.error('REQUEST_FAILED', failure.path, failure.error)
    })
    try {
      await page.goto(`${config.gateway}/_gateway/login`)
      const csrf = await page.locator('[name=csrf_token]').inputValue()
      let login
      if (!config.diagnose) {
        await page.locator('[name=username]').fill(config.username)
        await page.locator('[name=password]').fill(config.password)
        const reply = page.waitForResponse(r => r.request().method() === 'POST' && r.url() === `${config.gateway}/_gateway/login`)
        await page.getByRole('button', { name: 'Sign in' }).click()
        login = await reply
      } else login = await context.request.post(`${config.gateway}/_gateway/login`, {
        headers: { Origin: config.gateway }, maxRedirects: 0,
        form: { username: config.username, password: config.password, csrf_token: csrf } })
      if (login.status() !== 303) throw new Error('real form login failed (API bootstrap is diagnostic-only)')
      const devices = await (await context.request.get(`${config.gateway}/_gateway/devices`)).json()
      const selected = await context.request.post(`${config.gateway}/_gateway/devices/${devices.devices[0].key_id}/select`, {
        headers: { Origin: config.gateway, 'X-CSRF-Token': devices.csrf_token }, data: { csrf_token: devices.csrf_token } })
      if (!selected.ok()) throw new Error('device selection failed')
      const created = await context.request.post(`${config.gateway}/api/sessions`, {
        headers: { Origin: config.gateway }, data: { workDir: config.workDir, permissionMode: 'default' } })
      if (created.status() !== 201) throw new Error('session creation failed')
      const { sessionId } = await created.json()
      const sentinel = `stage3-ui-${mode}-${crypto.randomUUID()}`
      evidence = { mode, sessionId, sentinel, sent: [], received: [], connections: 0, cut: false, idleDOM: false, echoDOM: false }
      await page.routeWebSocket(`**/ws/${sessionId}`, route => {
        const epoch = ++evidence.connections
        const server = route.connectToServer()
        route.onMessage(raw => {
          const message = JSON.parse(String(raw))
          evidence.sent.push({ epoch, ...message })
          server.send(raw)
        })
        server.onMessage(raw => {
          const message = JSON.parse(String(raw))
          const cut = !evidence.cut && (mode === 'streaming' ? message.type === 'content_start' : message.type === 'message_complete')
          if (cut) {
            evidence.cut = true
            if (mode === 'streaming') route.send(raw)
            route.close({ code: 1012, reason: 'temporary test interruption' })
            server.close()
            return
          }
          evidence.received.push({ epoch, ...message })
          route.send(raw)
        })
      })
      await page.evaluate(id => {
        localStorage.setItem('cc-haha-locale', 'en')
        localStorage.setItem('cc-haha-open-tabs', JSON.stringify({ openTabs: [{ sessionId: id, title: 'Temporary gateway test', type: 'session' }], activeTabId: id }))
        localStorage.removeItem('cc-haha-session-runtime')
      }, sessionId)
      await page.goto(config.gateway + '/')
      await page.getByRole('textbox').last().fill(sentinel)
      await page.getByRole('textbox').last().press('Enter')
      await wait(() => evidence.cut && evidence.connections >= 2 && evidence.sent.some(m => m.epoch >= 2 && m.type === 'sync_state'))
      await wait(() => mode === 'streaming'
        ? evidence.received.some(m => m.epoch >= 2 && m.type === 'message_complete')
        : evidence.received.some(m => m.epoch >= 2 && m.type === 'session_state' && m.turnState === 'idle'))
      await page.getByText(`Echo: ${sentinel}`, { exact: false }).first().waitFor()
      evidence.echoDOM = true
      await page.getByRole('button', { name: 'Run', exact: true }).waitFor()
      if (await page.getByRole('button', { name: 'Stop', exact: true }).count()) throw new Error('UI remained busy')
      evidence.idleDOM = true
      await page.screenshot({ path: resolve(config.artifacts, `${mode}.png`), fullPage: true })
      results.push(evidence)
    } catch (error) {
      writeFileSync(resolve(config.artifacts, `${mode}-failure.json`), JSON.stringify({ mode, failures, evidence, error: error.message }, null, 2))
      await page.screenshot({ path: resolve(config.artifacts, `${mode}-failure.png`), fullPage: true }).catch(() => {})
      throw error
    } finally { await context.close() }
  }
  if (!config.formOnly) {
    writeFileSync(resolve(config.artifacts, 'browser-evidence.json'), JSON.stringify(results, null, 2))
    console.log(JSON.stringify(results))
  }
} finally { await browser.close() }
