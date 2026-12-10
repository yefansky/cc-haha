import { expect, test } from 'bun:test'
import { createAssistantMessage, createUserMessage } from './messages.js'
import { createCurrentUserMessageIdGetter } from './currentUserMessageId.js'
import type { Message } from '../types/message.js'

test('REPL user-turn reader follows live transcript while excluding tool results and metadata', () => {
  let messages: Message[] = []
  const getCurrentUserMessageId = createCurrentUserMessageIdGetter(() => messages)
  expect(getCurrentUserMessageId()).toBeUndefined()
  const first = createUserMessage({ content: 'first turn' })
  messages = [first, createAssistantMessage({ content: 'reply' })]
  expect(getCurrentUserMessageId()).toBe(first.uuid)
  const second = createUserMessage({ content: 'second turn' })
  const toolResult = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'x', content: 'result' }] })
  messages = [...messages, second, toolResult, createUserMessage({ content: 'internal', isMeta: true })]
  expect(getCurrentUserMessageId()).toBe(second.uuid)
})
