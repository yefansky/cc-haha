import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

// Both CLI bootstrap and Settings Setup use the same compile-time resources.
// @ts-ignore — Bun text import
import MAC_HELPER_CONTENT from '../../../runtime/mac_helper.py' with { type: 'text' }
// @ts-ignore — Bun text import
import WIN_HELPER_CONTENT from '../../../runtime/win_helper.py' with { type: 'text' }
// @ts-ignore — Bun text import
import REQUIREMENTS_DARWIN from '../../../runtime/requirements.txt' with { type: 'text' }
// @ts-ignore — Bun text import
import REQUIREMENTS_WIN32 from '../../../runtime/requirements-win.txt' with { type: 'text' }

export function getComputerUseRuntimeResources(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32'
    ? { helperFileName: 'win_helper.py', helper: WIN_HELPER_CONTENT, requirements: REQUIREMENTS_WIN32 }
    : { helperFileName: 'mac_helper.py', helper: MAC_HELPER_CONTENT, requirements: REQUIREMENTS_DARWIN }
}

async function syncResource(filename: string, content: string): Promise<void> {
  try { if (await readFile(filename, 'utf8') === content) return } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(content, 'utf8'); await file.sync() } finally { await file.close() }
    // Replacing a complete file preserves the old helper if writing fails.
    // Another same-version process may briefly be reading/replacing the Windows file.
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, filename); break } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        try { if (await readFile(filename, 'utf8') === content) return } catch { /* Preserve the rename failure if contention persists. */ }
        if (attempt >= 2) throw error
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
  } finally { await rm(temporary, { force: true }) }
}

const syncing = new Map<string, Promise<void>>()

/** Update only source resources. The venv and its requirements stamp belong to bootstrap/setup. */
export function syncComputerUseRuntimeFiles(runtimeRoot: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const key = `${path.resolve(runtimeRoot)}:${platform}`
  const existing = syncing.get(key)
  if (existing) return existing
  const operation = (async () => {
    const resources = getComputerUseRuntimeResources(platform)
    await mkdir(runtimeRoot, { recursive: true, mode: 0o700 })
    await syncResource(path.join(runtimeRoot, 'requirements.txt'), resources.requirements)
    await syncResource(path.join(runtimeRoot, resources.helperFileName), resources.helper)
  })()
  syncing.set(key, operation)
  void operation.finally(() => syncing.delete(key)).catch(() => {})
  return operation
}
