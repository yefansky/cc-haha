import { isAbsolute, resolve } from 'node:path'
import type { ToolUseContext } from '../Tool.js'
import { getOriginalCwd } from '../bootstrap/state.js'
import { fileHistoryEnabled, type FileHistoryState } from './fileHistory.js'

const failure = 'Background file checkpoint is no longer available for its originating turn; file was not written.'
export type BackgroundCheckpoint = { messageId: FileHistoryState['snapshots'][number]['messageId']; assertCurrent(): void; assertTracked(path: string): void; update: ToolUseContext['updateFileHistoryState'] }
export function captureBackgroundCheckpoint(context: ToolUseContext): BackgroundCheckpoint | undefined {
  if (!fileHistoryEnabled()) return undefined
  const original = context.getAppState().fileHistory
  const snapshot = original.snapshots.at(-1)
  const sequence = original.snapshotSequence
  const current = () => {
    const history = context.getAppState().fileHistory
    if (!snapshot || history.snapshotSequence !== sequence || history.snapshots.at(-1)?.messageId !== snapshot.messageId) throw new Error(failure)
    return history.snapshots.at(-1)!
  }
  const normalized = (path: string) => {
    const value = isAbsolute(path) ? resolve(path) : resolve(getOriginalCwd(), path)
    return process.platform === 'win32' ? value.toLowerCase() : value
  }
  return {
    messageId: snapshot?.messageId as BackgroundCheckpoint['messageId'],
    assertCurrent() { current() },
    assertTracked(path) {
      const target = normalized(path)
      if (!Object.entries(current().trackedFileBackups).some(([key, backup]) => backup && normalized(key) === target)) throw new Error(failure)
    },
    update(updater) {
      current()
      context.updateFileHistoryState(state => {
        if (state.snapshotSequence !== sequence || state.snapshots.at(-1)?.messageId !== snapshot?.messageId) return state
        return updater(state)
      })
    },
  }
}
