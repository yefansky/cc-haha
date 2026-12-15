import type { Message } from '../../types/message.js'
import type { FileStateCache } from '../../utils/fileStateCache.js'
import { delegatedReadRules } from './subagentRouting.js'

export function assignmentReadRules(
  cache: FileStateCache,
  messages: Message[],
  parentMode: string,
  hasWorktreeNotice: boolean,
): string[] {
  if (parentMode !== 'bypassPermissions') return []
  // Resumes prepend the old transcript. Only a fresh fork with an isolated
  // worktree appends an extra generated notice after the current directive.
  const message = messages.at(hasWorktreeNotice ? -2 : -1)
  if (message?.type !== 'user' || message.isMeta) return []
  const content = message.message.content
  // Fork prompts also contain tool results, which must never grant access.
  const assignment = typeof content === 'string'
    ? content
    : content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  if (!assignment) return []
  const paths: string[] = []
  for (const [path, state] of cache.entries()) {
    if (!state.isPartialView) paths.push(path)
  }
  return delegatedReadRules(paths, assignment, parentMode)
}
