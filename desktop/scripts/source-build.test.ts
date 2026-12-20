// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { ensureSourceBuild, sourceBuildJson, sourceBuildOutputs, sourceBuildState } from './source-build'
const temporary: string[] = []
afterEach(() => { for (const repo of temporary.splice(0)) rmSync(repo, { recursive: true, force: true }) })
function write(repo: string, file: string, value = 'fixture') {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
  writeFileSync(path.join(repo, file), value)
}
function fixture() {
  const repo = mkdtempSync(path.join(tmpdir(), 'source-build-fixture-'))
  temporary.push(repo)
  for (const name of ['src/entry.ts', 'runtime/win_helper.py', 'native/agent-desktop/crates/windows/src/input.rs']) write(repo, name, 'original')
  const calls: string[] = []
  const run = async (script: string) => {
    calls.push(script)
    if (script === 'build:electron') {
      const { required, roots } = sourceBuildOutputs()
      for (const filename of required) write(repo, filename, `compiled:${calls.length}`)
      for (const directory of roots.slice(required.length)) write(repo, `${directory}/fixture.bin`, 'compiled')
    }
  }
  return { repo, calls, run }
}
it('launch builds once, skips unchanged inputs, and manual force repeats all stages', async () => {
  const f = fixture(); expect(sourceBuildState(f.repo).fresh).toBe(false)
  await ensureSourceBuild(f.repo, { run: f.run }); expect(f.calls).toEqual(['build:sidecars', 'build', 'build:electron'])
  expect(sourceBuildState(f.repo).fresh).toBe(true)
  await ensureSourceBuild(f.repo, { run: f.run }); expect(f.calls).toHaveLength(3)
  await ensureSourceBuild(f.repo, { force: true, run: f.run }); expect(f.calls).toHaveLength(6)
})
it.each(['runtime/win_helper.py', 'native/agent-desktop/crates/windows/src/input.rs', 'src/entry.ts'])('detects %s changed with old timestamp', async file => {
  const f = fixture(); await ensureSourceBuild(f.repo, { run: f.run }); write(f.repo, file, 'changed')
  const old = new Date('2020-01-01'); utimesSync(path.join(f.repo, file), old, old)
  expect(sourceBuildState(f.repo).fresh).toBe(false)
  await ensureSourceBuild(f.repo, { run: f.run }); expect(f.calls).toHaveLength(6)
})
it('timestamp-only touches and private data do not trigger builds', async () => {
  const f = fixture(); await ensureSourceBuild(f.repo, { run: f.run })
  const now = new Date(); utimesSync(path.join(f.repo, 'src/entry.ts'), now, now); write(f.repo, '.cc-haha-audit/private.json')
  expect(sourceBuildState(f.repo).fresh).toBe(true)
})
it('detects source deletion and replaced or deleted output', async () => {
  const f = fixture(); await ensureSourceBuild(f.repo, { run: f.run }); unlinkSync(path.join(f.repo, 'runtime/win_helper.py'))
  expect(sourceBuildState(f.repo).fresh).toBe(false); await ensureSourceBuild(f.repo, { run: f.run })
  const binary = sourceBuildOutputs().required[0]!; write(f.repo, binary, 'old binary'); expect(sourceBuildState(f.repo).fresh).toBe(false)
  await ensureSourceBuild(f.repo, { run: f.run }); unlinkSync(path.join(f.repo, binary)); expect(sourceBuildState(f.repo).fresh).toBe(false)
})
it('failure does not overwrite a successful receipt and a later retry recovers', async () => {
  const f = fixture(); await ensureSourceBuild(f.repo, { run: f.run }); const receipt = path.join(f.repo, '.runtime/source-build.json')
  const before = readFileSync(receipt, 'utf8'); write(f.repo, 'src/entry.ts', 'next')
  await expect(ensureSourceBuild(f.repo, { run: async () => { throw Error('compiler rejected') } })).rejects.toThrow('compiler rejected')
  const events = readFileSync(path.join(f.repo, `.runtime/source-build-${process.pid}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(events).toContainEqual(expect.objectContaining({ stage: 'build:sidecars', status: 'failed', reason: 'command-failed' }))
  expect(JSON.stringify(events)).not.toContain('compiler rejected')
  expect(readFileSync(receipt, 'utf8')).toBe(before); expect(sourceBuildState(f.repo).fresh).toBe(false)
  await ensureSourceBuild(f.repo, { run: f.run }); expect(sourceBuildState(f.repo).fresh).toBe(true)
})
it('cannot certify sources edited during compilation', async () => {
  const f = fixture(); await expect(ensureSourceBuild(f.repo, {
    run: async script => {
      if (script === 'build') write(f.repo, 'src/entry.ts', 'edited during build'); await f.run(script)
    }
  })).rejects.toThrow('构建期间源码发生变化'); expect(sourceBuildState(f.repo).fresh).toBe(false)
})
it('reuses only runtime processes newer than the successful build', async () => {
  const f = fixture(); const built = await ensureSourceBuild(f.repo, { run: f.run }); const time = Date.parse(built.completedAt!)
  expect(sourceBuildState(f.repo, time - 1).fresh).toBe(false); expect(sourceBuildState(f.repo, time + 1).fresh).toBe(true)
})
it('refuses concurrent compilation', async () => {
  const f = fixture(); write(f.repo, '.runtime/source-build.lock', '{}')
  await expect(ensureSourceBuild(f.repo, { run: f.run })).rejects.toThrow('invalid-owner'); expect(f.calls).toEqual([])
  const events = readFileSync(path.join(f.repo, `.runtime/source-build-${process.pid}.jsonl`), 'utf8')
  expect(events).toContain('invalid-owner')
})
it('distinguishes a live lock owner from an invalid lock', async () => {
  const f = fixture(); write(f.repo, '.runtime/source-build.lock', JSON.stringify({ pid: process.pid }))
  await expect(ensureSourceBuild(f.repo, { run: f.run })).rejects.toThrow('owner-process-alive')
  expect(readFileSync(path.join(f.repo, `.runtime/source-build-${process.pid}.jsonl`), 'utf8')).toContain('owner-process-alive')
  expect(f.calls).toEqual([])
})
it('keeps installer routing and both source entrances explicit', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  expect(readFileSync(path.join(repo, '拉起源码版.bat'), 'utf8')).not.toContain('-BuildOnly')
  expect(readFileSync(path.join(repo, '构建源码版.bat'), 'utf8')).toContain('-BuildOnly')
  expect(readFileSync(path.join(repo, '打包安装版.bat'), 'utf8')).toContain('build.bat')
  expect(readFileSync(path.join(repo, 'build.bat'), 'utf8')).toContain('desktop\\scripts\\build-windows-x64.ps1')
  const launcher = readFileSync(path.join(repo, 'scripts/launch-deepseek-audit.ps1'), 'utf8')
  expect(launcher).toContain('--status --running-since'); expect(launcher).not.toContain('$sidecarSources'); expect(launcher).toContain('run source:build')
  expect(launcher).toContain('Stop-StaleCcHahaProcesses')
  expect(launcher).toContain("startup\\.bat|launch-deepseek-audit")
  expect(launcher).toContain('taskkill.exe /T /F /PID')
  expect(launcher).toContain('$protectedIds')
  expect(readFileSync(path.join(repo, 'desktop/scripts/electron-dev.ts'), 'utf8')).toContain('await ensureSourceBuild(')
})

it('does not reuse a running instance while another builder owns the output files', async () => {
  const f = fixture(); await ensureSourceBuild(f.repo, { run: f.run })
  write(f.repo, '.runtime/source-build.lock', JSON.stringify({ pid: process.pid + 1 }))
  expect(sourceBuildState(f.repo).fresh).toBe(false)
  expect(sourceBuildState(f.repo).buildLocked).toBe(true)
  write(f.repo, '.runtime/source-build.lock', '{')
  expect(sourceBuildState(f.repo).buildLocked).toBe(true)
})

it('recovers a lock only after its original builder has exited', async () => {
  const f = fixture()
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  expect(child.status).toBe(0)
  write(f.repo, '.runtime/source-build.lock', JSON.stringify({ pid: child.pid }))
  await ensureSourceBuild(f.repo, { run: f.run })
  expect(sourceBuildState(f.repo).fresh).toBe(true)
})

it('uses ASCII-safe machine JSON across Windows PowerShell code pages', () => {
  const state = { reason: '源码与上次成功构建不一致', path: 'G:/用户/源码', fresh: false }
  const wire = sourceBuildJson(state)
  expect(wire).toMatch(/^[\x00-\x7f]*$/)
  expect(JSON.parse(wire)).toEqual(state)
})
