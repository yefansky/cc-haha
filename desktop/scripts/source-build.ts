import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const sourceRoots = [
  'src', 'runtime', 'adapters', 'stubs', 'plugins', 'scripts',
  'native/agent-desktop/crates', 'native/agent-desktop/src',
  'native/agent-desktop/Cargo.toml', 'native/agent-desktop/Cargo.lock', 'native/agent-desktop/UPSTREAM.json',
  'native/agent-desktop/LICENSE', 'native/agent-desktop/NOTICE', 'native/agent-desktop/THIRD-PARTY-NOTICES', 'native/agent-desktop/PATCHES.md',
  'desktop/src', 'desktop/electron', 'desktop/sidecars', 'desktop/scripts', 'desktop/public', 'desktop/gateway-client',
  'desktop/index.html', 'desktop/vite.config.ts', 'desktop/tsconfig.json', 'desktop/electron/tsconfig.json',
  'package.json', 'bun.lock', 'bun.lockb', 'preload.ts', 'tsconfig.json',
  'desktop/package.json', 'desktop/bun.lock', 'desktop/bun.lockb',
]
const skippedDirectories = new Set(['node_modules', '.git', '.runtime', '__pycache__', 'target', 'dist', 'build', '.pytest_cache'])
const generatedPublicFiles = new Set(['desktop/public/changelog.json', 'desktop/public/CHANGELOG.md'])

type Receipt = {
  version: 1
  input: string
  outputs: Record<string, string>
  completedAt: string
}
export type SourceBuildState = {
  fresh: boolean
  buildLocked: boolean
  reason: string
  input: string
  completedAt: string | null
}

function digest(value: string | Buffer) { return createHash('sha256').update(value).digest('hex') }
function receiptPath(repo: string) { return path.join(repo, '.runtime', 'source-build.json') }

function filesUnder(repo: string, relative: string, source = false): string[] {
  const absolute = path.join(repo, relative)
  if (!existsSync(absolute)) return []
  const info = statSync(absolute)
  if (!info.isDirectory()) {
    if (source && (/(?:\.test\.|\.spec\.|\.pyc$|\.tsbuildinfo$)/.test(relative) || generatedPublicFiles.has(relative))) return []
    return [relative]
  }
  return readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    if (entry.isSymbolicLink() || (entry.isDirectory() && skippedDirectories.has(entry.name))) return []
    return filesUnder(repo, `${relative}/${entry.name}`, source)
  })
}

export function sourceFingerprint(repo: string): string {
  const hash = createHash('sha256').update(`source-build-v1:${process.platform}:${process.arch}:${process.versions.bun ?? ''}`)
  for (const root of sourceRoots) {
    hash.update(`\0root:${root}`)
    for (const filename of filesUnder(repo, root, true)) hash.update(`\0${filename}\0`).update(readFileSync(path.join(repo, filename)))
  }
  return hash.digest('hex')
}

export function sourceBuildOutputs(platform = process.platform, arch = process.arch) {
  const triple = platform === 'win32' ? `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`
    : platform === 'darwin' ? `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`
      : `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-gnu`
  const binaries = 'desktop/src-tauri/binaries'
  const required = [`${binaries}/claude-sidecar-${triple}${platform === 'win32' ? '.exe' : ''}`,
    'desktop/dist/index.html', 'desktop/electron-dist/main.cjs', 'desktop/electron-dist/preload.cjs',
    'desktop/electron-dist/pet-preload.cjs', 'desktop/electron-dist/preview-preload.cjs', 'desktop/src-tauri/resources/preview-agent.js']
  if (platform === 'win32' && arch === 'x64') required.push(`${binaries}/agent-desktop.exe`, `${binaries}/agent-desktop-manifest.json`)
  const roots = [...required, 'desktop/dist/assets', `${binaries}/agent-desktop-licenses`, `${binaries}/gateway-tunnel/${platform}-${arch}`]
  return { required, roots }
}

function outputFingerprint(repo: string): Record<string, string> {
  const { required, roots } = sourceBuildOutputs()
  for (const filename of required) {
    if (!existsSync(path.join(repo, filename)) || statSync(path.join(repo, filename)).size === 0) throw new Error(`Missing build output: ${filename}`)
  }
  // These directories must have files too; an executable alone is not a complete runtime.
  for (const root of roots.slice(required.length)) {
    if (root.endsWith('agent-desktop-licenses') && process.platform !== 'win32') continue
    if (filesUnder(repo, root).length === 0) throw new Error(`Missing build output directory: ${root}`)
  }
  return Object.fromEntries([...new Set(roots.flatMap(root => filesUnder(repo, root)))].sort().map(filename => [filename, digest(readFileSync(path.join(repo, filename)))]))
}

export function sourceBuildState(repo: string, runningSince?: number): SourceBuildState {
  const input = sourceFingerprint(repo)
  const stale = (reason: string, buildLocked = false): SourceBuildState => ({ fresh: false, buildLocked, reason, input, completedAt: null })
  const lock = path.join(path.dirname(receiptPath(repo)), 'source-build.lock')
  if (existsSync(lock)) {
    try {
      if (JSON.parse(readFileSync(lock, 'utf8')).pid !== process.pid) return stale('另一轮源码构建正在进行或锁状态未知', true)
    } catch { return stale('源码构建锁不可读取或格式无效', true) }
  }
  try {
    const receipt: Receipt = JSON.parse(readFileSync(receiptPath(repo), 'utf8'))
    if (receipt.version !== 1 || receipt.input !== input || !Number.isFinite(Date.parse(receipt.completedAt))) return stale('源码与上次成功构建不一致')
    if (JSON.stringify(receipt.outputs) !== JSON.stringify(outputFingerprint(repo))) return stale('构建产物缺失或被替换')
    if (runningSince !== undefined && (!Number.isFinite(runningSince) || runningSince < Date.parse(receipt.completedAt))) return stale('正在运行的进程早于本次构建')
    return { fresh: true, buildLocked: false, reason: '源码和产物均匹配', input, completedAt: receipt.completedAt }
  } catch { return stale('缺少有效构建记录或完整产物') }
}

/** Only cache/tool paths are returned; never serialize the caller's environment. */
export function sourceBuildEnvironment(repo: string): Record<string, string> {
  const cache = process.env.CC_HAHA_SOURCE_CACHE ?? path.join(path.parse(path.resolve(repo)).root, 'tmp', 'cc-haha-source', digest(path.resolve(repo)).slice(0, 12))
  const env: Record<string, string> = { CC_HAHA_SOURCE_CACHE: cache }
  for (const [key, folder] of Object.entries({
    TEMP: 'temp', TMP: 'temp', TMPDIR: 'temp', BUN_INSTALL_CACHE_DIR: 'bun-cache', npm_config_cache: 'npm-cache',
    ELECTRON_CACHE: 'electron-cache', electron_config_cache: 'electron-cache', ELECTRON_BUILDER_CACHE: 'electron-builder-cache', npm_config_devdir: 'node-gyp',
    PIP_CACHE_DIR: 'pip-cache', UV_CACHE_DIR: 'uv-cache', PYINSTALLER_CONFIG_DIR: 'pyinstaller-cache', CARGO_HOME: 'cargo', CARGO_TARGET_DIR: 'cargo-target'
  })) env[key] = path.join(cache, folder)
  const shared = path.join(path.parse(repo).root, 'tmp', 'cc-haha-cu-build-cache')
  if (existsSync(path.join(shared, 'cargo'))) env.CARGO_HOME = path.join(shared, 'cargo')
  if (existsSync(path.join(shared, 'port-target'))) env.CARGO_TARGET_DIR = path.join(shared, 'port-target')
  if (process.platform === 'win32' && process.env.USERPROFILE) {
    const tools = path.join(process.env.USERPROFILE, '.rustup', 'toolchains', 'stable-x86_64-pc-windows-msvc', 'bin')
    if (existsSync(path.join(tools, 'cargo.exe'))) {
      env.CC_HAHA_NATIVE_CARGO = path.join(tools, 'cargo.exe'); env.RUSTC = path.join(tools, 'rustc.exe'); env.RUSTDOC = path.join(tools, 'rustdoc.exe')
    }
  }
  return env
}

async function runBuild(script: string, repo: string, env: NodeJS.ProcessEnv) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['run', script], { cwd: path.join(repo, 'desktop'), env, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`源码构建失败：${script}，退出码 ${code}；没有启动旧版。`)))
  })
}

function acquireBuildLock(lock: string): number {
  try { return openSync(lock, 'wx') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const busy = (reason: string) => Object.assign(new Error(`源码构建锁不可用（${reason}）。请查看 ${lock}；不会同时编译或启动旧版。`), { code: reason })
  // Serialize orphan recovery too; a second recovery must not unlink a new owner.
  const recovery = `${lock}.recovery`
  let recoveryDescriptor: number
  try { recoveryDescriptor = openSync(recovery, 'wx') } catch { throw busy('recovery-lock-unavailable') }
  try {
    let owner: { pid?: number }
    try { owner = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: number } } catch { throw busy('lock-unreadable') }
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) throw busy('invalid-owner')
    try { process.kill(owner.pid!, 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw busy('owner-status-unverified')
      unlinkSync(lock)
      return openSync(lock, 'wx')
    }
    throw busy('owner-process-alive')
  } finally { closeSync(recoveryDescriptor); unlinkSync(recovery) }
}

export async function ensureSourceBuild(repo: string, options: { force?: boolean; run?: typeof runBuild } = {}) {
  const directory = path.dirname(receiptPath(repo)); mkdirSync(directory, { recursive: true })
  const lock = path.join(directory, 'source-build.lock')
  const logPath = path.join(directory, `source-build-${process.pid}.jsonl`)
  let logUnavailable = false
  const log = (stage: string, status: string, reason?: string) => {
    try { appendFileSync(logPath, JSON.stringify({ time: new Date().toISOString(), pid: process.pid, stage, status, ...(reason ? { reason } : {}) }) + '\n') } catch {
      if (!logUnavailable) console.error(`[source-build] 无法写入诊断日志: ${logPath}`)
      logUnavailable = true
    }
  }
  console.log(`[source-build] 诊断日志: ${logPath}`)
  log('lock', 'start')
  let descriptor: number
  try { descriptor = acquireBuildLock(lock); log('lock', 'acquired') } catch (error) {
    log('lock', 'failed', (error as NodeJS.ErrnoException).code ?? 'busy-or-unverified')
    throw error
  }
  try {
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    const state = sourceBuildState(repo)
    log('freshness', state.fresh ? 'fresh' : 'stale', state.reason)
    if (state.fresh && !options.force) { console.log('[source-build] 已是最新构建，跳过编译。'); return state }
    console.log(`[source-build] ${options.force ? '手动完整构建' : state.reason}；构建后台、界面和桌面入口。`)
    const env = { ...process.env, ...sourceBuildEnvironment(repo) }
    mkdirSync(env.TEMP!, { recursive: true })
    for (const script of ['build:sidecars', 'build', 'build:electron']) {
      log(script, 'start')
      try { await (options.run ?? runBuild)(script, repo, env); log(script, 'success') } catch (error) {
        log(script, 'failed', 'command-failed')
        throw error
      }
    }
    const input = sourceFingerprint(repo)
    if (input !== state.input) throw new Error('构建期间源码发生变化，未写入成功记录；请在编辑完成后重新构建。')
    const receipt: Receipt = { version: 1, input, outputs: outputFingerprint(repo), completedAt: new Date().toISOString() }
    const temporary = `${receiptPath(repo)}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(receipt, null, 2)); renameSync(temporary, receiptPath(repo))
    log('receipt', 'success')
    console.log('[source-build] 源码版完整构建完成。')
    return sourceBuildState(repo)
  } finally { closeSync(descriptor); unlinkSync(lock) }
}

/** Windows PowerShell 5 may decode native UTF-8 pipes using an ANSI code page. */
export function sourceBuildJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

if (import.meta.main) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  if (process.argv.includes('--environment')) console.log(sourceBuildJson(sourceBuildEnvironment(repo)))
  else if (process.argv.includes('--status')) {
    const index = process.argv.indexOf('--running-since')
    console.log(sourceBuildJson(sourceBuildState(repo, index >= 0 ? Date.parse(process.argv[index + 1]!) : undefined)))
  } else await ensureSourceBuild(repo, { force: process.argv.includes('--force') })
}
