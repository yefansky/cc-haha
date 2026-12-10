import { selectableUserMessagesFilter } from '../components/MessageSelector.js'
import type { Message } from '../types/message.js'

/** Reads the live transcript each time, rather than capturing a turn snapshot. */
export function createCurrentUserMessageIdGetter(readMessages: () => Message[]): () => string | undefined {
  return () => readMessages().findLast(selectableUserMessagesFilter)?.uuid
}
