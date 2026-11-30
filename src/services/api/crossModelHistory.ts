import type { AssistantMessage, UserMessage } from '../../types/message.js'

/** Remove model-bound opaque reasoning only from the request copy when its
 * producing model is known to differ. Tool calls, results and text stay intact. */
export function prepareHistoryForModel(
  messages: (UserMessage | AssistantMessage)[],
  targetModel: string,
  normalizeModel: (model: string) => string,
  options: { preserveReasoning?: boolean } = {},
): (UserMessage | AssistantMessage)[] {
  const target = normalizeModel(targetModel)
  // Gemini 2.5/3 thought signatures are part of the stateless tool-call
  // protocol. Dropping them makes the next function-call turn invalid.
  if (options.preserveReasoning || /(^|[/:_-])gemini(?:[/:_-]|$)/i.test(target)) {
    return messages
  }
  return messages.flatMap(message => {
    if (message.type !== 'assistant') return [message]
    const source = message.message.model
    if (typeof source !== 'string' || !source || normalizeModel(source) === target) return [message]
    const content = message.message.content
    if (!Array.isArray(content)) return [message]
    const kept = content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking')
    if (kept.length === content.length) return [message]
    // Preserve the turn boundary for providers requiring alternating roles.
    if (kept.length === 0) kept.push({ type: 'text', text: '[Previous model reasoning omitted after model switch]', citations: [] })
    return [{ ...message, message: { ...message.message, content: kept } }]
  })
}
