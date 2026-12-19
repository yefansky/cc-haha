type Entry = {
  type?: string
  uuid?: string
  message?: { content?: unknown }
  taskNotification?: unknown
}

export const PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE = 'cc-haha-task-notification'

// Terminal events can arrive well after their originating turn. Use the
// tool call identity, never line order or the completion timestamp.
export function transcriptToolIds(entries: Iterable<Entry | null>, retained?: Set<string>): Set<string> {
  const ids = new Set<string>()
  for (const entry of entries) {
    if (entry?.type !== 'assistant' || (retained && entry.uuid && !retained.has(entry.uuid))) continue
    const content = entry.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'tool_use' && typeof block.id === 'string') ids.add(block.id)
    }
  }
  return ids
}

export function detachedTaskNotification(entry: Entry, toolIds: Set<string>): boolean {
  if (entry.type !== PERSISTED_TASK_NOTIFICATION_ENTRY_TYPE) return false
  const notification = entry.taskNotification
  if (!notification || typeof notification !== 'object' || !('toolUseId' in notification)) return false
  return typeof notification.toolUseId === 'string' && !toolIds.has(notification.toolUseId)
}
