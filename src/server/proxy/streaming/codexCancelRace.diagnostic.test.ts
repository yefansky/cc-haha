import { expect, test } from 'bun:test'
import { openaiResponsesStreamToAnthropic } from './openaiResponsesStreamToAnthropic.js'

const encoder = new TextEncoder()
const completeAction = 'event: response.output_item.added\ndata: {"item":{"type":"web_search_call","id":"fixture"}}\n\n'

async function observe(order: 'queued-complete' | 'cancel-first' | 'queued-partial') {
  const events: string[] = []
  let upstreamController!: ReadableStreamDefaultController<Uint8Array>
  let settle!: () => void
  const settled = new Promise<void>(resolve => { settle = resolve })
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) { upstreamController = controller },
    cancel() { events.push('upstream-cancel') },
  })
  const output = openaiResponsesStreamToAnthropic(upstream, 'fixture', {
    openAICodexOAuth: true,
    onCancel: () => events.push('converter-cancel'),
    onPossibleServerActivity: () => events.push('activity-observed'),
    onSettled: () => { events.push('settled'); settle() },
  })

  // The converter starts its pump synchronously; do not yield between enqueue
  // and cancel, so a fulfilled read and cancellation compete in one JS turn.
  if (order !== 'cancel-first') {
    upstreamController.enqueue(encoder.encode(order === 'queued-complete'
      ? completeAction
      : completeAction.slice(0, completeAction.length - 5)))
    events.push('enqueued')
  }
  const cancellation = output.cancel('diagnostic')
  events.push('cancel-returned')
  await cancellation
  await settled
  return events
}

test('records conversion/cancel ordering for complete, absent, and partial queued events', async () => {
  const complete = await observe('queued-complete')
  const absent = await observe('cancel-first')
  const partial = await observe('queued-partial')
  console.log('cancel-race ordering', JSON.stringify({ complete, absent, partial }))
  expect(complete).toContain('activity-observed')
  expect(complete.indexOf('converter-cancel')).toBeLessThan(complete.indexOf('activity-observed'))
  expect(absent).not.toContain('activity-observed')
  expect(partial).not.toContain('activity-observed')
  expect([complete, absent, partial].every(events => events.includes('settled'))).toBe(true)
})
