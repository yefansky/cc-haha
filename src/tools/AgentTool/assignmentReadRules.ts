import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, normalize, parse, sep } from 'node:path'
import { isHumanTurn } from '../../utils/messagePredicates.js'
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
  const assignment = assignmentText(messages, hasWorktreeNotice)
  if (!assignment) return []
  const paths: string[] = []
  for (const [path, state] of cache.entries()) {
    if (!state.isPartialView) paths.push(path)
  }
  return delegatedReadRules(paths, assignment, parentMode)
}

function assignmentText(messages: Message[], hasWorktreeNotice: boolean): string {
  // Resumes prepend the old transcript. Only a fresh fork with an isolated
  // worktree appends an extra generated notice after the current directive.
  const message = messages.at(hasWorktreeNotice ? -2 : -1)
  if (message?.type !== 'user' || message.isMeta) return ''
  const content = message.message.content
  // Fork prompts also contain tool results, which must never grant access.
  return typeof content === 'string'
    ? content
    : content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

// Never infer consent from the generated assignment, a historical turn or a
// tool result. A directory grant still emits just one literal Edit rule.
export function assignmentWriteRules(
  parent: Message[], messages: Message[], parentMode: string, hasWorktreeNotice: boolean,
): string[] {
  if (parentMode !== 'bypassPermissions') return []
  const user = parent.findLast(m => isHumanTurn(m) && (typeof m.message.content === 'string' ||
    m.message.content.some(block => block.type !== 'tool_result')))
  if (user?.type !== 'user' || user.isCompactSummary || user.isVirtual || user.isVisibleInTranscriptOnly ||
      (user.origin && user.origin.kind !== 'human')) return []
  const content = user.message.content
  const first = typeof content === 'string' ? content : content.find(block => block.type === 'text')?.text
  const grant = first?.split(/\r?\n/, 1)[0]?.trim().match(/^授权子代理写入[：:]\s*(.+)$/)?.[1]
  const outputs = [...assignmentText(messages, hasWorktreeNotice).matchAll(/^输出文件[：:][ \t]*(.+)$/gm)]
  const output = outputs.length === 1 ? outputs[0]?.[1]?.trim() : undefined
  if (!grant || !output) return []
  for (const value of [grant, output]) {
    if (!isAbsolute(value) || /^[\\/]{2}/.test(value) || /[*?[\]()\r\n]/.test(value) ||
        value.split(/[\\/]/).includes('..') || value.replace(/^[a-z]:/i, '').includes(':')) return []
    if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value)) return []
    if (process.platform !== 'win32' && value.includes('\\')) return []
  }
  const file = normalize(output)
  const folder = dirname(file)
  if (folder === parse(file).root || file.endsWith(sep)) return []
  if (normalize(grant) !== file && normalize(grant) !== folder + sep) return []
  try {
    if (realpathSync.native(folder) !== folder) return []
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return []
  } catch { return [] }
  return ['Edit(/' + file.replaceAll('\\', '/').replace(/^([a-z]):\//i, '/$1/') + ')']
}
