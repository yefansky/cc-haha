const { spawnSync } = require('node:child_process')
const { existsSync, readdirSync } = require('node:fs')
const path = require('node:path')

const SIDECAR_PATTERN = /^claude-sidecar-(?:x86_64|aarch64)-pc-windows-msvc\.exe$/
const MEDIUM_NO_WRITE_UP = /Mandatory Label\\Medium Mandatory Level:\(NW\)/i

function runIcacls(target, args) {
  const command = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'icacls.exe')
    : 'icacls.exe'
  const result = spawnSync(command, [target, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error || result.status !== 0) {
    throw new Error(
      `[after-pack] icacls failed for ${target}: ${result.error?.message ?? result.stderr ?? result.status}`,
    )
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

async function normalizeWindowsSidecarIntegrity(context) {
  if (context.electronPlatformName !== 'win32') return

  const binariesDir = path.join(
    context.appOutDir,
    'resources',
    'app.asar.unpacked',
    'src-tauri',
    'binaries',
  )
  if (!existsSync(binariesDir)) {
    throw new Error(`[after-pack] Windows sidecar directory missing: ${binariesDir}`)
  }

  const sidecars = readdirSync(binariesDir)
    .filter(name => SIDECAR_PATTERN.test(name))
    .map(name => path.join(binariesDir, name))
  if (sidecars.length === 0) {
    throw new Error(`[after-pack] No Windows sidecar found in ${binariesDir}`)
  }

  for (const sidecar of sidecars) {
    runIcacls(sidecar, ['/setintegritylevel', 'Medium'])
    const label = runIcacls(sidecar, [])
    if (!MEDIUM_NO_WRITE_UP.test(label)) {
      throw new Error(`[after-pack] Windows sidecar did not retain Medium/NoWriteUp: ${sidecar}`)
    }
    console.log(`[after-pack] set Windows sidecar integrity to Medium (NoWriteUp): ${sidecar}`)
  }
}

module.exports = normalizeWindowsSidecarIntegrity
module.exports.normalizeWindowsSidecarIntegrity = normalizeWindowsSidecarIntegrity
