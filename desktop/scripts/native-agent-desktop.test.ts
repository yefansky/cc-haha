// @vitest-environment node

import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGENT_DESKTOP_LICENSE_FILES,
  AGENT_DESKTOP_UPSTREAM_COMMIT,
  buildNativeAgentDesktop,
  nativeAgentDesktopTarget,
  normalizeNativeWindowsImage,
  prepareNativeComputerUseForTarget,
  verifyNativeAgentDesktopStaging,
} from './native-agent-desktop'

const temporaryRoots: string[] = []
afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'native-agent-desktop-build-'))
  temporaryRoots.push(repoRoot)
  const sourceRoot = path.join(repoRoot, 'native/agent-desktop')
  const binariesDir = path.join(repoRoot, 'staged')
  await mkdir(sourceRoot, { recursive: true })
  await Promise.all(AGENT_DESKTOP_LICENSE_FILES.map(name =>
    writeFile(path.join(sourceRoot, name), name === 'UPSTREAM.json'
      ? JSON.stringify({ commit: AGENT_DESKTOP_UPSTREAM_COMMIT, version: '1.0.2' })
      : `license fixture ${name}\n`),
  ))
  return { repoRoot, sourceRoot, binariesDir }
}

describe('native agent-desktop sidecar build', () => {
  it('records binary SHA-256 and declared source revision and detects a changed executable', async () => {
    const paths = await fixture()
    const revision = 'a'.repeat(40)
    await buildNativeAgentDesktop({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', env: { CC_HAHA_SOURCE_REVISION: revision }, run: async () => {
      const output = path.join(paths.sourceRoot, 'target', 'x86_64-pc-windows-msvc', 'release')
      await mkdir(output, { recursive: true })
      await writeFile(path.join(output, 'agent-desktop.exe'), 'expected executable')
    } })
    const manifest = JSON.parse(await readFile(path.join(paths.binariesDir, 'agent-desktop-manifest.json'), 'utf8'))
    expect(manifest.commit).toBe(AGENT_DESKTOP_UPSTREAM_COMMIT)
    expect(manifest.sourceRevision).toBe(revision)
    expect(manifest.sha256['agent-desktop.exe']).toBe(createHash('sha256').update('expected executable').digest('hex'))
    await expect(verifyNativeAgentDesktopStaging(paths.binariesDir, revision)).resolves.toBeUndefined()
    await expect(verifyNativeAgentDesktopStaging(paths.binariesDir, 'b'.repeat(40))).rejects.toThrow('source revision')
    await writeFile(path.join(paths.binariesDir, 'agent-desktop.exe'), 'changed executable')
    await expect(verifyNativeAgentDesktopStaging(paths.binariesDir, revision)).rejects.toThrow('SHA-256')
  })

  it('rejects an invalid declared source revision before compiling', async () => {
    const paths = await fixture()
    await expect(buildNativeAgentDesktop({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', env: { CC_HAHA_SOURCE_REVISION: 'invalid' }, run: async () => { throw new Error('must not run') } })).rejects.toThrow('source revision')
  })

  it.skipIf(process.platform !== 'win32')('the CI hash check accepts matching files and rejects altered executable bytes', async () => {
    const paths = await fixture()
    const revision = 'a'.repeat(40)
    await buildNativeAgentDesktop({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', env: { CC_HAHA_SOURCE_REVISION: revision }, run: async () => {
      const output = path.join(paths.sourceRoot, 'target', 'x86_64-pc-windows-msvc', 'release')
      await mkdir(output, { recursive: true })
      await writeFile(path.join(output, 'agent-desktop.exe'), 'expected executable')
    } })
    const workflow = readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/release-windows-continuous.yml'), 'utf8')
    const checkLines = workflow.split(/\r?\n/).filter(line => line.includes('$expectedHash =') || line.includes("throw 'Native computer use SHA-256 mismatch'"))
    expect(checkLines).toHaveLength(2)
    const setup = "$info = Get-Content -Raw -LiteralPath (Join-Path $env:TEST_NATIVE_DIR 'agent-desktop-manifest.json') | ConvertFrom-Json; $exe = Join-Path $env:TEST_NATIVE_DIR 'agent-desktop.exe'; "
    const invoke = () => spawnSync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', setup + checkLines.join('; ')], { env: { ...process.env, TEST_NATIVE_DIR: paths.binariesDir }, encoding: 'utf8', windowsHide: true })
    const original = invoke()
    expect(original.status, original.stderr).toBe(0)
    await writeFile(path.join(paths.binariesDir, 'agent-desktop.exe'), 'tampered')
    const changed = invoke()
    expect(changed.status).not.toBe(0)
    expect(changed.stderr).toContain('SHA-256 mismatch')
  }, 30_000)
  it('clears stale native staging before sidecar prerequisites and uses the same wrapper in the CLI', () => {
    const sidecars = readFileSync(path.join(import.meta.dirname, 'build-sidecars.ts'), 'utf8')
    expect(sidecars.indexOf('await clearNativeComputerUseStaging(')).toBeGreaterThan(0)
    expect(sidecars.indexOf('await clearNativeComputerUseStaging(')).toBeLessThan(sidecars.indexOf('await prepareHeadlessCli('))
    expect(sidecars.indexOf('await clearNativeComputerUseStaging(')).toBeLessThan(sidecars.indexOf("await import('./build-gateway-tunnel')"))
    const script = readFileSync(path.join(import.meta.dirname, 'native-agent-desktop.ts'), 'utf8')
    expect(script.slice(script.indexOf('if (import.meta.main)'))).toContain('await prepareNativeComputerUseForTarget(')
  })

  it.skipIf(process.platform !== 'win32')('clears only native staging when the Windows entry fails its earliest prerequisite', async () => {
    const paths = await fixture()
    const scripts = path.join(paths.repoRoot, 'desktop/scripts')
    const staging = path.join(paths.repoRoot, 'desktop/src-tauri/binaries')
    await mkdir(scripts, { recursive: true })
    await mkdir(staging, { recursive: true })
    for (const name of ['build-windows-x64.ps1', 'native-build-prerequisites.ps1']) {
      await writeFile(path.join(scripts, name), readFileSync(path.join(import.meta.dirname, name)))
    }
    for (const name of ['agent-desktop.exe', 'agent-desktop-manifest.json', 'claude-sidecar-preserve.exe']) {
      await writeFile(path.join(staging, name), 'previous output')
    }
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(scripts, 'build-windows-x64.ps1')], {
      env: { ...process.env, CC_HAHA_NATIVE_CARGO: '' }, encoding: 'utf8', windowsHide: true,
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('CC_HAHA_NATIVE_CARGO')
    await expect(stat(path.join(staging, 'agent-desktop.exe'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(path.join(staging, 'agent-desktop-manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(staging, 'claude-sidecar-preserve.exe'), 'utf8')).toBe('previous output')
  })

  it.skipIf(process.platform !== 'win32')('diagnoses missing local toolchain paths without running the tools', async () => {
    const paths = await fixture()
    const toolPaths = Object.fromEntries(['CC_HAHA_NATIVE_CARGO', 'RUSTC', 'RUSTDOC'].map(k => [k, path.join(paths.repoRoot, `${k}.exe`)]))
    for (const file of Object.values(toolPaths)) await writeFile(file, '')
    const config = { ...process.env, ...toolPaths, CARGO_HOME: paths.repoRoot, CARGO_TARGET_DIR: paths.repoRoot, TEMP: paths.repoRoot, TMP: paths.repoRoot }
    const script = path.join(import.meta.dirname, 'native-build-prerequisites.ps1')
    const check = (env: NodeJS.ProcessEnv) => spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], { env, encoding: 'utf8', windowsHide: true })
    const configured = check(config)
    expect(configured.status, configured.stderr).toBe(0)
    for (const variable of ['CC_HAHA_NATIVE_CARGO', 'RUSTC', 'RUSTDOC', 'CARGO_HOME', 'CARGO_TARGET_DIR', 'TEMP', 'TMP']) {
      const result = check({ ...config, [variable]: '' })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(variable)
    }
    const result = check({ ...config, RUSTC: 'relative.exe' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('RUSTC')
  }, 30_000)
  it('uses explicitly bound absolute native compiler tools without rustup proxy switching', async () => {
    const paths = await fixture()
    const cargo = path.resolve(paths.repoRoot, 'tools', 'cargo.exe')
    const rustc = path.resolve(paths.repoRoot, 'tools', 'rustc.exe')
    const rustdoc = path.resolve(paths.repoRoot, 'tools', 'rustdoc.exe')
    await buildNativeAgentDesktop({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', env: { CC_HAHA_NATIVE_CARGO: cargo, RUSTC: rustc, RUSTDOC: rustdoc }, run: async (args, options) => {
      expect(args[0]).toBe(cargo)
      expect(args).not.toContain('+stable')
      expect(options.env.RUSTC).toBe(rustc)
      expect(options.env.RUSTDOC).toBe(rustdoc)
      const output = path.join(paths.sourceRoot, 'target', 'x86_64-pc-windows-msvc', 'release')
      await mkdir(output, { recursive: true })
      await writeFile(path.join(output, 'agent-desktop.exe'), 'fixture')
    } })
  })

  it('rejects relative native compiler overrides before starting a process', async () => {
    const paths = await fixture()
    const cargo = path.resolve(paths.repoRoot, 'cargo.exe')
    const rustc = path.resolve(paths.repoRoot, 'rustc.exe')
    const rustdoc = path.resolve(paths.repoRoot, 'rustdoc.exe')
    for (const env of [
      { CC_HAHA_NATIVE_CARGO: 'cargo.exe', RUSTC: rustc, RUSTDOC: rustdoc },
      { CC_HAHA_NATIVE_CARGO: cargo, RUSTC: 'rustc.exe', RUSTDOC: rustdoc },
      { CC_HAHA_NATIVE_CARGO: cargo, RUSTC: rustc, RUSTDOC: 'rustdoc.exe' },
      { CC_HAHA_NATIVE_CARGO: cargo, RUSTDOC: rustdoc },
      { CC_HAHA_NATIVE_CARGO: cargo, RUSTC: rustc },
      { CC_HAHA_NATIVE_CARGO: cargo },
    ]) {
      await expect(buildNativeAgentDesktop({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', env, run: async () => { throw new Error('must not execute') } })).rejects.toThrow('absolute')
    }
  })

  it('defaults to cargo plus stable when no explicit toolchain is configured', async () => {
    const paths = await fixture()
    await buildNativeAgentDesktop({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', env: {}, run: async args => {
      expect(args.slice(0, 3)).toEqual(['cargo', '+stable', 'build'])
      const output = path.join(paths.sourceRoot, 'target', 'x86_64-pc-windows-msvc', 'release')
      await mkdir(output, { recursive: true })
      await writeFile(path.join(output, 'agent-desktop.exe'), 'fixture')
    } })
  })
  it('builds only Windows x64 and uses the explicitly configured target directory', async () => {
    const paths = await fixture()
    const targetRoot = path.join(paths.repoRoot, 'cargo-target')
    const targetTriple = 'x86_64-pc-windows-msvc'
    await prepareNativeComputerUseForTarget({ ...paths, targetTriple, env: { CARGO_TARGET_DIR: targetRoot }, run: async args => {
      expect(args[args.indexOf('--target-dir') + 1]).toBe(targetRoot)
      const output = path.join(targetRoot, targetTriple, 'release')
      await mkdir(output, { recursive: true })
      await writeFile(path.join(output, 'agent-desktop.exe'), 'new')
    } })
    expect(await readFile(path.join(paths.binariesDir, 'agent-desktop.exe'), 'utf8')).toBe('new')
  })

  it('cleans only owned stale native artifacts for non-Windows-x64 targets', async () => {
    for (const targetTriple of ['x86_64-unknown-linux-gnu', 'aarch64-apple-darwin', 'aarch64-pc-windows-msvc']) {
      const paths = await fixture()
      await mkdir(path.join(paths.binariesDir, 'agent-desktop-licenses'), { recursive: true })
      for (const name of ['agent-desktop.exe', 'agent-desktop-manifest.json', 'claude-sidecar-test.exe']) {
        await writeFile(path.join(paths.binariesDir, name), 'old')
      }
      await prepareNativeComputerUseForTarget({ ...paths, targetTriple, run: async () => { throw new Error('must not build') } })
      await expect(stat(path.join(paths.binariesDir, 'agent-desktop.exe'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(path.join(paths.binariesDir, 'agent-desktop-licenses'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(path.join(paths.binariesDir, 'claude-sidecar-test.exe'), 'utf8')).toBe('old')
    }
  })

  it('removes stale native files before a failed build, preserving unrelated binaries', async () => {
    const paths = await fixture()
    await mkdir(paths.binariesDir, { recursive: true })
    await writeFile(path.join(paths.binariesDir, 'agent-desktop.exe'), 'stale')
    await writeFile(path.join(paths.binariesDir, 'agent-desktop-manifest.json'), 'stale')
    await writeFile(path.join(paths.binariesDir, 'claude-sidecar-test.exe'), 'preserved')
    await expect(prepareNativeComputerUseForTarget({ ...paths, targetTriple: 'x86_64-pc-windows-msvc', run: async () => { throw new Error('offline dependency missing') } })).rejects.toThrow('offline dependency missing')
    await expect(stat(path.join(paths.binariesDir, 'agent-desktop.exe'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(path.join(paths.binariesDir, 'agent-desktop-manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(paths.binariesDir, 'claude-sidecar-test.exe'), 'utf8')).toBe('preserved')
  })
  it('stages the Linux CLI, clipboard owner and notices from a locked offline build', async () => {
    const paths = await fixture()
    const targetTriple = 'aarch64-unknown-linux-gnu'
    let command: string[] = []
    await buildNativeAgentDesktop({
      ...paths,
      targetTriple,
      env: { CARGO_NET_OFFLINE: 'false' },
      run: async (args, options) => {
        command = args
        expect(options.cwd).toBe(paths.sourceRoot)
        expect(options.env.CARGO_NET_OFFLINE).toBe('true')
        const output = path.join(paths.sourceRoot, 'target', targetTriple, 'release')
        await mkdir(output, { recursive: true })
        await writeFile(path.join(output, 'agent-desktop'), 'fixture-cli')
        await writeFile(path.join(output, 'agent-desktop-linux-clipboard-owner'), 'fixture-owner')
      },
    })
    expect(command).toContain('--locked')
    expect(command).toContain('--offline')
    expect(command[command.indexOf('--target-dir') + 1]).toBe(path.join(paths.sourceRoot, 'target'))
    expect(command.filter((_, index) => command[index - 1] === '--bin')).toEqual([
      'agent-desktop', 'agent-desktop-linux-clipboard-owner',
    ])
    expect(await readFile(path.join(paths.binariesDir, 'agent-desktop-linux-clipboard-owner'), 'utf8')).toBe('fixture-owner')
    if (process.platform !== 'win32') {
      expect((await stat(path.join(paths.binariesDir, 'agent-desktop'))).mode & 0o111).toBe(0o111)
    }
    for (const notice of AGENT_DESKTOP_LICENSE_FILES) {
      expect(await readFile(path.join(paths.binariesDir, 'agent-desktop-licenses', notice), 'utf8'))
        .toBe(await readFile(path.join(paths.sourceRoot, notice), 'utf8'))
    }
    const manifest = JSON.parse(await readFile(path.join(paths.binariesDir, 'agent-desktop-manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ targetTriple, commit: AGENT_DESKTOP_UPSTREAM_COMMIT, profile: 'release' })
  })

  it('keeps the Windows executable name and selects only the CLI package', async () => {
    const paths = await fixture()
    const targetTriple = 'x86_64-pc-windows-msvc'
    const result = await buildNativeAgentDesktop({
      ...paths, targetTriple, profile: 'debug', env: {},
      run: async args => {
        expect(args.filter((_, index) => args[index - 1] === '-p')).toEqual(['agent-desktop'])
        expect(args).not.toContain('--release')
        const output = path.join(paths.sourceRoot, 'target', targetTriple, 'debug')
        await mkdir(output, { recursive: true })
        await writeFile(path.join(output, 'agent-desktop.exe'), 'fixture-windows-cli')
      },
    })
    expect(result).toEqual([path.join(paths.binariesDir, 'agent-desktop.exe')])
  })

  it('preserves the macOS helper route without reading vendor state or running cargo', async () => {
    const result = await buildNativeAgentDesktop({
      repoRoot: '/unused', targetTriple: 'aarch64-apple-darwin',
      run: async () => { throw new Error('macOS must keep the Swift helper') },
    })
    expect(result).toEqual([])
  })

  it('refuses a mismatched source pin before executing the compiler', async () => {
    const paths = await fixture()
    await writeFile(path.join(paths.sourceRoot, 'UPSTREAM.json'), JSON.stringify({ commit: 'different' }))
    await expect(buildNativeAgentDesktop({
      ...paths, targetTriple: 'x86_64-unknown-linux-gnu',
      run: async () => { throw new Error('must not compile a different upstream revision') },
    })).rejects.toThrow('does not match the build pin')
  })

  it('surfaces a failed offline build without staging executables', async () => {
    const paths = await fixture()
    await expect(buildNativeAgentDesktop({
      ...paths, targetTriple: 'aarch64-pc-windows-msvc',
      run: async () => { throw new Error('offline dependency missing') },
    })).rejects.toThrow('offline dependency missing')
    await expect(stat(paths.binariesDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fetches locked crates once and retries when the offline cache is incomplete', async () => {
    const paths = await fixture()
    const targetTriple = 'aarch64-unknown-linux-gnu'
    const calls: string[][] = []
    let buildAttempts = 0
    await buildNativeAgentDesktop({
      ...paths,
      targetTriple,
      run: async (args) => {
        calls.push(args)
        if (args[0] === 'cargo' && args.includes('build')) {
          if (buildAttempts++ === 0) throw new Error('no matching package named libc found')
          const output = path.join(paths.sourceRoot, 'target', targetTriple, 'release')
          await mkdir(output, { recursive: true })
          await writeFile(path.join(output, 'agent-desktop'), 'fixture-cli')
          await writeFile(path.join(output, 'agent-desktop-linux-clipboard-owner'), 'fixture-owner')
        }
      },
    })
    expect(calls[0]).toContain('--offline')
    expect(calls[1]).toContain('fetch')
    expect(calls[1]).not.toContain('--offline')
    expect(calls[2]).toContain('--offline')
  })

  it('refuses unsupported targets instead of retaining a different platform binary', () => {
    expect(() => nativeAgentDesktopTarget('x86_64-unknown-freebsd')).toThrow('Unsupported target triple')
  })
})

describe('generated native image integrity', () => {
  it('targets one generated executable without changing directory ACLs recursively', () => {
    const calls: Array<{ command: string; args: string[] }> = []
    const filename = path.resolve('fixture/binaries/agent-desktop.exe')
    normalizeNativeWindowsImage(filename, (command, args) => { calls.push({ command, args }); return { status: 0 } })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('icacls')
    expect(calls[0]?.args[0]).toBe(filename)
    expect(calls[0]?.args).not.toContain('/T')
    expect(calls[0]?.args).not.toContain('/grant')
    expect(calls[0]?.args).toContain('/setintegritylevel')
    expect(calls[0]?.args).toContain('Medium')
  })
  it('fails the build rather than staging an image with unconfirmed integrity', () => {
    expect(() => normalizeNativeWindowsImage(path.resolve('agent-desktop.exe'), () => ({ status: 1, stderr: 'access denied' }))).toThrow('could not be set')
  })
})
