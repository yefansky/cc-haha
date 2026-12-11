# Gateway architecture contract

Stage 3 has passed real browser and resource-lifecycle acceptance. Desktop integration is Stage 4. The protocol is implemented by this project over standard HTTP(S)/WebSocket(S); TLS provides confidentiality and integrity. The gateway terminates TLS and is a trusted participant that processes H5 content in memory. Custom framing alone does not provide encryption or conceal traffic metadata.

## Minimal loop

1. Create one user and one `cgk_<id>.<secret>` tunnel key; each plaintext is shown once.
2. The Python tunnel client authenticates to `/gateway/v1/tunnels/connect` and connects outward.
3. A browser logs in, receives an opaque HttpOnly session cookie, and selects its own key/device.
4. Gateway paths outside `/gateway/**` are multiplexed over the tunnel to a fixed loopback fake H5.
5. HTTP increment returns a result and emits a WebSocket event through the same tunnel.
6. Stopping the tunnel makes the device return `503 DEVICE_OFFLINE` within five seconds.

## Trust boundaries

- Browser: username/password, Session cookie, CSRF token only.
- Gateway: scrypt password hashes; HMAC digests for keys and sessions; separate key/session/CSRF secrets.
- Tunnel client: plaintext tunnel key in memory, fixed loopback target, no browser cookies or gateway authorization forwarded.
- Local H5: real cc-haha uses a dedicated restricted forwarder credential and gateway-session browser mode. Tests also use an isolated fake H5 fixture.

## Gateway routes

- `GET /gateway/healthz`
- `GET|POST /gateway/login`
- `POST /gateway/logout`
- `GET /gateway/devices`
- `POST /gateway/devices/{key_id}/select`
- `GET /gateway/client-config`
- `GET /gateway/v1/tunnels/connect` (WebSocket, Bearer key)
- every other path is a selected-device proxy path

## Tunnel protocol v1

- WebSocket transport, JSON control frames, Base64 data chunks of at most 64 KiB decoded.
- Client sends `hello`; gateway replies `ready` with `connection_id` and negotiated limits. Both must explicitly confirm `credit-window-v1`; an older peer is rejected, not silently downgraded.
- HTTP: `http.request.start`, `stream.data`, `stream.end`, `http.response.start`, `http.error`, `cancel`.
- WebSocket: `ws.open`, `ws.accept`, `ws.reject`, `ws.message`, `ws.close`.
- Every logical operation has a random `stream_id`; IDs die with their bridge connection. Data carries increasing per-direction `seq`; `stream.credit` cumulatively acknowledges `consumed`, and HTTP `stream.end` carries `last_seq`.
- Stable errors: `UNAUTHENTICATED`, `KEY_INVALID`, `KEY_REVOKED`, `KEY_IN_USE`, `DEVICE_OFFLINE`, `UPSTREAM_TIMEOUT`, `UPSTREAM_REJECTED`, `PROTOCOL_ERROR`, `LIMIT_EXCEEDED`.

## Current v1 limits

- request body 2 MiB; response body 32 MiB; browser WebSocket message 32 KiB (UTF-8 text bytes or binary bytes), control frame 256 KiB.
- 32 in-flight HTTP requests and 16 browser WebSockets per tunnel.
- 5 second upstream-connect timeout, 30 second HTTP timeout, 45 second tunnel liveness timeout.
- no WebSocket compression. Each direction has four credit slots: HTTP units are at most 64 KiB, WS units at most 32 KiB. A unit still being written downstream occupies its slot. Producers wait for cumulative delivery acknowledgement before reading more; a peer sending beyond its window fails only that stream. The shared reader never waits for a slow consumer.
- Credit acknowledgements are coalesced by one pump per connection. Duplicate acknowledgements cannot create extra credit. Cancellation wakes waiting producers; a new connection never resumes old flows or replays operations.
- payload sizes are inclusive; aiohttp parser thresholds are set one byte higher because its uncompressed-frame check is exclusive. Application validation retains the advertised limits.
- HTTP representation bytes are preserved, including gzip requests/responses; the gateway must not decompress a body while retaining its original Content-Encoding or Content-Length.
- browser HTTP/WS streams are terminated when their Session expires or is revoked, without revoking the device key. Only browser activity refreshes idle lifetime. H5 responses are no-store, and unsafe HTTP methods require the exact canonical Origin.

## Credential formats

- password: `scrypt`, random 16-byte salt, `N=2^15,r=8,p=3,dklen=32,maxmem=64MiB`, parameters stored with hash.
- key: public lookup ID + at least 32 random secret bytes; database stores versioned HMAC-SHA-256 only.
- session: at least 32 random bytes; database stores versioned HMAC-SHA-256 only.
- password max 128 characters and 256 UTF-8 bytes; never truncate.

## Permanent forwarding bans

- methods: `CONNECT` and absolute-form request targets.
- paths: `/gateway/**`, `/api/h5-access/**`, `/sdk/**`.
- headers: hop-by-hop headers, Host, Forwarded, X-Forwarded-*, X-Real-IP, Via, gateway Cookie and Authorization.
- redirects to non-loopback targets.
