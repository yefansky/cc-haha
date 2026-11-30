import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { api } from '../api/client'
// @ts-expect-error Test-only JavaScript bridge avoids typechecking the server in the desktop build.
import { DesktopUiPreferencesService } from '../test/folderPreferenceTestService.js'
import { createProjectFoldersStore, normalizeProjectFolderKey, PROJECT_FOLDERS_STORAGE_KEY } from './projectFoldersStore'

vi.mock('../../../src/server/services/persistentStorageMigrations', () => ({ ensurePersistentStorageUpgraded: async () => {} }))
vi.mock('../../../src/server/services/diagnosticsService', () => ({ diagnosticsService: {} }))
function memoryStorage() {
  const entries = new Map<string, string>()
  return { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value) } }
}

describe('projectFoldersStore', () => {
  let config: string
  let previous: string | undefined
  beforeEach(async () => {
    previous = process.env.CLAUDE_CONFIG_DIR
    config = await fs.mkdtemp(path.join(process.env.TEMP || 'G:/tmp', 'folder-store-test-'))
    process.env.CLAUDE_CONFIG_DIR = config
    const service = new DesktopUiPreferencesService()
    vi.spyOn(api, 'post').mockImplementation(async (_url, body) => ({ projectFolders: await service.updateProjectFolders(body as Record<string, unknown>) }) as never)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await fs.rm(config, { recursive: true, force: true })
  })
  it('migrates local project state, reloads from server and does not resurrect unpinned legacy data', async () => {
    const storage = memoryStorage()
    const original = JSON.stringify({ version: 1, projects: { 'C:/Project': { mountedRoots: [], pinnedFolders: [{ path: 'C:/Project/Private', label: 'Private' }], showHiddenFolders: true } } })
    storage.setItem(PROJECT_FOLDERS_STORAGE_KEY, original)
    const store = createProjectFoldersStore(storage)
    expect(await store.getState().initializeProject('C:/Project')).toBe(true)
    expect(store.getState().projects['c:/project']!.pinnedFolders).toHaveLength(1)
    expect(await store.getState().unpinFolder('C:/Project', 'C:/Project/Private')).toBe(true)
    const secondOrigin = createProjectFoldersStore(storage)
    expect(await secondOrigin.getState().initializeProject('C:/Project')).toBe(true)
    expect(secondOrigin.getState().projects['c:/project']!.pinnedFolders).toEqual([])
    expect(secondOrigin.getState().projects['c:/project']!.showHiddenFolders).toBe(true)
    expect(storage.getItem(PROJECT_FOLDERS_STORAGE_KEY)).toBe(original)
  })
  it('falls back to the current origin when the server preference write fails, then recovers on retry', async () => {
    const storage = memoryStorage()
    const original = JSON.stringify({ version: 1, projects: { '/repo': { mountedRoots: [], pinnedFolders: [{ path: '/repo/docs' }], showHiddenFolders: false } } })
    storage.setItem(PROJECT_FOLDERS_STORAGE_KEY, original)
    const store = createProjectFoldersStore(storage)
    vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
    expect(await store.getState().unpinFolder('/repo', '/repo/docs')).toBe(true)
    expect(store.getState().projects['/repo']!.pinnedFolders).toHaveLength(0)
    expect(storage.getItem(PROJECT_FOLDERS_STORAGE_KEY)).not.toBe(original)
    expect(await store.getState().initializeProject('/repo')).toBe(true)
    expect(store.getState().projects['/repo']!.pinnedFolders).toHaveLength(0)
  })
  it('keeps browsing with unavailable or corrupt legacy storage and rejects out-of-root pins', async () => {
    const unavailable = { getItem: () => { throw new Error('disabled') }, setItem: () => { throw new Error('disabled') } }
    const store = createProjectFoldersStore(unavailable)
    expect(await store.getState().addMountedRoot('C:/Project', 'D:/Docs')).toBe(true)
    expect(await store.getState().pinFolder('C:/Project', 'E:/Outside')).toBe(false)
    const corrupted = memoryStorage()
    corrupted.setItem(PROJECT_FOLDERS_STORAGE_KEY, '{bad json')
    expect(createProjectFoldersStore(corrupted).getState().projects).toEqual({})
  })

  it('serializes client operations and keeps project paths isolated', async () => {
    const store = createProjectFoldersStore(memoryStorage())
    await store.getState().initializeProject('C:/Project')
    const results = await Promise.all([
      store.getState().addMountedRoot('C:/Project', 'D:/Docs'),
      store.getState().setShowHiddenFolders('C:/Project', true),
      store.getState().initializeProject('C:/Other'),
    ])
    expect(results).toEqual([true, true, true])
    expect(store.getState().projects['c:/project']).toMatchObject({ mountedRoots: [{ path: 'D:/Docs' }], showHiddenFolders: true })
    expect(store.getState().projects['c:/other']!.mountedRoots).toEqual([])
    expect(normalizeProjectFolderKey('//Server/Share/A')).toBe('//server/share/a')
    expect(normalizeProjectFolderKey('C:/')).toBe('c:/')
    expect(normalizeProjectFolderKey('//server/share/../Other')).toBe('')
  })
})
