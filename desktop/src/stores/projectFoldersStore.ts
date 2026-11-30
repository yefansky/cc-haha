import { create } from 'zustand'
import { api, getApiContextRevision } from '@/api/client'

export interface ProjectFolder {
  path: string
  label: string
}
export interface ProjectFolders {
  mountedRoots: ProjectFolder[]
  pinnedFolders: ProjectFolder[]
  showHiddenFolders: boolean
}
export const EMPTY_PROJECT_FOLDERS: ProjectFolders = { mountedRoots: [], pinnedFolders: [], showHiddenFolders: false }
export const PROJECT_FOLDERS_STORAGE_KEY = 'cc-haha-project-folders'
const LEGACY_STORAGE_KEY = 'cc-haha-workspace-mounted-roots'
type FolderStorage = Pick<Storage, 'getItem' | 'setItem'>
interface PersistedState {
  version: 1
  projects: Record<string, ProjectFolders>
  legacyClaimedBy?: string
}
interface ProjectFoldersStore extends PersistedState {
  initializeProject: (projectPath: string) => Promise<boolean>
  addMountedRoot: (projectPath: string, path: string) => Promise<boolean>
  removeMountedRoot: (projectPath: string, path: string) => Promise<boolean>
  pinFolder: (projectPath: string, path: string) => Promise<boolean>
  unpinFolder: (projectPath: string, path: string) => Promise<boolean>
  setShowHiddenFolders: (projectPath: string, show: boolean) => Promise<boolean>
}

function normalizeAbsolutePath(value: string): string {
  if (typeof value !== 'string' || /[\u0000-\u001f]/.test(value)) return ''
  const path = value.trim().replace(/\\/g, '/')
  const drive = /^[A-Za-z]:\//.test(path)
  const unc = path.startsWith('//')
  if (!drive && !path.startsWith('/')) return ''
  const parts = path.slice(drive ? 3 : unc ? 2 : 1).split('/').filter(Boolean)
  const minimum = unc ? 2 : 0
  if (unc && (parts.length < 2 || parts.slice(0, 2).some(part => part === '.' || part === '..' || part.includes(':')))) return ''
  const resolved: string[] = []
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..') {
      if (resolved.length <= minimum) return ''
      resolved.pop()
    } else {
      if ((drive || unc) && /[:*?"<>|]/.test(part)) return ''
      resolved.push(part)
    }
  }
  return `${drive ? path.slice(0, 3) : unc ? '//' : '/'}${resolved.join('/')}`
}

export function normalizeProjectFolderKey(path: string): string {
  const normalized = normalizeAbsolutePath(path)
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized
}

function folder(path: string): ProjectFolder {
  return { path, label: path.split('/').filter(Boolean).at(-1) ?? path }
}

function inside(path: string, root: string): boolean {
  const key = normalizeProjectFolderKey(path)
  const rootKey = normalizeProjectFolderKey(root)
  return !!key && !!rootKey && (key === rootKey || key.startsWith(`${rootKey.replace(/\/$/, '')}/`))
}

function readFolders(value: unknown): ProjectFolder[] {
  if (!Array.isArray(value)) return []
  const result: ProjectFolder[] = []
  for (const entry of value) {
    const path = normalizeAbsolutePath(typeof entry === 'string' ? entry : entry?.path)
    if (path && !result.some(item => normalizeProjectFolderKey(item.path) === normalizeProjectFolderKey(path))) {
      const label = typeof entry?.label === 'string' ? entry.label.trim() : ''
      result.push({ path, label: label || folder(path).label })
    }
  }
  return result
}

function defaultStorage(): FolderStorage | undefined {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage } catch { return undefined }
}

export function readProjectFoldersState(storage = defaultStorage()): PersistedState {
  const result: PersistedState = { version: 1, projects: {} }
  try {
    const saved = JSON.parse(storage?.getItem(PROJECT_FOLDERS_STORAGE_KEY) ?? 'null')
    if (saved?.version !== 1 || !saved.projects || typeof saved.projects !== 'object') return result
    if (typeof saved.legacyClaimedBy === 'string') result.legacyClaimedBy = saved.legacyClaimedBy
    for (const [rawKey, rawValue] of Object.entries(saved.projects)) {
      const key = normalizeProjectFolderKey(rawKey)
      if (!key || !rawValue || typeof rawValue !== 'object') continue
      const value = rawValue as Partial<ProjectFolders>
      const mountedRoots = readFolders(value.mountedRoots)
      result.projects[key] = {
        mountedRoots,
        pinnedFolders: readFolders(value.pinnedFolders).filter(item => inside(item.path, key) || mountedRoots.some(root => inside(item.path, root.path))),
        showHiddenFolders: value.showHiddenFolders === true,
      }
    }
  } catch { /* Corrupt or unavailable storage must not prevent browsing. */ }
  return result
}

export function createProjectFoldersStore(storage = defaultStorage()) {
  return create<ProjectFoldersStore>((set, get) => {
    // Serialize requests in this renderer; the server applies operations to its latest state.
    let queue: Promise<unknown> = Promise.resolve()
    const initialized = new Set<string>()
    const saveLocal = (state: PersistedState): boolean => {
      try {
        storage?.setItem(PROJECT_FOLDERS_STORAGE_KEY, JSON.stringify(state))
        set(state)
        return true
      } catch {
        return false
      }
    }
    // A development server or an externally managed config directory can be read-only.
    // Keep the old per-origin preference behavior as a fallback in that case, so a failed
    // server write never turns a previously working pin action into a silent data loss.
    const applyLocalFallback = (projectPath: string, action: string, extra: Record<string, unknown>): boolean => {
      const key = normalizeProjectFolderKey(projectPath)
      if (!key) return false
      const state = get()
      const legacy = extra.legacy && typeof extra.legacy === 'object' && !Array.isArray(extra.legacy)
        ? extra.legacy as Partial<ProjectFolders>
        : EMPTY_PROJECT_FOLDERS
      const existing = state.projects[key]
      const source = existing ?? (action === 'initialize' ? legacy : EMPTY_PROJECT_FOLDERS)
      const mountedRoots = readFolders(source.mountedRoots).filter(item => normalizeProjectFolderKey(item.path) !== key)
      let current: ProjectFolders = {
        mountedRoots,
        pinnedFolders: readFolders(source.pinnedFolders).filter(item => inside(item.path, key) || mountedRoots.some(root => inside(item.path, root.path))),
        showHiddenFolders: source.showHiddenFolders === true,
      }
      const itemPath = typeof extra.path === 'string' ? normalizeAbsolutePath(extra.path) : ''
      const itemKey = normalizeProjectFolderKey(itemPath)
      if (!['initialize', 'setShowHiddenFolders'].includes(action) && !itemKey) return false
      if (action === 'addMountedRoot') {
        if (itemKey === key || current.mountedRoots.some(root => normalizeProjectFolderKey(root.path) === itemKey)) return false
        current = { ...current, mountedRoots: [...current.mountedRoots, folder(itemPath)] }
      }
      if (action === 'removeMountedRoot') current = { ...current, mountedRoots: current.mountedRoots.filter(root => normalizeProjectFolderKey(root.path) !== itemKey), pinnedFolders: current.pinnedFolders.filter(item => !inside(item.path, itemPath)) }
      if (action === 'pinFolder') {
        if (!inside(itemPath, key) && !current.mountedRoots.some(root => inside(itemPath, root.path))) return false
        if (current.pinnedFolders.some(item => normalizeProjectFolderKey(item.path) === itemKey)) return false
        current = { ...current, pinnedFolders: [...current.pinnedFolders, folder(itemPath)] }
      }
      if (action === 'unpinFolder') {
        if (!current.pinnedFolders.some(item => normalizeProjectFolderKey(item.path) === itemKey)) return false
        current = { ...current, pinnedFolders: current.pinnedFolders.filter(item => normalizeProjectFolderKey(item.path) !== itemKey) }
      }
      if (action === 'setShowHiddenFolders') {
        if (typeof extra.show !== 'boolean') return false
        current = { ...current, showHiddenFolders: extra.show }
      }
      return saveLocal({ version: 1, projects: { ...state.projects, [key]: current }, legacyClaimedBy: state.legacyClaimedBy ?? key })
    }
    const perform = (projectPath: string, action: string, extra: Record<string, unknown> = {}) => {
      const key = normalizeProjectFolderKey(projectPath)
      if (!key) return Promise.resolve(false)
      const revision = getApiContextRevision()
      const run = async () => {
        if (revision !== getApiContextRevision()) return false
        try {
          const response = await api.post<{ projectFolders: Record<string, ProjectFolders> }>('/api/desktop-ui/preferences/project-folders', { projectPath, action, ...extra })
          if (revision !== getApiContextRevision()) return false
          if (JSON.stringify(get().projects) !== JSON.stringify(response.projectFolders)) set({ projects: response.projectFolders })
          return true
        } catch {
          return applyLocalFallback(projectPath, action, extra)
        }
      }
      const result = queue.then(run, run)
      queue = result
      return result
    }
    const ensure = (projectPath: string) => initialized.has(`${getApiContextRevision()}:${normalizeProjectFolderKey(projectPath)}`)
      ? Promise.resolve(true) : get().initializeProject(projectPath)
    return {
      ...readProjectFoldersState(storage),
      initializeProject: (projectPath) => {
        const key = normalizeProjectFolderKey(projectPath)
        if (!key) return Promise.resolve(false)
        const state = readProjectFoldersState(storage)
        const current = state.projects[key] ?? EMPTY_PROJECT_FOLDERS
        let legacy: ProjectFolder[] = []
        if (!state.legacyClaimedBy) {
          try { legacy = readFolders(JSON.parse(storage?.getItem(LEGACY_STORAGE_KEY) ?? '[]')) } catch { /* Preserve the source for recovery. */ }
        }
        return perform(projectPath, 'initialize', { legacy: current, legacyRoots: legacy, claimLegacy: true }).then(ok => {
          if (ok) initialized.add(`${getApiContextRevision()}:${key}`)
          return ok
        })
      },
      addMountedRoot: (projectPath, path) => ensure(projectPath).then(ok => ok ? perform(projectPath, 'addMountedRoot', { path }) : false),
      removeMountedRoot: (projectPath, path) => ensure(projectPath).then(ok => ok ? perform(projectPath, 'removeMountedRoot', { path }) : false),
      pinFolder: (projectPath, path) => ensure(projectPath).then(ok => ok ? perform(projectPath, 'pinFolder', { path }) : false),
      unpinFolder: (projectPath, path) => ensure(projectPath).then(ok => ok ? perform(projectPath, 'unpinFolder', { path }) : false),
      setShowHiddenFolders: (projectPath, show) => ensure(projectPath).then(ok => ok ? perform(projectPath, 'setShowHiddenFolders', { show }) : false),
    }
  })
}

export const useProjectFoldersStore = createProjectFoldersStore()
