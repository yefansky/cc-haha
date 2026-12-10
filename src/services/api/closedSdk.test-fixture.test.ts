import { expect, test } from 'bun:test'
import Anthropic, { APIError, APIUserAbortError } from '@anthropic-ai/sdk'
import { createClosedSdkFixture } from './closedSdk.test-fixture.js'

const params = { model: 'fixture', max_tokens: 64, messages: [{ role: 'user' as const, content: 'fixture' }] }

test('closed fixture returns fixed 400 then SDK parses fixed stream; rejects excess dispatch', async () => {
  const fixture = createClosedSdkFixture('reject-then-stream')
  const client = new Anthropic({ apiKey: 'fixture', maxRetries: 0, fetch: fixture.fetch })
  let error: any
  try { await client.beta.messages.create({ ...params, stream: true }) } catch (e) { error = e }
  expect(error).toBeInstanceOf(APIError); expect(error.status).toBe(400)
  expect(error.error.error.param).toBe('messages.1.content.0.content.0.type')
  const stream = await client.beta.messages.create({ ...params, stream: true })
  const types: string[] = []; for await (const event of stream) types.push(event.type)
  expect(types).toContain('message_stop'); expect(fixture.callCount).toBe(2)
  await expect(fixture.fetch('https://ignored.invalid')).rejects.toThrow('Unexpected SDK dispatch')
})

test('fixture aborts pending SDK fetch without dispatching elsewhere', async () => {
  const fixture = createClosedSdkFixture('wait-for-abort'), controller = new AbortController()
  const client = new Anthropic({ apiKey: 'fixture', maxRetries: 0, fetch: fixture.fetch })
  const pending = client.beta.messages.create({ ...params, stream: true }, { signal: controller.signal }).catch(e => e)
  while (fixture.callCount === 0) await Bun.sleep(0)
  controller.abort()
  expect(await pending).toBeInstanceOf(APIUserAbortError)
  expect(fixture.callCount).toBe(1)
})
