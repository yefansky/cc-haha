import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchLegacyKeeper } from './legacyHelperKeeper.js'

async function fixture(run: (directory: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-keeper-'))
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]
  try { await run(directory, env) } finally { await rm(directory, { recursive: true, force: true }) }
}
const ready = `console.log(JSON.stringify({event:'ready',ok:true,owner:'own'}));`
const released = `console.log(JSON.stringify({event:'released',ok:true,owner:'own',legacyInput:{owner:'own',releaseConfirmed:true,keys:[],buttons:[]}}));`

describe('one-turn input keeper protocol without desktop access', () => {
  test('a fulfilled readiness promise cannot authorize input after owner crash', () => fixture(async (directory, env) => {
    const script = path.join(directory, 'crash.js')
    const failures: string[] = []
    await writeFile(script, `${ready}setTimeout(()=>process.exit(7),60)`)
    const keeper = launchLegacyKeeper({ executable: 'node', args: [script], cwd: directory, env, owner: 'own', onFailure: error => failures.push(error.message) })
    await keeper.ready; keeper.assertLive()
    await keeper.exited
    await keeper.ready // Historical acknowledgement remains fulfilled; live check must reject.
    let dispatched = 0
    expect(() => { keeper.assertLive(); dispatched++ }).toThrow('unexpectedly')
    expect(dispatched).toBe(0); expect(failures).toHaveLength(1)
    await expect(keeper.close()).rejects.toThrow('unexpectedly')
    expect(keeper.isClosed()).toBe(true)
  }))
  test('ready, explicit close, release receipt and actual exit; close is idempotent', () => fixture(async (directory, env) => {
    const script = path.join(directory, 'keeper.js')
    await writeFile(script, `${ready}process.stdin.resume();process.stdin.on('end',()=>{${released}})`)
    const keeper = launchLegacyKeeper({ executable: 'node', args: [script], cwd: directory, env, owner: 'own' })
    await keeper.ready; expect(keeper.isReady()).toBe(true)
    const closing = keeper.close(); expect(keeper.close()).toBe(closing)
    expect((await closing).releaseConfirmed).toBe(true); await keeper.exited; expect(keeper.isClosed()).toBe(true)
  }))
  test('a release receipt followed by abnormal exit is not confirmed cleanup', () => fixture(async (directory, env) => {
    const script = path.join(directory, 'abnormal-cleanup.js')
    await writeFile(script, `${ready}process.stdin.resume();process.stdin.on('end',()=>{${released}process.exitCode=7})`)
    const keeper = launchLegacyKeeper({ executable: 'node', args: [script], cwd: directory, env, owner: 'own' })
    await keeper.ready
    let error: unknown; try { await keeper.close() } catch (caught) { error = caught }; expect(String(error)).toContain('abnormally')
    expect(keeper.isClosed()).toBe(true)
  }))
  test('missing executable fails readiness and ends its lifetime', () => fixture(async (directory, env) => {
    const keeper = launchLegacyKeeper({ executable: path.join(directory, 'absent.exe'), args: [], cwd: directory, env, owner: 'own' })
    await expect(keeper.ready).rejects.toThrow(); await keeper.exited
    await expect(keeper.close()).rejects.toThrow(); expect(keeper.isClosed()).toBe(true)
  }))
  test('readiness timeout transfers EOF, and late ready never permits input', () => fixture(async (directory, env) => {
    const script = path.join(directory, 'late.js')
    await writeFile(script, `process.stdin.resume();process.stdin.on('end',()=>{${ready}${released}})`)
    const keeper = launchLegacyKeeper({ executable: 'node', args: [script], cwd: directory, env, owner: 'own', readyMs: 100 })
    await expect(keeper.ready).rejects.toThrow('readiness'); await keeper.exited
    expect(keeper.isReady()).toBe(false); await expect(keeper.close()).rejects.toThrow('readiness')
  }))
  test('exit without receipt and malformed receipt both fail closed', () => fixture(async (directory, env) => {
    for (const suffix of ['', `console.log(JSON.stringify({event:'released',ok:true,owner:'own',legacyInput:{owner:'own',releaseConfirmed:true}}));`]) {
      const script = path.join(directory, 'invalid.js')
      await writeFile(script, `${ready}process.stdin.resume();process.stdin.on('end',()=>{${suffix}})`)
      const keeper = launchLegacyKeeper({ executable: 'node', args: [script], cwd: directory, env, owner: 'own' })
      await keeper.ready; let failure: unknown; try { await keeper.close() } catch (error) { failure = error }; expect(failure).toBeInstanceOf(Error); await keeper.exited
    }
  }))
  test('release receipt without actual close is not accepted', () => fixture(async (directory, env) => {
    const script = path.join(directory, 'slow-exit.js')
    await writeFile(script, `${ready}process.stdin.resume();process.stdin.on('end',()=>{${released}setTimeout(()=>{},300)})`)
    const keeper = launchLegacyKeeper({ executable: 'node', args: [script], cwd: directory, env, owner: 'own', closeMs: 30 })
    await keeper.ready; await expect(keeper.close()).rejects.toThrow('exit or release'); expect(keeper.isClosed()).toBe(false)
    await keeper.exited
  }))
  test('host process exit closes its exclusive pipe and transfers cleanup', () => fixture(async (directory, env) => {
    const evidence = path.join(directory, 'eof.json'), childScript = path.join(directory, 'eof-child.js'), hostScript = path.join(directory, 'host.js')
    await writeFile(childScript, `process.stdin.resume();console.log('ready');process.stdin.on('end',()=>{require('fs').writeFileSync(${JSON.stringify(evidence)},JSON.stringify({eof:true}))})`)
    await writeFile(hostScript, `const child=require('child_process').spawn('node',[${JSON.stringify(childScript)}],{stdio:['pipe','pipe','ignore'],windowsHide:true,detached:true});child.stdout.once('data',()=>process.exit(0));`)
    const host = Bun.spawn([process.execPath, hostScript], { cwd: directory, env, stdout: 'ignore', stderr: 'pipe' })
    expect(await host.exited).toBe(0)
    let value = ''
    for (let index = 0; index < 100 && !value; index++) { value = await readFile(evidence, 'utf8').catch(() => ''); if (!value) await Bun.sleep(10) }
    expect(JSON.parse(value)).toEqual({ eof: true })
  }))
})
