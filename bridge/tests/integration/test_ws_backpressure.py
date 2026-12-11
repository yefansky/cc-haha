import asyncio
import unittest
from unittest.mock import patch

from aiohttp import WSMsgType, web

from cc_haha_gateway.tunnel import TunnelError, TunnelRegistry
from cc_haha_tunnel.client import TunnelClient


class WSBackpressureIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.runners = []
        self.loop_errors = []
        asyncio.get_running_loop().set_exception_handler(lambda loop, ctx: self.loop_errors.append(ctx))
        self.registry = TunnelRegistry()
        app = web.Application()
        app.router.add_get('/ws', self.echo)
        app.router.add_get('/health', self.health)
        local = await self.serve(app)
        gateway = web.Application()
        gateway.router.add_get('/gateway/v1/tunnels/connect', self.connect)
        remote = await self.serve(gateway)
        self.client = TunnelClient(gateway_url=remote, access_key='test', upstream_url=local)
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

    async def health(self, request):
        return web.Response(body=b'ok')

    async def echo(self, request):
        ws = web.WebSocketResponse(compress=False)
        await ws.prepare(request)
        async for message in ws:
            if message.type == WSMsgType.TEXT:
                await ws.send_str(message.data)
        return ws

    async def asyncTearDown(self):
        await self.client.stop()
        for runner in reversed(self.runners):
            await runner.cleanup()
        await asyncio.sleep(0)
        self.assertFalse(self.client._streams)
        self.assertFalse(self.client._stream_tasks)
        self.assertFalse(self.tunnel._states)
        self.assertFalse(self.tunnel._control_tasks)
        self.assertEqual([], self.loop_errors)

    async def healthy(self):
        self.assertEqual(b'ok', (await self.tunnel.request('GET', '/health', timeout=1)).body)
        socket = await self.tunnel.ws_connect('/ws')
        await socket.send_str('other-stream')
        self.assertEqual('other-stream', (await socket.receive(timeout=1)).data)
        await socket.close()

    async def test_slow_gateway_consumer_does_not_block_shared_reader(self):
        slow = await self.tunnel.ws_connect('/ws')
        for i in range(4):
            # Send real transport frames while the gateway consumer is paused.
            await self.client._send({'type': 'ws.message', 'seq': i + 1, 'stream_id': slow.stream_id, 'kind': 'text', 'text': 'x' * 32768})
        async with asyncio.timeout(1):
            while slow._state.queue.qsize() < 4:
                await asyncio.sleep(0)
        self.assertEqual(4, slow._state.queue.qsize())
        await self.client._send({'type': 'ws.message', 'seq': 5, 'stream_id': slow.stream_id, 'kind': 'text', 'text': 'x' * 32768})
        async with asyncio.timeout(1):
            while slow._state.terminal is None:
                await asyncio.sleep(0)
        self.assertLessEqual(slow._state.queue.qsize(), 4)  # terminal cleanup may eagerly release payloads
        with self.assertRaises(TunnelError) as failure:
            await slow.receive(timeout=1)
        self.assertEqual('PROTOCOL_ERROR', failure.exception.code)
        await self.healthy()
        await slow.close()
        async with asyncio.timeout(1):
            while slow.stream_id in self.client._streams:
                await asyncio.sleep(0)

    async def test_slow_local_consumer_does_not_block_shared_reader(self):
        entered = asyncio.Event()
        original = self.client._ws_gateway_to_upstream
        slow_state = []
        async def blocked(state, upstream, **kwargs):
            if not slow_state:
                slow_state.append(state)
                entered.set()
                await asyncio.Event().wait()
            else:
                await original(state, upstream, **kwargs)
        with patch.object(self.client, '_ws_gateway_to_upstream', blocked):
            slow = await self.tunnel.ws_connect('/ws')
            await asyncio.wait_for(entered.wait(), 1)
            for i in range(4):
                # Deliberately bypass the producer window: this is a violating peer,
                # not a legal producer facing a slow consumer (covered separately).
                await self.tunnel._send({'type': 'ws.message', 'seq': i + 1, 'stream_id': slow.stream_id, 'kind': 'text', 'text': 'x' * 32768})
            async with asyncio.timeout(1):
                while slow_state[0].queue.qsize() < 4:
                    await asyncio.sleep(0)
            self.assertEqual(4, slow_state[0].queue.qsize())
            await self.tunnel._send({'type': 'ws.message', 'seq': 5, 'stream_id': slow.stream_id, 'kind': 'text', 'text': 'x' * 32768})
            with self.assertRaises(TunnelError) as failure:
                await slow.receive(timeout=2)
            self.assertEqual('PROTOCOL_ERROR', failure.exception.code)
            self.assertLessEqual(slow_state[0].queue.qsize(), 4)
            await self.healthy()
            await slow.close()
        self.assertFalse(self.client._failure)
