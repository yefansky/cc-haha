/** Test support only. No production module imports this file. The fetch callback
 * ignores its URL and never calls another fetch, socket, or network client. */
type Scenario = 'reject-then-stream' | 'reject-only' | 'matching-reference-reject' | 'stream-only' | 'wait-for-abort'
const referencePath = 'messages.1.content.0.content.0.type'
const matchingReferencePath = 'messages.3.content.0.content.0.type'
const events = [
  { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', content: [], model: 'fixture', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

export function createClosedSdkFixture(scenario: Scenario) {
  let calls = 0
  const requestBodies: unknown[] = []
  let aborted = false
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    calls++
    // Retain only parsed request bodies in memory; never inspect headers or URLs.
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body !== 'string') throw new Error('Expected JSON string body in closed fixture')
      requestBodies.push(JSON.parse(init.body))
    }
    if (init?.signal?.aborted) throw new DOMException('Fixture aborted', 'AbortError')
    if (scenario === 'wait-for-abort' && calls === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => { aborted = true; reject(new DOMException('Fixture aborted', 'AbortError')) }
        if (init?.signal?.aborted) abort()
        else init?.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (calls === 1 && (scenario === 'reject-only' || scenario === 'reject-then-stream' || scenario === 'matching-reference-reject')) {
      const param = scenario === 'matching-reference-reject' ? matchingReferencePath : referencePath
      return Response.json({ type: 'error', error: { type: 'invalid_request_error', param, message: `${param}: tool_reference is not supported` } }, { status: 400 })
    }
    if ((calls === 2 && scenario === 'reject-then-stream') || (calls === 1 && scenario === 'stream-only')) {
      return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error('Unexpected SDK dispatch in closed fixture')
  }
  return { fetch, get callCount() { return calls }, get aborted() { return aborted }, get requestBodies(): readonly unknown[] { return structuredClone(requestBodies) } }
}
