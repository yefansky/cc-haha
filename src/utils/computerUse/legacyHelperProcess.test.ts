import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchLegacyHelper, LegacyHelperProcessError } from './legacyHelperProcess.js'

async function fixture(run: (directory: string, executable: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-helper-process-'))
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]
  try { await run(directory, process.execPath, env) } finally { await rm(directory, { recursive: true, force: true }) }
}

describe('legacy owned subprocess supervision without desktop input', () => {
  test('decodes fragmented Chinese stdout and waits for actual close', () => fixture(async (directory, executable, env) => {
    const script = path.join(directory, 'echo.js')
    await writeFile(script, `const bytes=Buffer.from(JSON.stringify({ok:true,result:'中文\\n下一行'}));process.stdout.write(bytes.subarray(0,22));setTimeout(()=>process.stdout.write(bytes.subarray(22)),5)`)
    const call = launchLegacyHelper({ executable, args: [script], cwd: directory, env, requestCancel() {} })
    const result = await call.result; await call.exited
    expect(result.code).toBe(0); expect(JSON.parse(result.stdout).result).toBe('中文\n下一行'); expect(result.cancelled).toBe(false)
  }))
  test('already-aborted and revoked preparation never start the owned executable', () => fixture(async (directory, executable, env) => {
    const output = path.join(directory, 'must-not-exist')
    const signal = new AbortController(); signal.abort()
    const call = launchLegacyHelper({ executable, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(output)},'bad')`], cwd: directory, env, signal: signal.signal, requestCancel() {} })
    await expect(call.result).rejects.toThrow('before dispatch'); await call.exited
    expect(await readFile(output).catch(() => undefined)).toBeUndefined()
    const revoked = launchLegacyHelper({ executable, args: [], cwd: directory, env, checkActive() { throw Error('revoked') }, requestCancel() {} })
    await expect(revoked.result).rejects.toThrow('revoked'); await revoked.exited
  }))
  test('cooperative cancellation writes a marker and collects release acknowledgement', () => fixture(async (directory, executable, env) => {
    const marker = path.join(directory, 'cancel'); const script = path.join(directory, 'cooperate.js')
    await writeFile(script, `const fs=require('fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(marker)})){clearInterval(timer);console.log(JSON.stringify({ok:false,legacyInput:{owner:'own',releaseConfirmed:true,keys:[],buttons:[]}}))}},5)`)
    const controller = new AbortController()
    const call = launchLegacyHelper({ executable, args: [script], cwd: directory, env, signal: controller.signal, cooperativeGraceMs: 1000, requestCancel() { writeFileSync(marker, 'stop') } })
    setTimeout(() => controller.abort(), 30)
    const result = await call.result; await call.exited
    expect(result.cancelled).toBe(true); expect(JSON.parse(result.stdout).legacyInput.releaseConfirmed).toBe(true)
  }))
  test('uncooperative timeout is bounded and still observes the owned child close', () => fixture(async (directory, executable, env) => {
    const call = launchLegacyHelper({ executable, args: ['-e', 'setInterval(()=>{},1000)'], cwd: directory, env, timeoutMs: 30, cooperativeGraceMs: 20, exitGraceMs: 2000, requestCancel() {} })
    const result = await call.result; await call.exited
    expect(result.timedOut).toBe(true); expect(result.spawned).toBe(true)
  }))
  test('large output stops once rather than accumulating without a bound', () => fixture(async (directory, executable, env) => {
    const call = launchLegacyHelper({ executable, args: ['-e', "process.stdout.write('x'.repeat(8192))"], cwd: directory, env, maxOutputBytes: 1024, cooperativeGraceMs: 20, requestCancel() {} })
    const result = await call.result; await call.exited
    expect(result.outputLimited).toBe(true); expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(1024)
  }))
  test('missing executable reports not-started with a completed lifetime', () => fixture(async (directory, _executable, env) => {
    const call = launchLegacyHelper({ executable: path.join(directory, 'missing.exe'), args: [], cwd: directory, env, requestCancel() {} })
    let error: unknown; try { await call.result } catch (caught) { error = caught }
    await call.exited; expect(error).toBeInstanceOf(LegacyHelperProcessError)
    expect((error as LegacyHelperProcessError).spawned).toBe(false)
  }))
})