import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, type ViteDevServer } from 'vite'

export const DEFAULT_RENDERER_URL = 'http://127.0.0.1:1420'
export const LOCAL_NO_PROXY_ENTRIES = ['localhost', '127.0.0.1', '::1']
export const DEV_SUPERVISOR_URL_ENV = 'CC_HAHA_DEV_SUPERVISOR_URL'
export const DEV_SUPERVISOR_TOKEN_ENV = 'CC_HAHA_DEV_SUPERVISOR_TOKEN'

export type ElectronDevLifecycleEvent = 'ready' | 'restart' | 'quit'

export function createElectronDevSupervisor() {
  const token = randomUUID()
  const events: Array<{ sequence: number; event: ElectronDevLifecycleEvent }> = []
  const waiters = new Set<() => void>()
  let sequence = 0
  let server: HttpServer | null = null

  const publish = (event: ElectronDevLifecycleEvent) => {
    events.push({ sequence: ++sequence, event })
    for (const wake of waiters) wake()
  }

  return {
    async listen(): Promise<string> {
      server = createHttpServer((request, response) => {
        const event = request.url?.slice(1)
        if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}`) {
          response.writeHead(401).end()
          return
        }
        if (event !== 'ready' && event !== 'restart' && event !== 'quit') {
          response.writeHead(404).end()
          return
        }
        publish(event)
        response.writeHead(204).end()
      })
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject)
        server!.listen(0, '127.0.0.1', () => resolve())
      })
      const address = server.address() as AddressInfo
      return `http://127.0.0.1:${address.port}`
    },
    get token() {
      return token
    },
    eventsAfter(afterSequence: number) {
      return events.filter(item => item.sequence > afterSequence)
    },
    async waitForEvent(
      event: ElectronDevLifecycleEvent | readonly ElectronDevLifecycleEvent[],
      afterSequence: number,
      timeoutMs = 60_000,
    ) {
      const accepted = new Set(Array.isArray(event) ? event : [event])
      const findEvent = () => events.find(item => item.sequence > afterSequence && accepted.has(item.event))
      const existing = findEvent()
      if (existing) return existing

      return await new Promise<{ sequence: number; event: ElectronDevLifecycleEvent }>((resolve, reject) => {
        let timeout: ReturnType<typeof setTimeout>
        const wake = () => {
          const found = findEvent()
          if (!found) return
          clearTimeout(timeout)
          waiters.delete(wake)
          resolve(found)
        }
        timeout = setTimeout(() => {
          waiters.delete(wake)
          reject(new Error(`Timed out waiting for Electron dev lifecycle event: ${event}`))
        }, timeoutMs)
        waiters.add(wake)
        wake()
      })
    },
    async close() {
      if (!server) return
      await new Promise<void>(resolve => server!.close(() => resolve()))
      server = null
    },
  }
}

export async function waitForElectronDevLifecycle(
  supervisor: ReturnType<typeof createElectronDevSupervisor>,
  afterSequence = 0,
  onReplacementReady: () => void = () => {},
): Promise<boolean> {
  const restart = supervisor.eventsAfter(afterSequence).find(item => item.event === 'restart')
  if (!restart) return false

  let cursor = restart.sequence
  while (true) {
    const ready = await supervisor.waitForEvent('ready', cursor)
    cursor = ready.sequence
    onReplacementReady()
    const next = await supervisor.waitForEvent(['restart', 'quit'], cursor)
    cursor = next.sequence
    if (next.event === 'quit') return true
  }
}

export function mergeNoProxy(existing: string | undefined, required = LOCAL_NO_PROXY_ENTRIES) {
  const entries = new Set(
    (existing ?? '')
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean),
  )
  for (const entry of required) entries.add(entry)
  return Array.from(entries).join(',')
}

export function createElectronDevEnv(env: NodeJS.ProcessEnv = process.env) {
  const rendererUrl = env.ELECTRON_RENDERER_URL ?? DEFAULT_RENDERER_URL
  const noProxy = mergeNoProxy(env.NO_PROXY ?? env.no_proxy)
  return {
    ...env,
    ELECTRON_RENDERER_URL: rendererUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  }
}

export function resolveElectronExecutable(desktopRoot: string, platform = process.platform) {
  const candidates = platform === 'win32'
    ? [path.join(desktopRoot, 'node_modules', 'electron', 'dist', 'electron.exe')]
    : platform === 'darwin'
      ? [path.join(desktopRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')]
      : [path.join(desktopRoot, 'node_modules', 'electron', 'dist', 'electron')]

  const electronPath = candidates.find(candidate => existsSync(candidate))
  if (!electronPath) {
    throw new Error(`Electron executable not found under ${path.join(desktopRoot, 'node_modules', 'electron', 'dist')}. Run "cd desktop && bun install" first.`)
  }
  return electronPath
}

export function resolveSidecarExecutable(
  desktopRoot: string,
  platform = process.platform,
  arch = process.arch,
) {
  const triple = platform === 'win32'
    ? arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
    : platform === 'darwin'
      ? arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
      : arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu'
  return path.join(
    desktopRoot,
    'src-tauri',
    'binaries',
    `claude-sidecar-${triple}${platform === 'win32' ? '.exe' : ''}`,
  )
}

function latestSourceMtime(target: string): number {
  if (!existsSync(target)) return 0
  const stats = statSync(target)
  if (!stats.isDirectory()) return stats.mtimeMs
  let latest = 0
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.includes('.test.')) continue
    latest = Math.max(latest, latestSourceMtime(path.join(target, entry.name)))
  }
  return latest
}

export function isSidecarBuildStale(
  desktopRoot: string,
  platform = process.platform,
  arch = process.arch,
) {
  const executable = resolveSidecarExecutable(desktopRoot, platform, arch)
  if (!existsSync(executable)) return true
  const repoRoot = path.resolve(desktopRoot, '..')
  const sourceMtime = Math.max(
    latestSourceMtime(path.join(repoRoot, 'src')),
    latestSourceMtime(path.join(desktopRoot, 'sidecars')),
    latestSourceMtime(path.join(desktopRoot, 'scripts', 'build-sidecars.ts')),
    latestSourceMtime(path.join(repoRoot, 'package.json')),
    latestSourceMtime(path.join(desktopRoot, 'package.json')),
  )
  return sourceMtime > statSync(executable).mtimeMs
}

export function resolveSidecarBuildCommand(runtimeExecutable = process.execPath) {
  return {
    command: runtimeExecutable,
    args: ['run', 'build:sidecars'],
  }
}

async function ensureFreshSidecar(desktopRoot: string) {
  if (!isSidecarBuildStale(desktopRoot)) return
  console.log('[electron-dev] Server sources changed; rebuilding the development sidecar...')
  const buildCommand = resolveSidecarBuildCommand()
  const build = spawn(buildCommand.command, buildCommand.args, {
    cwd: desktopRoot,
    env: process.env,
    stdio: 'inherit',
    windowsHide: true,
  })
  const exitCode = await new Promise<number>((resolve, reject) => {
    build.once('error', reject)
    build.once('exit', code => resolve(code ?? 0))
  })
  if (exitCode !== 0) throw new Error(`Development sidecar build failed (exit ${exitCode})`)
}

export function rendererReadinessUrls(rendererUrl: string) {
  // Index HTML alone can answer 200 before the module graph is usable.
  // Probe the real bootstrap entry so Electron does not race a cold Vite transform.
  const base = rendererUrl.replace(/\/$/, '')
  return [`${base}/`, `${base}/src/main.tsx`]
}

async function waitForRenderer(rendererUrl: string) {
  const deadline = Date.now() + 60_000
  const startedAt = Date.now()
  const urls = rendererReadinessUrls(rendererUrl)
  console.log('[electron-dev] Waiting for the Vite renderer entry to become ready...')
  while (Date.now() < deadline) {
    try {
      const responses = await Promise.all(urls.map(url => fetch(url)))
      if (responses.every(response => response.ok)) {
        console.log(`[electron-dev] Renderer ready after ${Date.now() - startedAt}ms.`)
        return
      }
    } catch {
      // keep polling
    }
    await Bun.sleep(250)
  }
  throw new Error(`Timed out waiting for Vite renderer at ${urls.join(', ')}`)
}

async function startVite(desktopRoot: string) {
  // Force IPv4 loopback. Vite default host:false binds localhost, which on
  // Windows can be [::1]-only while Electron still fetches 127.0.0.1.
  const server = await createServer({
    root: desktopRoot,
    configFile: path.join(desktopRoot, 'vite.config.ts'),
    server: {
      host: '127.0.0.1',
      port: 1420,
      strictPort: true,
    },
  })
  await server.listen()
  server.printUrls()
  return server
}

async function closeVite(server: ViteDevServer) {
  await server.close().catch(() => undefined)
}

async function main() {
  const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const childEnv = createElectronDevEnv()
  const rendererUrl = childEnv.ELECTRON_RENDERER_URL
  process.env.NO_PROXY = childEnv.NO_PROXY
  process.env.no_proxy = childEnv.no_proxy

  await ensureFreshSidecar(desktopRoot)
  console.log('[electron-dev] Starting Vite development server...')
  const vite = await startVite(desktopRoot)
  const supervisor = createElectronDevSupervisor()
  const supervisorUrl = await supervisor.listen()
  childEnv[DEV_SUPERVISOR_URL_ENV] = supervisorUrl
  childEnv[DEV_SUPERVISOR_TOKEN_ENV] = supervisor.token

  async function stopVite() {
    await closeVite(vite)
    await supervisor.close()
  }

  process.on('SIGINT', () => {
    void stopVite().finally(() => process.exit(130))
  })
  process.on('SIGTERM', () => {
    void stopVite().finally(() => process.exit(143))
  })

  await waitForRenderer(rendererUrl)

  const electron = spawn(resolveElectronExecutable(desktopRoot), ['./electron-dist/main.cjs'], {
    cwd: desktopRoot,
    env: childEnv,
    stdio: 'inherit',
    // This is the interactive desktop app. SW_HIDE suppresses its first show()
    // on Windows even after the renderer has loaded successfully.
    windowsHide: false,
  })

  const exitCode = await new Promise<number>((resolve, reject) => {
    electron.once('error', reject)
    electron.once('exit', code => resolve(code ?? 0))
  })

  try {
    const restarted = await waitForElectronDevLifecycle(supervisor, 0, () => {
      console.log('[electron-dev] Restarted Electron window is ready.')
    })
    if (restarted) console.log('[electron-dev] Electron exited after the replacement window closed.')
    else console.log('[electron-dev] Electron exited normally.')
    await stopVite()
    process.exit(restarted ? 0 : exitCode)
  } finally {
    // process.exit above normally terminates here; this also covers startup errors.
    await stopVite()
  }
}

if (import.meta.main) {
  await main()
}
