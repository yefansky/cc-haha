import * as fs from 'node:fs/promises'
import * as path from 'node:path'

export type ExternalUIPlugin = {
  id: string
  name: string
  contributions: Array<{ id: string; slot: 'navigator.toolbar' | 'navigator.panel'; html: string; height: number }>
}

/** Load only explicitly configured plugins, never scripts from an opened repository. */
export async function listExternalUIPlugins(directory = process.env.CC_HAHA_UI_PLUGINS_DIR): Promise<ExternalUIPlugin[]> {
  if (!directory) return []
  let root: string
  try { root = await fs.realpath(directory) } catch { return [] }
  const directories = (await fs.readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).slice(0, 100)
  const result: ExternalUIPlugin[] = []
  for (const entry of directories) {
    try {
      const base = await fs.realpath(path.join(root, entry.name))
      if (path.dirname(base) !== root) continue
      const manifestPath = await fs.realpath(path.join(base, 'plugin.json'))
      if (path.dirname(manifestPath) !== base) continue
      if ((await fs.stat(manifestPath)).size > 32768) continue
      const raw = await fs.readFile(manifestPath, 'utf8')
      const data: unknown = JSON.parse(raw)
      if (!data || typeof data !== 'object') continue
      const manifest = data as Record<string, unknown>
      if (typeof manifest.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(manifest.id) || manifest.id === 'project-brain') continue
      if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 128 || !Array.isArray(manifest.contributions)) continue
      const contributions: ExternalUIPlugin['contributions'] = []
      for (const value of manifest.contributions.slice(0, 10)) {
        if (!value || typeof value !== 'object') continue
        const contribution = value as Record<string, unknown>
        if (typeof contribution.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(contribution.id)) continue
        if (contribution.slot !== 'navigator.toolbar' && contribution.slot !== 'navigator.panel') continue
        if (typeof contribution.file !== 'string' || path.basename(contribution.file) !== contribution.file || !contribution.file.endsWith('.html')) continue
        const file = await fs.realpath(path.join(base, contribution.file))
        if (path.dirname(file) !== base || (await fs.stat(file)).size > 262144) continue
        const html = await fs.readFile(file, 'utf8')
        const height = typeof contribution.height === 'number' && Number.isFinite(contribution.height) ? Math.max(24, Math.min(600, contribution.height)) : contribution.slot === 'navigator.toolbar' ? 36 : 160
        contributions.push({ id: contribution.id, slot: contribution.slot, html, height })
      }
      if (contributions.length && !result.some((plugin) => plugin.id === manifest.id)) result.push({ id: manifest.id, name: manifest.name, contributions })
    } catch { /* Invalid packages are skipped without affecting the host. */ }
  }
  return result
}

export async function handleUIPluginCatalog(req: Request): Promise<Response> {
  if (req.method !== 'GET') return Response.json({ message: 'Method not allowed' }, { status: 405 })
  return Response.json({ plugins: await listExternalUIPlugins() }, { headers: { 'Cache-Control': 'no-store' } })
}
