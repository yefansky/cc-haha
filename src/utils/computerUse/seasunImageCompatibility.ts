import type { AnthropicContentBlock, AnthropicMessage, AnthropicRequest } from '../../server/proxy/transform/types.js'

/** The verified Seasun model ignores images nested in Computer Use tool results. */
export function prepareSeasunComputerUseImages(
  request: AnthropicRequest,
  presetId: string | undefined,
  endpoint: string,
): AnthropicRequest {
  if (presetId !== 'seasun' || request.model !== 'deepseek-v4.1-flash-1017'
    || endpoint !== 'https://aihub.seasungame.com/aidirect/v1/messages') return request

  const computerUseIds = new Set<string>()
  const messages: AnthropicMessage[] = []
  let pendingImages: AnthropicMessage[] = []
  let changed = false
  const flushImages = () => {
    messages.push(...pendingImages)
    pendingImages = []
  }

  for (const message of request.messages) {
    if (message.role === 'assistant') {
      // A parallel tool round may return results in several consecutive user
      // messages. Keep every result before the separate image turns.
      flushImages()
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === 'tool_use' && block.name.startsWith('mcp__computer-use__')) {
            computerUseIds.add(block.id)
          }
        }
      }
      messages.push(message)
      continue
    }
    if (!Array.isArray(message.content)) {
      messages.push(message)
      continue
    }

    let messageChanged = false
    const content = message.content.map(block => {
      if (block.type !== 'tool_result' || !computerUseIds.has(block.tool_use_id)
        || !Array.isArray(block.content)) return block
      const images = block.content.filter(part => part.type === 'image')
      if (images.length === 0) return block

      messageChanged = true
      const remaining = block.content.filter(part => part.type !== 'image')
      for (const [index, image] of images.entries()) {
        pendingImages.push({
          role: 'user',
          content: [
            { type: 'text', text: `Computer Use image ${index + 1} for tool_use_id ${JSON.stringify(block.tool_use_id)}.` },
            image,
          ],
        })
      }
      const resultContent: AnthropicContentBlock[] = remaining.length > 0 ? remaining : [{
        type: 'text', text: 'Computer Use returned an image; see the following user image message.',
      }]
      return { ...block, content: resultContent }
    })
    if (messageChanged) {
      changed = true
      messages.push({ ...message, content })
    } else {
      messages.push(message)
    }
  }
  flushImages()
  return changed ? { ...request, messages } : request
}
