"""Real HTTP transports exercise the production browser proxy and tunnel client."""
import asyncio
import unittest
from dataclasses import replace
from unittest.mock import patch

from aiohttp import ClientSession, ClientTimeout, web

from cc_haha_gateway.app import GatewayApp
from cc_haha_gateway.protocol import make_chunk
from cc_haha_gateway.tunnel import TunnelError, TunnelRegistry
from cc_haha_tunnel.client import TunnelClient


class HTTPStreamingIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.loop_errors = []
        asyncio.get_running_loop().set_exception_handler(lambda loop, context: self.loop_errors.append(context))
        self.runners = []
        self.first_upload = asyncio.Event()
        self.release = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.started = asyncio.Event()
        self.hang_count = 0
        upstream = web.Application()
        upstream.router.add_post('/upload', self.upload)
        upstream.router.add_get('/stream', self.stream)
        upstream.router.add_get('/hang', self.hang)
        upstream.router.add_get('/health', self.health)
        upstream.router.add_post('/reject', self.reject)
        upstream_url = await self.serve(upstream)
        self.registry = TunnelRegistry()
        gateway = web.Application()
        gateway.router.add_get('/gateway/v1/tunnels/connect', self.connect)
        gateway.router.add_route('*', '/{path:.*}', self.proxy)
        self.url = await self.serve(gateway)
        self.client = TunnelClient(gateway_url=self.url, access_key='test.key', upstream_url=upstream_url)
        await self.client.start()
        self.tunnel = await self.registry.require('test')
        self.browser = ClientSession(timeout=ClientTimeout(total=5))

    async def serve(self, app):
        runner = web.AppRunner(app, access_log=None, handler_cancellation=True)
        self.runners.append(runner)
        await runner.setup()
        await web.TCPSite(runner, '127.0.0.1', 0).start()
        return f'http://127.0.0.1:{runner.addresses[0][1]}'

    async def asyncTearDown(self):
        self.release.set()
        await self.browser.close()
        await self.client.stop()
        for runner in reversed(self.runners):
            await runner.cleanup()
        await asyncio.sleep(0)
        self.assertEqual([], self.loop_errors)

    async def connect(self, request):
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        tunnel = await self.registry.attach('test', socket)
        await tunnel.wait_closed()
        return socket

    async def proxy(self, request):
        # Exercise production proxy code without making these data-plane tests pay for login.
        return await GatewayApp._proxy_http(GatewayApp.__new__(GatewayApp), request, self.tunnel)

    async def upload(self, request):
        result = bytearray()
        try:
            async for chunk in request.content.iter_chunked(65536):
                result.extend(chunk)
                self.first_upload.set()
            return web.Response(status=201, body=bytes(result))
        finally:
            self.cancelled.set()

    async def stream(self, request):
        response = web.StreamResponse(status=202, headers={'X-Stream': 'yes'})
        await response.prepare(request)
        try:
            await response.write(b'first')
            self.started.set()
            await self.release.wait()
            await response.write(b'last')
            return response
        finally:
            self.cancelled.set()

    async def hang(self, request):
        self.hang_count += 1
        self.started.set()
        try:
            await self.release.wait()
            return web.Response(body=b'done')
        finally:
            self.cancelled.set()

    async def health(self, request):
        return web.Response(body=b'ok')

    async def reject(self, request):
        return web.Response(status=403, body=b'rejected')

    async def clean(self):
        async with asyncio.timeout(2):
            while (self.tunnel._states or self.tunnel._http_inflight
                   or self.tunnel._control_tasks or self.client._streams or self.client._stream_tasks):
                await asyncio.sleep(0.01)

    async def test_upload_first_chunk_arrives_before_upload_finishes(self):
        async def body():
            yield b'first'
            await asyncio.wait_for(self.first_upload.wait(), 1)
            yield b'last'
        async with self.browser.post(self.url + '/upload', data=body()) as response:
            self.assertEqual(201, response.status)
            self.assertEqual(b'firstlast', await response.read())
        await self.clean()

    async def test_response_head_and_first_chunk_arrive_before_end(self):
        async with self.browser.get(self.url + '/stream') as response:
            self.assertEqual(202, response.status)
            self.assertEqual('yes', response.headers['X-Stream'])
            self.assertEqual(b'first', await asyncio.wait_for(response.content.readexactly(5), 1))
            self.assertFalse(self.release.is_set())
            self.release.set()
            self.assertEqual(b'last', await response.read())
        await self.clean()

    async def test_existing_complete_response_api_accepts_async_body(self):
        async def body():
            yield b'abc'
            yield b'def'
        response = await self.tunnel.request('POST', '/upload', body=body())
        self.assertEqual(201, response.status)
        self.assertEqual(b'abcdef', response.body)
        await self.clean()

    async def test_early_response_does_not_wait_for_upload_completion(self):
        upload_closed = asyncio.Event()
        async def body():
            try:
                yield b'first'
                await asyncio.Event().wait()
            finally:
                upload_closed.set()
        response = await asyncio.wait_for(self.tunnel.request('POST', '/reject', body=body()), 1)
        self.assertEqual(403, response.status)
        self.assertEqual(b'rejected', response.body)
        self.assertTrue(upload_closed.is_set())
        await self.clean()

    async def test_request_size_exact_boundaries(self):
        self.tunnel.limits = replace(self.tunnel.limits, max_request_body=8)
        for size in (7, 8, 9):
            with self.subTest(size=size):
                async with self.browser.post(self.url + '/upload', data=b'x' * size) as response:
                    self.assertEqual(201 if size <= 8 else 413, response.status)
                    if size <= 8:
                        self.assertEqual(b'x' * size, await response.read())
                    else:
                        self.assertEqual('LIMIT_EXCEEDED', (await response.json())['error'])
                await self.clean()

    async def test_33rd_request_is_503_and_body_not_iterated(self):
        tasks = [asyncio.create_task(self.tunnel.stream_request('GET', '/hang')) for _ in range(32)]
        try:
            async with asyncio.timeout(2):
                while self.tunnel._http_inflight < 32 or self.hang_count < 32:
                    await asyncio.sleep(0)
            original = self.tunnel.stream_request
            async def checked(*args, **kwargs):
                async def unread():
                    self.fail('overloaded request body was read')
                    yield b'never'
                kwargs['body'] = unread()
                return await original(*args, **kwargs)
            with patch.object(self.tunnel, 'stream_request', checked):
                async with self.browser.post(self.url + '/upload', data=b'body') as response:
                    self.assertEqual(503, response.status)
                    self.assertEqual('1', response.headers['Retry-After'])
                    self.assertEqual('LIMIT_EXCEEDED', (await response.json())['error'])
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        await self.clean()

    async def test_slow_upload_is_bounded_and_does_not_block_health(self):
        original = self.client._forward_http
        queue_sizes = []
        paused = asyncio.Event()
        resume = asyncio.Event()
        async def slow(stream_id, state, start):
            if start['target'] != '/upload':
                return await original(stream_id, state, start)
            try:
                paused.set()
                await resume.wait()
                return await original(stream_id, state, start)
            finally:
                queue_sizes.append(state.queue.qsize())
        with patch.object(self.client, '_forward_http', slow):
            pending = asyncio.create_task(self.tunnel.request('POST', '/upload', body=b'x' * (5 * 65536), timeout=2))
            try:
                await asyncio.wait_for(paused.wait(), 1)
                self.assertEqual(b'ok', (await self.tunnel.request('GET', '/health', timeout=1)).body)
                self.assertFalse(pending.done())
                resume.set()
                self.assertEqual(b'x' * (5 * 65536), (await pending).body)
            finally:
                resume.set()
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
        self.assertTrue(all(size <= 4 for size in queue_sizes))
        await self.clean()

    async def test_slow_response_queue_overflow_does_not_block_health(self):
        response = await self.tunnel.stream_request('GET', '/stream')
        await self.started.wait()
        state = response._state
        # Deterministic slow consumer: inject received frames without consuming the handle.
        for seq in range(2, 7):
            self.tunnel._dispatch_http(response.stream_id, state, make_chunk(response.stream_id, b'x' * 65536, seq=seq))
        self.assertLessEqual(state.queue.qsize(), 4)
        with self.assertRaises(TunnelError) as error:
            await anext(response)
        self.assertEqual('PROTOCOL_ERROR', error.exception.code)
        await asyncio.wait_for(self.cancelled.wait(), 1)
        health = await self.tunnel.request('GET', '/health', timeout=1)
        self.assertEqual(b'ok', health.body)
        await self.clean()

    async def test_blocked_browser_write_is_cancelled_on_queue_overflow(self):
        writing = asyncio.Event()
        write_cancelled = asyncio.Event()
        original = web.StreamResponse.write
        # Pause at the gateway browser boundary, keeping the real upstream producer active.
        original_proxy = GatewayApp._proxy_http
        gateway_tasks = set()
        async def proxy(app, request, tunnel):
            task = asyncio.current_task()
            gateway_tasks.add(task)
            try:
                return await original_proxy(app, request, tunnel)
            finally:
                gateway_tasks.discard(task)
        async def slow_write(response, data):
            if asyncio.current_task() in gateway_tasks and data == b'first':
                writing.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    write_cancelled.set()
            return await original(response, data)
        with patch.object(GatewayApp, '_proxy_http', proxy), patch.object(web.StreamResponse, 'write', slow_write):
            response = await self.browser.get(self.url + '/stream')
            try:
                await asyncio.wait_for(writing.wait(), 1)
                stream_id, state = next(iter(self.tunnel._states.items()))
                for seq in range(2, 7):
                    self.tunnel._dispatch_http(stream_id, state, make_chunk(stream_id, b'x' * 65536, seq=seq))
                await asyncio.wait_for(write_cancelled.wait(), 1)
                await asyncio.wait_for(self.cancelled.wait(), 1)
                await self.clean()
                self.assertEqual(b'ok', (await self.tunnel.request('GET', '/health', timeout=1)).body)
            finally:
                response.close()

    async def test_timeout_cancels_upstream_and_releases_admission(self):
        with self.assertRaises(TunnelError) as error:
            await self.tunnel.stream_request('GET', '/hang', timeout=0.1)
        self.assertEqual('UPSTREAM_TIMEOUT', error.exception.code)
        await asyncio.wait_for(self.cancelled.wait(), 1)
        await self.clean()
        self.assertEqual(b'ok', (await self.tunnel.request('GET', '/health')).body)

    async def test_browser_disconnect_during_response_cancels_upstream(self):
        response = await self.browser.get(self.url + '/stream')
        await response.content.readexactly(5)
        response.close()
        await asyncio.wait_for(self.cancelled.wait(), 1)
        await self.clean()

    async def test_browser_disconnect_during_upload_cancels_upstream(self):
        reader, writer = await asyncio.open_connection('127.0.0.1', int(self.url.rsplit(':', 1)[1]))
        writer.write(b'POST /upload HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nfirst\r\n')
        await writer.drain()
        await asyncio.wait_for(self.first_upload.wait(), 1)
        writer.close()
        await writer.wait_closed()
        await asyncio.wait_for(self.cancelled.wait(), 1)
        await self.clean()
