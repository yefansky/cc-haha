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
  return join(directory, 'agent-desktop.exe')
}
