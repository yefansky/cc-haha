"""Independent credit-window acceptance over real loopback HTTP/WS transports.

Gates pause a consumer, never replace the transport or the flow state machine.
Short negative waits assert absence of progress; they do not pace producers.
"""
import asyncio
import hashlib
import unittest
from dataclasses import replace
from unittest.mock import patch

from aiohttp import WSMsgType, web

from cc_haha_gateway.tunnel import TunnelError, TunnelRegistry
from cc_haha_tunnel.client import TunnelClient


class CreditWindowIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.runners = []
        self.tasks = []
        self.gates = []
        self.errors = []
        self.download_count = 0
        self.addAsyncCleanup(self.cleanup_resources)
        asyncio.get_running_loop().set_exception_handler(lambda _, ctx: self.errors.append(ctx))
        self.payload = bytes(range(256)) * (12 * 256)
        self.messages = [f'{i}:中文🙂' + '\x01' * 128 for i in range(12)]
        upstream = web.Application()
        upstream.router.add_get('/download', self.download)
        upstream.router.add_post('/upload', self.upload)
        upstream.router.add_get('/health', self.health)
        upstream.router.add_get('/ws', self.websocket)
        self.upstream_url = await self.serve(upstream)
        self.registry = TunnelRegistry()
        gateway = web.Application()
        gateway.router.add_get('/gateway/v1/tunnels/connect', self.connect)
        self.url = await self.serve(gateway)
        self.client = TunnelClient(gateway_url=self.url, access_key='test.key', upstream_url=self.upstream_url)
        await self.client.start()
        self.tunnel = await self.registry.require('test')

    async def serve(self, app):
        runner = web.AppRunner(app, access_log=None, handler_cancellation=True)
        self.runners.append(runner)
        await runner.setup()
        await web.TCPSite(runner, '127.0.0.1', 0).start()
        return f'http://127.0.0.1:{runner.addresses[0][1]}'

    async def connect(self, request):
        ws = web.WebSocketResponse(compress=False)
        await ws.prepare(request)
        tunnel = await self.registry.attach('test', ws)
        await tunnel.wait_closed()
        return ws

    async def download(self, request):
        self.download_count += 1
        return web.Response(body=self.payload)

    async def upload(self, request):
        data = await request.read()
        return web.Response(body=hashlib.sha256(data).digest())

    async def health(self, request):
        return web.Response(body=b'ok')

    async def websocket(self, request):
        ws = web.WebSocketResponse(compress=False)
        await ws.prepare(request)
        if request.query.get('burst'):
            for message in self.messages:
                await ws.send_str(message)
        async for message in ws:
            if message.type == WSMsgType.TEXT:
                await ws.send_str(message.data)
        return ws

    async def cleanup_resources(self):
        for gate in self.gates:
            gate.set()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        if hasattr(self, 'client'):
            await self.client.stop()
        for runner in reversed(self.runners):
            await runner.cleanup()
        await asyncio.sleep(0)
        self.assertEqual([], self.errors)

    def task(self, coro):
        task = asyncio.create_task(coro)
        self.tasks.append(task)
        return task

    def gate(self):
        gate = asyncio.Event()
        self.gates.append(gate)
        return gate

    async def healthy(self):
        self.assertEqual(b'ok', (await self.tunnel.request('GET', '/health', timeout=1)).body)
        self.assertTrue(await self.registry.is_online('test'))

    async def clean(self):
        async with asyncio.timeout(2):
            while self.tunnel._states or self.client._streams or self.client._stream_tasks or self.tunnel._http_inflight:
                await asyncio.sleep(0.01)
        self.assertEqual(0, self.tunnel._credit_pump.pending_count)
        self.assertEqual(0, self.client._credit_pump.pending_count)

    def assert_window_bounds(self):
        for states, send_name, receive_name in (
            (self.tunnel._states, 'send_window', 'receive_window'),
            (self.client._streams, 'sending', 'receiving'),
        ):
            for state in list(states.values()):
                sending, receiving = getattr(state, send_name), getattr(state, receive_name)
                self.assertLessEqual(sending.sent_seq - sending.peer_consumed + sending.reserved, 4)
                self.assertLessEqual(receiving.received_seq - receiving.local_consumed, 4)
                self.assertLessEqual(state.queue.qsize(), 4)
        self.assertLessEqual(self.tunnel._credit_pump.pending_count, len(self.tunnel._states))
        self.assertLessEqual(self.client._credit_pump.pending_count, len(self.client._streams))
        self.assertFalse(self.tunnel._credit_task.done())
        self.assertFalse(self.client._credit_task.done())

    def observe(self, owner, kind):
        frames, changed = [], asyncio.Queue()
        original = owner._send
        async def send(frame):
            await original(frame)
            if frame['type'] == kind and (not frames or frame['stream_id'] == frames[0]['stream_id']):
                frames.append(dict(frame))
                changed.put_nowait(len(frames))
        return patch.object(owner, '_send', send), frames, changed

    async def reached(self, changes, count):
        async with asyncio.timeout(2):
            while await changes.get() < count:
                pass

    async def stalled(self, changes):
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(changes.get(), 0.1)

    async def test_http_download_lease_counts_inflight_and_duplicate_credit_is_idempotent(self):
        observer, frames, changed = self.observe(self.client, 'stream.data')
        with observer:
            response = await self.tunnel.stream_request('GET', '/download')
            try:
                await self.reached(changed, 4)
                first = await response.receive_chunk()
                self.assertEqual(1, first.seq)
                await self.stalled(changed)  # dequeuing without delivery grants nothing
                self.assert_window_bounds()
                await self.healthy()
                first.delivered()
                first.delivered()  # local acknowledgement must also be idempotent
                await self.reached(changed, 5)
                await self.tunnel._send({'type': 'stream.credit', 'stream_id': response.stream_id, 'consumed': 1})
                await self.tunnel._send({'type': 'stream.credit', 'stream_id': response.stream_id, 'consumed': 0})
                await self.stalled(changed)
                data = bytearray(first.data)
                while (lease := await response.receive_chunk()) is not None:
                    data.extend(lease.data)
                    lease.delivered()
                self.assertEqual(hashlib.sha256(self.payload).digest(), hashlib.sha256(data).digest())
                self.assertEqual(list(range(1, len(frames) + 1)), [frame['seq'] for frame in frames])
                self.assertGreater(len(frames), 4)
            finally:
                await response.aclose()
        await self.clean()

    async def test_http_upload_stops_reading_at_four_then_resumes_complete(self):
        release, entered = self.gate(), asyncio.Event()
        original = self.client._forward_http
        async def paused(stream_id, state, start):
            if start['target'] == '/upload':
                entered.set()
                await release.wait()
            return await original(stream_id, state, start)
        produced = []
        async def body():
            for offset in range(0, len(self.payload), 65536):
                produced.append(offset)
                yield self.payload[offset:offset + 65536]
        observer, frames, changed = self.observe(self.tunnel, 'stream.data')
        with patch.object(self.client, '_forward_http', paused), observer:
            request = self.task(self.tunnel.request('POST', '/upload', body=body()))
            await asyncio.wait_for(entered.wait(), 2)
            await self.reached(changed, 4)
            await self.stalled(changed)
            self.assertEqual(4, len(produced), 'producer must reserve before reading')
            self.assert_window_bounds()
            await self.healthy()
            release.set()
            response = await asyncio.wait_for(request, 3)
            self.assertEqual(hashlib.sha256(self.payload).digest(), response.body)
            self.assertGreater(len(frames), 4)
        await self.clean()

    async def test_ws_download_paused_leases_resume_ordered_messages(self):
        observer, frames, changed = self.observe(self.client, 'ws.message')
        with observer:
            ws = await self.tunnel.ws_connect('/ws?burst=1')
            try:
                await self.reached(changed, 4)
                first = await ws.receive_message()
                await self.stalled(changed)
                self.assert_window_bounds()
                await self.healthy()
                self.assertEqual(1, first.seq)
                received = [first.message.data]
                first.delivered()
                for _ in range(len(self.messages) - 1):
                    lease = await asyncio.wait_for(ws.receive_message(), 2)
                    received.append(lease.message.data)
                    lease.delivered()
                self.assertEqual(self.messages, received)
                self.assertEqual(list(range(1, 13)), [frame['seq'] for frame in frames])
            finally:
                await ws.close()
        await self.clean()

    async def test_ws_upload_paused_consumer_resumes_without_losing_messages(self):
        release, entered = self.gate(), asyncio.Event()
        original = self.client._ws_gateway_to_upstream
        async def paused(*args, **kwargs):
            entered.set()
            await release.wait()
            return await original(*args, **kwargs)
        observer, frames, changed = self.observe(self.tunnel, 'ws.message')
        with patch.object(self.client, '_ws_gateway_to_upstream', paused), observer:
            ws = await self.tunnel.ws_connect('/ws')
            async def produce():
                for message in self.messages:
                    await ws.send_str(message)
            sender = self.task(produce())
            try:
                await asyncio.wait_for(entered.wait(), 2)
                await self.reached(changed, 4)
                await self.stalled(changed)
                self.assertFalse(sender.done())
                self.assert_window_bounds()
                await self.healthy()
                release.set()
                received = []
                for _ in self.messages:
                    lease = await asyncio.wait_for(ws.receive_message(), 2)
                    received.append(lease.message.data)
                    lease.delivered()
                await asyncio.wait_for(sender, 2)
                self.assertEqual(self.messages, received)
            finally:
                await ws.close()
        await self.clean()

    async def test_cancel_full_download_window_releases_both_sides(self):
        observer, _, changed = self.observe(self.client, 'stream.data')
        with observer:
            response = await self.tunnel.stream_request('GET', '/download')
            await self.reached(changed, 4)
            await self.stalled(changed)
            await response.aclose()
        await self.clean()
        await self.healthy()

    async def test_empty_response_ends_without_credit(self):
        self.payload = b''
        response = await self.tunnel.stream_request('GET', '/download')
        try:
            self.assertIsNone(await asyncio.wait_for(response.receive_chunk(), 1))
        finally:
            await response.aclose()
        await self.clean()

    async def test_exact_four_chunks_end_and_drain_without_fifth_data_slot(self):
        self.payload = b'abcd'
        self.client.limits = replace(self.client.limits, max_chunk_bytes=1)
        self.tunnel.limits = replace(self.tunnel.limits, max_chunk_bytes=1)
        observer, frames, changed = self.observe(self.client, 'stream.data')
        with observer:
            response = await self.tunnel.stream_request('GET', '/download')
            try:
                await self.reached(changed, 4)
                self.assert_window_bounds()
                result = bytearray()
                while (lease := await asyncio.wait_for(response.receive_chunk(), 1)) is not None:
                    result.extend(lease.data)
                    lease.delivered()
                self.assertEqual(b'abcd', result)
                self.assertEqual([1, 2, 3, 4], [frame['seq'] for frame in frames])
            finally:
                await response.aclose()
        await self.clean()

    async def test_timeout_full_download_window_releases_admission(self):
        response = await self.tunnel.stream_request('GET', '/download', timeout=0.2)
        try:
            await asyncio.wait_for(response.wait_failed(), 2)
            with self.assertRaises(TunnelError) as error:
                await response.receive_chunk()
            self.assertEqual('UPSTREAM_TIMEOUT', error.exception.code)
        finally:
            await response.aclose()
        await self.clean()
        await self.healthy()

    async def test_reconnect_discards_old_window_and_does_not_replay(self):
        observer, _, changed = self.observe(self.client, 'stream.data')
        with observer:
            response = await self.tunnel.stream_request('GET', '/download')
            await self.reached(changed, 4)
            old = self.tunnel
            await self.client.stop()
            await asyncio.wait_for(old.wait_closed(), 2)
            with self.assertRaises(TunnelError):
                await response.receive_chunk()
            await self.client.start()
            self.tunnel = await self.registry.require('test')
            self.assertIsNot(old, self.tunnel)
            await response.aclose()  # stale cleanup must not damage new connection
            await self.healthy()
            self.assertFalse(self.tunnel._states)
            self.assertEqual(1, self.download_count, 'reconnect must not replay the interrupted request')
            result = await self.tunnel.request('GET', '/download')
            self.assertEqual(hashlib.sha256(self.payload).digest(), hashlib.sha256(result.body).digest())
            self.assertEqual(2, self.download_count)
        await self.clean()
