"""Session lifetime over real browser/gateway/device transports."""
import asyncio
import tempfile
import unittest
from unittest.mock import patch

from aiohttp import ClientSession, CookieJar, ClientError, WSMsgType, web
from yarl import URL

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient


class StreamSessionLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.loop_errors = []
        asyncio.get_running_loop().set_exception_handler(
            lambda loop, context: self.loop_errors.append(context)
        )
        self.now = 1000.0
        self.started = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.received = []
        self.sockets = []
        self.browser_sockets = []
        upstream = web.Application()
        upstream.router.add_get('/hang', self.hang)
        upstream.router.add_get('/stream', self.stream)
        upstream.router.add_get('/ws', self.websocket)
        upstream.router.add_route('*', '/health', self.health)
        self.runner = web.AppRunner(upstream, access_log=None, handler_cancellation=True)
        await self.runner.setup()
        await web.TCPSite(self.runner, '127.0.0.1', 0).start()
        self.gateway = GatewayApp(data_dir=self.temp.name)
        self.gateway.store._clock = lambda: self.now
        self.gateway.store._session_idle = 10
        user = await self.gateway.create_user(username='lifecycle', password='Long test password 9!')
        self.user_id = user.id
        key = await self.gateway.create_access_key(owner_username='lifecycle')
        self.key_id = key.split('.')[0]
        self.session = self.gateway.store.create_session(user.id, ttl_seconds=100)
        self.gateway.store.select_device(self.session.token, self.key_id)
        await self.gateway.start()
        self.client = TunnelClient(gateway_url=self.gateway.base_url, access_key=key,
                                   upstream_url=f'http://127.0.0.1:{self.runner.addresses[0][1]}')
        await self.client.start()
        self.tunnel = await self.gateway.tunnels.require(self.key_id)
        self.browser = ClientSession(cookie_jar=CookieJar(unsafe=True))
        self.browser.cookie_jar.update_cookies({'cc_haha_session_http': self.session.token},
                                               response_url=URL(self.gateway.base_url))

    async def asyncTearDown(self):
        for socket in self.browser_sockets:
            await socket.close()
        await self.browser.close()
        await self.client.stop()
        await self.gateway.stop()
        await self.runner.cleanup()
        self.temp.cleanup()
        self.assertEqual([], self.loop_errors)

    async def hang(self, request):
        self.started.set()
        try:
            await asyncio.Event().wait()
        finally:
            self.cancelled.set()

    async def health(self, request):
        return web.Response(text='ok', headers={'Cache-Control': 'public, max-age=3600'})

    async def stream(self, request):
        response = web.StreamResponse()
        await response.prepare(request)
        await response.write(b'first')
        await self.hang(request)
        return response

    async def websocket(self, request):
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        self.sockets.append(socket)
        async for message in socket:
            self.received.append(message.data)
            if message.type == WSMsgType.TEXT:
                await socket.send_str(message.data)
            elif message.type == WSMsgType.BINARY:
                await socket.send_bytes(message.data)
        return socket

    async def clean(self):
        async with asyncio.timeout(2):
            while self.tunnel._states or self.client._streams or self.client._stream_tasks:
                await asyncio.sleep(.01)
        self.assertTrue(await self.gateway.tunnels.is_online(self.key_id))
        self.assertEqual(b'ok', (await self.tunnel.request('GET', '/health')).body)

    async def test_blocked_browser_write_is_cancelled_after_ws_overflow(self):
        entered, cancelled = asyncio.Event(), asyncio.Event()
        original = self.gateway._relay_tunnel_websocket

        async def blocked_write(_text):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        async def relay(upstream, browser):
            with patch.object(browser, 'send_str', blocked_write):
                await original(upstream, browser)

        with patch.object(self.gateway, '_relay_tunnel_websocket', relay):
            socket = await self.browser.ws_connect(
                self.gateway.base_url + '/ws', origin=self.gateway.base_url
            )
            self.browser_sockets.append(socket)
            await self.sockets[0].send_str('first')
            await asyncio.wait_for(entered.wait(), 1)
            stream_id = next(iter(self.tunnel._states))
            for seq in range(2, 7):
                # Illegal peer bypasses its send window. A legal upstream burst
                # must now wait, not overflow (test_credit_window covers that).
                await self.client._send({'type': 'ws.message', 'stream_id': stream_id,
                                         'seq': seq, 'kind': 'text', 'text': 'queued'})
            await asyncio.wait_for(cancelled.wait(), 2)
            message = await socket.receive(timeout=2)
            self.assertIn(message.type, {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING})
            self.assertNotEqual(1000, socket.close_code)
            await self.clean()

    async def test_session_expiry_while_upload_window_full_keeps_policy_close(self):
        entered = asyncio.Event()
        original = self.client._ws_gateway_to_upstream
        async def paused(*args, **kwargs):
            entered.set()
            await asyncio.Event().wait()
            return await original(*args, **kwargs)
        with patch.object(self.client, '_ws_gateway_to_upstream', paused):
            socket = await self.socket()
            await asyncio.wait_for(entered.wait(), 1)
            for i in range(5):
                await socket.send_str(str(i))
            async with asyncio.timeout(2):
                while not self.client._streams or next(iter(self.client._streams.values())).receiving.received_seq < 4:
                    await asyncio.sleep(0)
            self.now = 1011
            message = await socket.receive(timeout=2)
            self.assertIn(message.type, {WSMsgType.CLOSE, WSMsgType.CLOSED})
            self.assertEqual(1008, socket.close_code, 'expired session must retain policy close, not normal closure')
            self.assertEqual([], self.received)
            await self.clean()

    async def check_http(self, streaming, expiry, invalidate=None):
        if expiry:
            self.gateway.store._session_idle = 1000
            self.gateway.store.verify_session(self.session.token)
        response = None
        pending = asyncio.create_task(self.browser.get(self.gateway.base_url + ('/stream' if streaming else '/hang')))
        try:
            await asyncio.wait_for(self.started.wait(), 2)
            if streaming:
                response = await pending
                self.assertEqual(b'first', await response.content.readexactly(5))
            if invalidate is not None:
                await invalidate()
            elif expiry:
                self.now = 1101
            else:
                self.gateway.store.revoke_session(self.session.token)
            await asyncio.wait_for(self.cancelled.wait(), 2)
            if streaming:
                with self.assertRaises(ClientError):
                    await asyncio.wait_for(response.read(), 2)
            else:
                response = await asyncio.wait_for(pending, 2)
                self.assertEqual(401, response.status)
                self.assertEqual({'error': 'UNAUTHENTICATED'}, await response.json())
            await self.clean()
        finally:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
            if response is not None:
                response.close()

    async def test_http_before_headers_revoked(self):
        await self.check_http(False, False)

    async def test_http_before_headers_absolute_expiry(self):
        await self.check_http(False, True)

    async def test_http_stream_revoked(self):
        await self.check_http(True, False)

    async def test_http_stream_absolute_expiry(self):
        await self.check_http(True, True)

    async def test_password_change_stops_stream(self):
        async def invalidate():
            await asyncio.to_thread(self.gateway.store.change_password, self.user_id,
                                    'Long test password 9!', 'Replacement test password 8!')
        await self.check_http(True, False, invalidate)

    async def test_password_reset_stops_pending_headers(self):
        async def invalidate():
            await asyncio.to_thread(self.gateway.store.reset_password, self.user_id)
        await self.check_http(False, False, invalidate)

    async def test_revocation_interrupts_blocked_browser_write(self):
        writing = asyncio.Event()
        original = web.StreamResponse.write

        async def blocked(response, data):
            # Only block the gateway response; leave the real upstream running.
            if response.headers.get('Cache-Control') == 'no-store':
                writing.set()
                await asyncio.Event().wait()
            return await original(response, data)

        with patch.object(web.StreamResponse, 'write', blocked):
            response = await self.browser.get(self.gateway.base_url + '/stream')
            try:
                await asyncio.wait_for(writing.wait(), 2)
                self.gateway.store.revoke_session(self.session.token)
                await asyncio.wait_for(self.cancelled.wait(), 2)
                with self.assertRaises(ClientError):
                    await asyncio.wait_for(response.read(), 2)
                await self.clean()
            finally:
                response.close()

    async def socket(self):
        socket = await self.browser.ws_connect(self.gateway.base_url + '/ws', origin=self.gateway.base_url)
        self.browser_sockets.append(socket)
        return socket

    async def test_text_and_binary_refresh_only_live_session(self):
        socket = await self.socket()
        for now, payload in ((1008, 'text'), (1016, b'binary')):
            self.now = now
            if isinstance(payload, str):
                await socket.send_str(payload)
            else:
                await socket.send_bytes(payload)
            self.assertEqual(payload, (await socket.receive(timeout=2)).data)
            session = self.gateway.store.verify_session_read_only(self.session.token)
            self.assertIsNotNone(session)
            self.assertEqual(now + 10, session.idle_expires_at)
        self.now = 1027
        await socket.send_str('must not forward')
        message = await socket.receive(timeout=2)
        self.assertIn(message.type, {WSMsgType.CLOSE, WSMsgType.CLOSED})
        self.assertNotIn('must not forward', self.received)
        self.assertIsNone(self.gateway.store.verify_session_read_only(self.session.token))
        await self.clean()

    async def test_push_and_ping_do_not_refresh_idle(self):
        socket = await self.socket()
        self.now = 1008
        await self.sockets[0].send_str('push')
        self.assertEqual('push', (await socket.receive(timeout=2)).data)
        await socket.ping(b'keepalive')
        await asyncio.sleep(.1)
        self.assertEqual(1010, self.gateway.store.verify_session_read_only(self.session.token).idle_expires_at)
        self.now = 1011
        self.assertIn((await socket.receive(timeout=2)).type, {WSMsgType.CLOSE, WSMsgType.CLOSED})
        await self.clean()

    async def test_browser_activity_cannot_extend_absolute_expiry(self):
        self.gateway.store._session_idle = 1000
        socket = await self.socket()
        self.now = 1099
        await socket.send_str('last live message')
        self.assertEqual('last live message', (await socket.receive(timeout=2)).data)
        self.assertEqual(1100, self.gateway.store.verify_session_read_only(self.session.token).idle_expires_at)
        self.now = 1101
        await socket.send_bytes(b'expired message')
        self.assertIn((await socket.receive(timeout=2)).type, {WSMsgType.CLOSE, WSMsgType.CLOSED})
        self.assertNotIn(b'expired message', self.received)
        self.assertIsNone(self.gateway.store.verify_session_read_only(self.session.token))
        await self.clean()

    def assert_security_headers(self, headers):
        self.assertEqual('nosniff', headers.get('X-Content-Type-Options'))
        self.assertEqual('DENY', headers.get('X-Frame-Options'))
        self.assertEqual('same-origin', headers.get('Referrer-Policy'))
        self.assertEqual('no-store', headers.get('Cache-Control'))
        self.assertIn('camera=()', headers.get('Permissions-Policy', ''))
        self.assertNotIn('Content-Security-Policy', headers)

    async def test_stream_security_headers_are_on_wire(self):
        async with self.browser.get(self.gateway.base_url + '/stream') as response:
            self.assert_security_headers(response.headers)
        await self.clean()

    async def test_websocket_security_headers_are_on_wire(self):
        socket = await self.socket()
        self.assert_security_headers(socket._response.headers)
        await socket.close()
        await self.clean()

    async def test_h5_no_store_overrides_upstream_and_control_csp_remains(self):
        async with self.browser.get(self.gateway.base_url + '/health') as response:
            self.assert_security_headers(response.headers)
        async with self.browser.get(self.gateway.base_url + '/gateway/login') as response:
            self.assertIn("default-src 'none'", response.headers['Content-Security-Policy'])

    async def test_mutations_require_exact_origin(self):
        for method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            for origin in (None, 'null', 'http://127.0.0.1:1', 'https://example.invalid'):
                with self.subTest(method=method, origin=origin):
                    headers = {} if origin is None else {'Origin': origin}
                    async with self.browser.request(method, self.gateway.base_url + '/health', headers=headers) as response:
                        self.assertEqual(403, response.status)
                        self.assertEqual({'error': 'REQUEST_REJECTED'}, await response.json())
            async with self.browser.request(method, self.gateway.base_url + '/health',
                                            headers={'Origin': self.gateway.base_url}) as response:
                self.assertEqual(200, response.status)
                self.assertEqual('ok', await response.text())
