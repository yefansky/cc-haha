// This preload rejects fetch requests except the test's explicit loopback port.
const original = globalThis.fetch
globalThis.fetch = function (input, init) {
  const raw = input instanceof Request ? input.url : String(input)
  const url = new URL(raw)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== process.env.CC_HAHA_TEST_PORT) {
    throw new Error('Offline fixture blocked a non-loopback fetch')
  }
  return original(input, init)
}
