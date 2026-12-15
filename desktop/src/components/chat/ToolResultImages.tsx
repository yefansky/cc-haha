import { AsyncHistoryImage } from './AsyncHistoryImage'

type ImageSource = {
  type?: string
  media_type?: string
  data?: string
  sessionId?: string
  messageId?: string
  locator?: string
}

type ImageBlock = {
  type?: string
  source?: ImageSource
}

function collectImageBlocks(content: unknown, out: ImageBlock[] = []): ImageBlock[] {
  if (Array.isArray(content)) {
    for (const item of content) collectImageBlocks(item, out)
    return out
  }
  if (!content || typeof content !== 'object') return out
  const record = content as Record<string, unknown>
  if (record.type === 'image' && record.source && typeof record.source === 'object') {
    out.push(record as ImageBlock)
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') collectImageBlocks(value, out)
  }
  return out
}

/**
 * Render image blocks embedded in tool_result content (e.g. computer_observe screenshots).
 * Supports inline base64 and history_ref placeholders from paged history.
 */
export function ToolResultImages({ content }: { content: unknown }) {
  const images = collectImageBlocks(content)
  if (images.length === 0) return null

  return (
    <div className="space-y-2 border-t border-[var(--color-border)] px-3 py-2" data-testid="tool-result-images">
      {images.map((image, index) => {
        const source = image.source
        if (!source) return null
        if (source.type === 'history_ref' && source.sessionId && source.messageId && source.locator) {
          return (
            <AsyncHistoryImage
              key={`ref-${source.messageId}-${source.locator}-${index}`}
              historyRef={{
                sessionId: source.sessionId,
                messageId: source.messageId,
                locator: source.locator,
                mediaType: source.media_type,
              }}
              alt={`screenshot ${index + 1}`}
            />
          )
        }
        if (typeof source.data === 'string' && source.data.length > 0) {
          const mediaType = source.media_type?.startsWith('image/') ? source.media_type : 'image/png'
          const src = source.data.startsWith('data:image/')
            ? source.data
            : `data:${mediaType};base64,${source.data}`
          return (
            <AsyncHistoryImage
              key={`data-${index}-${source.data.slice(0, 24)}`}
              src={src}
              alt={`screenshot ${index + 1}`}
            />
          )
        }
        return null
      })}
    </div>
  )
}
