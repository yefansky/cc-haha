import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createElectronDevSupervisor,
  waitForElectronDevLifecycle,
  createElectronDevEnv,
  DEFAULT_RENDERER_URL,
  isSidecarBuildStale,
  mergeNoProxy,
  rendererReadinessUrls,
  resolveSidecarBuildCommand,
  resolveElectronExecutable,
} from './electron-dev'

// resolveElectronExecutable 依赖 node_modules/electron/dist 真实存在,
// 但 bun 默认不执行 electron 的 postinstall 下载,dist 在本机/CI 经常缺席。
// 测试用自带夹具 desktopRoot,不依赖环境安装状态。
function createDesktopRootFixture(withExecutables = true) {
  const root = mkdtempSync(path.join(tmpdir(), 'cc-haha-dev-launcher-'))
  if (!withExecutables) return root
  const dist = path.join(root, 'node_modules', 'electron', 'dist')
  mkdirSync(path.join(dist, 'Electron.app', 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(path.join(dist, 'electron.exe'), '')
  writeFileSync(path.join(dist, 'electron'), '')
  writeFileSync(path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron'), '')
  return root
}

describe('desktop dev launcher environment', () => {
  it('keeps a restart lifecycle signal available until the replacement window is ready', async () => {
    const supervisor = createElectronDevSupervisor()
    try {
      const baseUrl = await supervisor.listen()
      const rejected = await fetch(`${baseUrl}/restart`, { method: 'POST' })
      expect(rejected.status).toBe(401)

      const headers = { authorization: `Bearer ${supervisor.token}` }
      const restartResponse = await fetch(`${baseUrl}/restart`, { method: 'POST', headers })
      expect(restartResponse.status).toBe(204)
      const restart = await supervisor.waitForEvent('restart', 0)

      const readyResponse = await fetch(`${baseUrl}/ready`, { method: 'POST', headers })
      expect(readyResponse.status).toBe(204)
      await expect(supervisor.waitForEvent('ready', restart.sequence)).resolves.toMatchObject({
        event: 'ready',
        sequence: restart.sequence + 1,
      })
    } finally {
      await supervisor.close()
    }
  })

  it('keeps the development lifecycle alive through replacement startup and closes after quit', async () => {
    const supervisor = createElectronDevSupervisor()
    try {
      const baseUrl = await supervisor.listen()
      const headers = { authorization: `Bearer ${supervisor.token}` }
      const readyCallbacks: number[] = []
      await fetch(`${baseUrl}/restart`, { method: 'POST', headers })
      const lifecycle = waitForElectronDevLifecycle(supervisor, 0, () => {
        readyCallbacks.push(readyCallbacks.length + 1)
      })
      await fetch(`${baseUrl}/ready`, { method: 'POST', headers })
      await fetch(`${baseUrl}/quit`, { method: 'POST', headers })

      await expect(lifecycle).resolves.toBe(true)
      expect(readyCallbacks).toEqual([1])
    } finally {
      await supervisor.close()
    }
  })

  it('uses 127.0.0.1 and bypasses proxies for local renderer startup', () => {
    const env = createElectronDevEnv({
      HTTPS_PROXY: 'http://proxy.example',
      NO_PROXY: 'example.com',
    })

    expect(env.ELECTRON_RENDERER_URL).toBe(DEFAULT_RENDERER_URL)
    expect(env.NO_PROXY).toBe('example.com,localhost,127.0.0.1,::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
  })

  it('preserves explicit renderer URL while adding missing local no_proxy entries', () => {
    const env = createElectronDevEnv({
      ELECTRON_RENDERER_URL: 'http://localhost:1777',
      no_proxy: 'localhost',
    })

    expect(env.ELECTRON_RENDERER_URL).toBe('http://localhost:1777')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(env.no_proxy).toBe(env.NO_PROXY)
  })

  it('deduplicates no_proxy entries', () => {
    expect(mergeNoProxy('localhost,127.0.0.1')).toBe('localhost,127.0.0.1,::1')
  })

  it('probes index and main.tsx before declaring the renderer ready', () => {
    expect(rendererReadinessUrls('http://127.0.0.1:1420')).toEqual([
      'http://127.0.0.1:1420/',
      'http://127.0.0.1:1420/src/main.tsx',
    ])
    expect(rendererReadinessUrls('http://127.0.0.1:1420/')).toEqual([
      'http://127.0.0.1:1420/',
      'http://127.0.0.1:1420/src/main.tsx',
    ])
  })


  it.each([
    ['win32', /electron\.exe$/],
    ['darwin', /Electron\.app[\\/]Contents[\\/]MacOS[\\/]Electron$/],
    ['linux', /dist[\\/]electron$/],
  ] as const)('resolves the %s Electron executable directly instead of shelling through bunx', (platform, pattern) => {
    expect(resolveElectronExecutable(createDesktopRootFixture(), platform)).toMatch(pattern)
  })

  it('throws an actionable error when the Electron executable is missing', () => {
    expect(() => resolveElectronExecutable(createDesktopRootFixture(false), 'linux')).toThrow(/Electron executable not found/)
  })

  it('reuses the absolute Bun runtime path when rebuilding the sidecar on Windows', () => {
    expect(resolveSidecarBuildCommand('C:\\tools\\bun\\bun.exe')).toEqual({
      command: 'C:\\tools\\bun\\bun.exe',
      args: ['run', 'build:sidecars'],
    })
  })

  it('rebuilds the development sidecar only when server sources are newer than the executable', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'cc-haha-sidecar-freshness-'))
    const desktopRoot = path.join(repoRoot, 'desktop')
    const source = path.join(repoRoot, 'src', 'server', 'services', 'workspaceService.ts')
    const binary = path.join(desktopRoot, 'src-tauri', 'binaries', 'claude-sidecar-x86_64-pc-windows-msvc.exe')
    mkdirSync(path.dirname(source), { recursive: true })
    mkdirSync(path.dirname(binary), { recursive: true })
    writeFileSync(source, 'export const version = 1')
    writeFileSync(binary, 'compiled')
    const older = new Date('2026-09-01T00:00:00Z')
    const newer = new Date('2026-09-02T00:00:00Z')

    utimesSync(source, older, older)
    utimesSync(binary, newer, newer)
    expect(isSidecarBuildStale(desktopRoot, 'win32', 'x64')).toBe(false)

    utimesSync(source, newer, newer)
    utimesSync(binary, older, older)
    expect(isSidecarBuildStale(desktopRoot, 'win32', 'x64')).toBe(true)
  })
})
