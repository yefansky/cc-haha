import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const AGENT_DESKTOP_UPSTREAM_COMMIT = '9eb9b296192fcb70bda25e918cd6dd66abfa3d0d'
export const AGENT_DESKTOP_LICENSE_FILES = [
  'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES', 'UPSTREAM.json', 'PATCHES.md',
] as const

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
// Offline builds require pre-fetched crates: cargo +stable fetch --locked
// --manifest-path native/agent-desktop/Cargo.toml --target x86_64-pc-windows-msvc.
// For local builds set CARGO_HOME, CARGO_TARGET_DIR and TEMP/TMP to the chosen
// task storage before fetching; leave the existing Rust toolchain configured.
// To avoid rustup proxy updates, a trusted caller may set CC_HAHA_NATIVE_CARGO
// to an absolute real cargo executable and both RUSTC/RUSTDOC to absolute tools.
type BuildProfile = 'debug' | 'release'
type CommandRunner = (args: string[], options: {
  cwd: string
  env: NodeJS.ProcessEnv
}) => Promise<void>

export function nativeAgentDesktopTarget(targetTriple: string): {
  platform: 'win32' | 'linux'
  binaries: string[]
  packages: string[]
} | null {
  if (['aarch64-apple-darwin', 'x86_64-apple-darwin'].includes(targetTriple)) return null
  if (/^(x86_64|aarch64)-pc-windows-msvc$/.test(targetTriple)) {
    return { platform: 'win32', binaries: ['agent-desktop.exe'], packages: ['agent-desktop'] }
  }
  if (/^(x86_64|aarch64)-unknown-linux-(gnu|musl)$/.test(targetTriple)) {
    return {
      platform: 'linux',
      binaries: ['agent-desktop', 'agent-desktop-linux-clipboard-owner'],
      packages: ['agent-desktop', 'agent-desktop-linux'],
    }
  }
  throw new Error(`[native-agent-desktop] Unsupported target triple: ${targetTriple}`)
}

async function runCommand(args: string[], options: {
  cwd: string
  env: NodeJS.ProcessEnv
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { ...options, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`[native-agent-desktop] cargo failed (${signal ?? code})`))
    })
  })
}

/** Normalize only our generated image; never relabel its parent or user data. */
export function normalizeNativeWindowsImage(
  executable: string,
  run: (command: string, args: string[]) => { status: number | null; error?: Error; stderr?: string } =
    (command, args) => spawnSync(command, args, { encoding: 'utf8', windowsHide: true }),
): void {
  const result = run('icacls', [executable, '/setintegritylevel', 'Medium'])
  if (result.error || result.status !== 0) {
    throw new Error(`Native desktop image integrity could not be set: ${result.error?.message ?? result.stderr ?? result.status}`)
  }
}

export async function stageNativeAgentDesktopLicenses(
  sourceRoot: string,
  binariesDir: string,
): Promise<void> {
  const destination = path.join(binariesDir, 'agent-desktop-licenses')
  await mkdir(destination, { recursive: true })
  await Promise.all(AGENT_DESKTOP_LICENSE_FILES.map(name =>
    copyFile(path.join(sourceRoot, name), path.join(destination, name)),
  ))
}

export async function buildNativeAgentDesktop({
  repoRoot = path.resolve(scriptDirectory, '../..'),
  binariesDir = path.join(repoRoot, 'desktop/src-tauri/binaries'),
  targetTriple,
  profile = 'release',
  env = process.env,
  run = runCommand,
}: {
  repoRoot?: string
  binariesDir?: string
  targetTriple: string
  profile?: BuildProfile
  env?: NodeJS.ProcessEnv
  run?: CommandRunner
}): Promise<string[]> {
  const target = nativeAgentDesktopTarget(targetTriple)
  if (!target) return []

  const sourceRoot = path.join(repoRoot, 'native/agent-desktop')
  const upstream = JSON.parse(await readFile(path.join(sourceRoot, 'UPSTREAM.json'), 'utf8')) as {
    commit?: string
    version?: string
  }
  if (upstream.commit !== AGENT_DESKTOP_UPSTREAM_COMMIT) {
    throw new Error('[native-agent-desktop] Vendored upstream commit does not match the build pin')
  }
  // This is a caller-declared repository revision, not a verified source tree.
  const sourceRevision = env.CC_HAHA_SOURCE_REVISION ?? null
  if (sourceRevision !== null && !/^[0-9a-f]{40}$/.test(sourceRevision)) {
    throw new Error('[native-agent-desktop] Invalid declared source revision')
  }
  // The caller controls CARGO_HOME/TEMP for offline cache placement and may
  // relocate all compiler outputs via CARGO_TARGET_DIR. Pre-fetch explicitly.
  const targetRoot = env.CARGO_TARGET_DIR ? path.resolve(env.CARGO_TARGET_DIR) : path.join(sourceRoot, 'target')
  const explicitCargo = env.CC_HAHA_NATIVE_CARGO
  if (explicitCargo !== undefined) {
    for (const [name, value] of [['CC_HAHA_NATIVE_CARGO', explicitCargo], ['RUSTC', env.RUSTC], ['RUSTDOC', env.RUSTDOC]] as const) {
      if (!value || !path.isAbsolute(value)) {
        throw new Error(`[native-agent-desktop] ${name} is required and must be an absolute tool path`)
      }
    }
  }
  const args = [
    ...(explicitCargo !== undefined ? [explicitCargo] : ['cargo', '+stable']),
    'build', '--locked', '--offline',
    '--manifest-path', path.join(sourceRoot, 'Cargo.toml'),
    '--target-dir', targetRoot, '--target', targetTriple,
  ]
  if (profile === 'release') args.push('--release')
  for (const packageName of target.packages) args.push('-p', packageName)
  for (const binary of target.binaries) args.push('--bin', binary.replace(/\.exe$/, ''))
  const buildOptions = { cwd: sourceRoot, env: { ...env, CARGO_NET_OFFLINE: 'true' } }
  try {
    await run(args, buildOptions)
  } catch (error) {
    // The daily source build is intentionally offline, but a fresh checkout or
    // a cleared G: cache can miss a locked crate. Repair that known failure
    // automatically, then retry the same locked offline build once. This keeps
    // the normal build deterministic while removing a manual Cargo step.
    console.warn('[native-agent-desktop] Offline Cargo cache is incomplete; fetching locked dependencies to the configured cache and retrying.')
    const fetchArgs = [
      ...(explicitCargo !== undefined ? [explicitCargo] : ['cargo', '+stable']),
      'fetch', '--locked', '--manifest-path', path.join(sourceRoot, 'Cargo.toml'), '--target', targetTriple,
    ]
    await run(fetchArgs, { cwd: sourceRoot, env: { ...env, CARGO_NET_OFFLINE: 'false' } })
    try {
      await run(args, buildOptions)
    } catch {
      throw error
    }
  }

  await mkdir(binariesDir, { recursive: true })
  const built = target.binaries.map(name => ({
    source: path.join(targetRoot, targetTriple, profile, name),
    destination: path.join(binariesDir, name),
  }))
  for (const binary of built) {
    if (!(await stat(binary.source)).isFile()) {
      throw new Error(`[native-agent-desktop] Missing executable: ${binary.source}`)
    }
    await copyFile(binary.source, binary.destination)
    await chmod(binary.destination, 0o755)
    // A copied image inherits the destination directory's Low mandatory label.
    // Windows can then lower the helper token, even when its host is Medium.
    // Match the existing sidecar image policy without changing any directory DACL.
    if (target.platform === 'win32' && process.platform === 'win32') normalizeNativeWindowsImage(binary.destination)
  }
  await stageNativeAgentDesktopLicenses(sourceRoot, binariesDir)
  const sha256 = Object.fromEntries(await Promise.all(built.map(async binary => [
    path.basename(binary.destination), createHash('sha256').update(await readFile(binary.destination)).digest('hex'),
  ])))
  await writeFile(path.join(binariesDir, 'agent-desktop-manifest.json'), `${JSON.stringify({
    commit: upstream.commit, sourceRevision, version: upstream.version, targetTriple, profile, sha256,
    binaries: target.binaries,
  }, null, 2)}\n`)
  console.log(`[native-agent-desktop] Staged ${target.binaries.join(', ')} for ${targetTriple}`)
  return built.map(binary => binary.destination)
}

/** Detect accidental executable/manifest mismatch, not malicious same-user edits or source integrity. */
export async function verifyNativeAgentDesktopStaging(binariesDir: string, expectedRevision: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(expectedRevision)) throw new Error('Invalid expected source revision')
  const info = JSON.parse(await readFile(path.join(binariesDir, 'agent-desktop-manifest.json'), 'utf8')) as {
    commit?: unknown; sourceRevision?: unknown; targetTriple?: unknown; sha256?: Record<string, unknown>
  }
  if (info.commit !== AGENT_DESKTOP_UPSTREAM_COMMIT || info.sourceRevision !== expectedRevision || info.targetTriple !== 'x86_64-pc-windows-msvc') {
    throw new Error('Native staging manifest source revision or target mismatch')
  }
  const expectedHash = info.sha256?.['agent-desktop.exe']
  if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash)) throw new Error('Native staging SHA-256 missing or invalid')
  const actualHash = createHash('sha256').update(await readFile(path.join(binariesDir, 'agent-desktop.exe'))).digest('hex')
  if (expectedHash !== actualHash) throw new Error('Native staging SHA-256 mismatch')
}

/** Clear only artifacts owned by this integration. */
export async function clearNativeComputerUseStaging(binariesDir: string): Promise<void> {
  for (const name of ['agent-desktop.exe', 'agent-desktop', 'agent-desktop-linux-clipboard-owner', 'agent-desktop-manifest.json', 'agent-desktop-licenses']) {
    await rm(path.join(binariesDir, name), { recursive: true, force: true })
  }
}

/** Stage this product's Windows x64 helper. */
export async function prepareNativeComputerUseForTarget(options: Parameters<typeof buildNativeAgentDesktop>[0]): Promise<string[]> {
  const repoRoot = options.repoRoot ?? path.resolve(scriptDirectory, '../..')
  const binariesDir = options.binariesDir ?? path.join(repoRoot, 'desktop/src-tauri/binaries')
  await clearNativeComputerUseStaging(binariesDir)
  if (options.targetTriple !== 'x86_64-pc-windows-msvc') return []
  try {
    return await buildNativeAgentDesktop({ ...options, repoRoot, binariesDir })
  } catch (error) {
    await clearNativeComputerUseStaging(binariesDir)
    throw error
  }
}

if (import.meta.main) {
  await clearNativeComputerUseStaging(path.resolve(scriptDirectory, '../src-tauri/binaries'))
  const args = process.argv.slice(2)
  const targetIndex = args.indexOf('--target-triple')
  const targetTriple = targetIndex >= 0 ? args[targetIndex + 1] : process.env.SIDECAR_TARGET_TRIPLE
  if (!targetTriple) throw new Error('[native-agent-desktop] Pass --target-triple or set SIDECAR_TARGET_TRIPLE')
  await prepareNativeComputerUseForTarget({ targetTriple, profile: args.includes('--debug') ? 'debug' : 'release' })
}
