import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import jump from '../../../plugins/project-brain/find_brain_jump_target.cjs'
import search from '../../../plugins/project-brain/find_brain_search_hit.cjs'
import evidence from '../../../plugins/project-brain/session-evidence.cjs'

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

/** Only the session workspace may be used as the plugin's filesystem root. */
export async function handleProjectBrainPlugin(req: Request, workDir: string): Promise<Response> {
  if (req.method !== 'POST') return Response.json({ message: 'Method not allowed' }, { status: 405 })
  const input: unknown = await req.json().catch(() => null)
  if (!input || typeof input !== 'object') return Response.json({ message: 'Invalid request' }, { status: 400 })
  const request = input as Record<string, unknown>
  const root = await fs.realpath(workDir)
  const possibleBrain = path.basename(root) === '项目大脑' ? root : path.join(root, '项目大脑')
  try {
    const realBrain = await fs.realpath(possibleBrain)
    if (!inside(root, realBrain)) return Response.json({ message: 'Project brain is outside the workspace' }, { status: 403 })
  } catch {
    return Response.json({ message: 'Project brain not found in the workspace' }, { status: 404 })
  }
  const workspace = [root]
  const author = typeof request.author === 'string' ? request.author.slice(0, 128) : ''
  let result: { target_path?: string | null; hit_list?: Array<{ target_path: string }>; message: string }
  try {
    if (request.action === 'jump' && typeof request.kind === 'string' && ['personal', 'tasks', 'latest_task', 'current_task', 'meetings', 'latest_meeting', 'inbox', 'agents'].includes(request.kind)) {
      const messages = Array.isArray(request.messages) ? request.messages.filter((item): item is string => typeof item === 'string').slice(-30) : []
      const changed = Array.isArray(request.changedPaths) ? request.changedPaths.filter((item): item is string => typeof item === 'string').slice(0, 500) : []
      const promptPaths = evidence.extractSessionPaths(messages, root)
      result = jump.find_jump_target({ workspace_folder_list: workspace, author_key: author, jump_kind: request.kind, cc_haha_evidence: { prompt_paths: promptPaths, changed_paths: changed } })
    } else if (request.action === 'search' && typeof request.query === 'string' && Array.isArray(request.types) && typeof request.scope === 'string' && typeof request.match === 'string') {
      result = search.find_brain_search_hit_list({ workspace_folder_list: workspace, author_key: author || jump.resolve_author_for_workspace(root), query_text: request.query.slice(0, 512), type_code_list: request.types, scope_code: request.scope, match_code: request.match })
    } else return Response.json({ message: 'Invalid action' }, { status: 400 })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'BRAIN_LIMIT') {
      return Response.json({ message: '项目大脑搜索范围较大，已达到时间或文件数量上限。请缩小范围后重试。' }, { status: 429 })
    }
    throw error
  }
  // A directory symlink must never let a plugin return an unrelated filesystem path.
  const valid = async (target: string) => { try { return inside(root, await fs.realpath(target)) } catch { return false } }
  if (result.target_path && !await valid(result.target_path)) return Response.json({ message: 'Target is outside the workspace' }, { status: 403 })
  if (result.hit_list) {
    const checks = await Promise.all(result.hit_list.map((hit) => valid(hit.target_path)))
    result.hit_list = result.hit_list.filter((_, index) => checks[index])
  }
  return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
}
