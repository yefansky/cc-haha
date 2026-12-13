import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativeArtifactDirectory, resolveNativeArtifact } from './nativeArtifact.js'
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cu-artifact-')); roots.push(root)
  const sourceUrl = pathToFileURL(join(root, 'src/utils/computerUse/nativeProductHost.ts')).href
  const stage = join(root, 'desktop/src-tauri/binaries'); await mkdir(stage, { recursive: true })
  const bytes = Buffer.from('owned helper fixture')
  const manifest = { targetTriple: 'x86_64-pc-windows-msvc', commit: '9eb9b296192fcb70bda25e918cd6dd66abfa3d0d', sha256: { 'agent-desktop.exe': createHash('sha256').update(bytes).digest('hex') } }
  await writeFile(join(stage, 'agent-desktop.exe'), bytes)
  await writeFile(join(stage, 'agent-desktop-manifest.json'), JSON.stringify(manifest))
  return { root, sourceUrl, stage, manifest }
}
test('source Bun CLI and compiled sidecar without embedded resources use their respective trusted locations', async () => {
  const f = await fixture()
  expect(await resolveNativeArtifact(f.sourceUrl, join(f.root, 'bun.exe'), false)).toBe(join(f.stage, 'agent-desktop.exe'))
  expect(await resolveNativeArtifact('file:///virtual/desktop/nativeProductHost.ts', join(f.stage, 'claude-sidecar.exe'), false)).toBe(join(f.stage, 'agent-desktop.exe'))
  expect(nativeArtifactDirectory(f.sourceUrl, join(f.stage, 'claude-sidecar.exe'), true)).toBe(f.stage)
})
test('installed helper path does not add manifest or binary hashing before every action', async () => {
  const f = await fixture(), installed = join(f.root, 'installation'); await mkdir(installed)
  const executable = join(installed, 'claude-sidecar.exe')
  // Missing or obsolete metadata is handled by build/install; invocation resolves its own executable.
  expect(await resolveNativeArtifact(f.sourceUrl, executable, false)).toBe(join(installed, 'agent-desktop.exe'))
  await writeFile(join(installed, 'agent-desktop-manifest.json'), JSON.stringify({ ...f.manifest, commit: 'old metadata' }))
  await writeFile(join(installed, 'agent-desktop.exe'), 'current executable')
  expect(await resolveNativeArtifact(f.sourceUrl, executable, false)).toBe(join(installed, 'agent-desktop.exe'))
})
