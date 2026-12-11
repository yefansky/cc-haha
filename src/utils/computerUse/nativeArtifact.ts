import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Locations come only from the running executable and this source module. */
export function nativeArtifactDirectory(moduleUrl: string, executable: string, bundled: boolean): string {
  const runtime = basename(executable).toLowerCase().replace(/\.exe$/, '')
  // Bun.compile can contain no embeddedFiles. Its virtual import.meta path is
  // never a product installation directory. Only a source runtime uses it.
  if (bundled || !['bun', 'node'].includes(runtime)) return dirname(executable)
  return join(dirname(fileURLToPath(moduleUrl)), '../../../desktop/src-tauri/binaries')
}

export async function resolveNativeArtifact(moduleUrl: string, executable: string, bundled: boolean): Promise<string> {
  const directory = nativeArtifactDirectory(moduleUrl, executable, bundled)
  const manifest = JSON.parse(await readFile(join(directory, 'agent-desktop-manifest.json'), 'utf8'))
  if (manifest.targetTriple !== 'x86_64-pc-windows-msvc' || manifest.commit !== '9eb9b296192fcb70bda25e918cd6dd66abfa3d0d') {
    throw new Error('Native desktop manifest does not match the supported build')
  }
  const binary = join(directory, 'agent-desktop.exe')
  const expected = manifest.sha256?.['agent-desktop.exe']
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)
    || createHash('sha256').update(await readFile(binary)).digest('hex') !== expected) {
    throw new Error('Native desktop executable does not match its build manifest')
  }
  return binary
}
