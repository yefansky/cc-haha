import { afterEach, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { listExternalUIPlugins } from './uiPluginCatalog'
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }) })
test('discovers explicitly installed UI contributions and rejects path escapes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ui-plugins-')); roots.push(root)
  const plugin = path.join(root, 'example'); await fs.mkdir(plugin)
  await fs.writeFile(path.join(plugin, 'view.html'), '<button>Custom</button>')
  await fs.writeFile(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'example', name: 'Example', contributions: [
    { id: 'main', slot: 'navigator.panel', file: 'view.html', height: 180 },
    { id: 'escape', slot: 'navigator.toolbar', file: '../secret.html' },
  ] }))
  expect(await listExternalUIPlugins('')).toEqual([])
  const plugins = await listExternalUIPlugins(root)
  expect(plugins).toHaveLength(1)
  expect(plugins[0]?.contributions).toEqual([{ id: 'main', slot: 'navigator.panel', html: '<button>Custom</button>', height: 180 }])
})
