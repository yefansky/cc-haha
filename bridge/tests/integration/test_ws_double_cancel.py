"""A real H5 101 response must survive neither double cancellation nor GC.

The gateway control sender is recorded locally; the upstream HTTP upgrade,
WebSocket receive loop, and response/transport ownership are real aiohttp.
Only the close entry is gated, without replacing its cleanup implementation.
"""
import asyncio
import gc
import unittest
import warnings
import weakref
from unittest.mock import AsyncMock, patch

from aiohttp import ClientSession, ClientWebSocketResponse, web

from cc_haha_tunnel.client import TunnelClient, _WSInbound


class WebSocketDoubleCancelTests(unittest.IsolatedAsyncioTestCase):
    async def test_second_cancel_during_close_releases_real_101_response(self):
        await self.exercise_double_cancel('close')

    async def test_second_cancel_during_relay_gather_releases_real_101_response(self):
        await self.exercise_double_cancel('gather')

    async def exercise_double_cancel(self, phase):
        loop = asyncio.get_running_loop()
        previous_handler = loop.get_exception_handler()
        loop_errors = []
        loop.set_exception_handler(lambda _, context: loop_errors.append(context))
        server_closed = asyncio.Event()
        connected = asyncio.Event()
        close_entered = asyncio.Event()
        close_cancelled = asyncio.Event()
        upstreams = []
        runner = None
        client = None
        task = None

        async def h5(request):
            socket = web.WebSocketResponse(compress=False)
            await socket.prepare(request)
            try:
                async for _ in socket:
                    pass
            finally:
                server_closed.set()
            return socket

        with warnings.catch_warnings(record=True) as observed:
            warnings.simplefilter('always', ResourceWarning)
            try:
                app = web.Application()
                app.router.add_get('/ws', h5)
                runner = web.AppRunner(app, access_log=None, handler_cancellation=True)
                await runner.setup()
                await web.TCPSite(runner, '127.0.0.1', 0).start()
                client = TunnelClient(
                    gateway_url='http://127.0.0.1:1', access_key='test-only-key',
                    upstream_url=f'http://127.0.0.1:{runner.addresses[0][1]}',
                )
                client._session = ClientSession()
                client._send = AsyncMock()
                stream_id = 'double_cancel_real_upstream'
                state = _WSInbound()
                client._streams[stream_id] = state
                original_receive = client._ws_upstream_to_gateway
                original_close = ClientWebSocketResponse.close

                async def record_upstream(sid, upstream):
                    upstreams.append(upstream)
                    connected.set()
                    try:
                        return await original_receive(sid, upstream)
                    except asyncio.CancelledError:
                        if phase == 'gather':
                            # Parent is gathering this cancelled relay. A second
                            # parent cancellation must not skip response cleanup.
                            close_entered.set()
                            try:
                                await asyncio.Event().wait()
                            except asyncio.CancelledError:
                                close_cancelled.set()
                                raise
                        raise

                async def gated_close(upstream, *args, **kwargs):
                    if phase == 'close' and upstreams and upstream is upstreams[0]:
                        close_entered.set()
                        try:
                            await asyncio.Event().wait()
                        except asyncio.CancelledError:
                            close_cancelled.set()
                            raise
                    return await original_close(upstream, *args, **kwargs)

                with patch.object(client, '_ws_upstream_to_gateway', record_upstream), \
                        patch.object(ClientWebSocketResponse, 'close', gated_close):
                    task = client._spawn(client._forward_websocket(
                        stream_id, state, {'target': '/ws', 'headers': [], 'protocols': []},
                    ))
                    state.task = task
                    await asyncio.wait_for(connected.wait(), 2)
                    response = upstreams[0]._response
                    response_ref = weakref.ref(response)
                    self.assertEqual(101, response.status)
                    self.assertFalse(response.closed)
                    task.cancel()  # first cancellation enters the owner's finally
                    await asyncio.wait_for(close_entered.wait(), 2)
                    self.assertFalse(response.closed, 'barrier must precede response release')
                    task.cancel()  # second cancellation interrupts awaited close
                    await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 2)
                    self.assertTrue(close_cancelled.is_set())
                    self.assertEqual(2, task.cancelling())
                    self.assertTrue(task.cancelled(), 'cleanup must not swallow cancellation')
                    self.assertTrue(response.closed, 'double cancellation leaked the real 101 response')
                    self.assertIsNone(response.connection)
                    self.assertNotIn(stream_id, client._streams)
                    async with asyncio.timeout(0.2):
                        while client._stream_tasks:
                            await asyncio.sleep(0)
                    self.assertFalse(client._stream_tasks)
                    self.assertFalse(client._ws_controls)
                    await asyncio.wait_for(server_closed.wait(), 2)

                # Drop owners before collecting; retaining response would make a
                # no-warning assertion meaningless. Do not manually close it here.
                state.task = None
                task = None
                del response
                upstreams.clear()
                await client.stop()
                await runner.cleanup()
                runner = None
                gc.collect()
                await asyncio.sleep(0)
                gc.collect()
                self.assertIsNone(response_ref(), 'response remained retained after complete cleanup')
                self.assertEqual([], loop_errors)
                resource_warnings = [str(item.message) for item in observed
                                     if issubclass(item.category, ResourceWarning)]
                self.assertEqual([], resource_warnings)
            finally:
                # Failure-path fixture cleanup happens only after the production
                # ownership assertions; it cannot make a broken owner pass.
                if task is not None and not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                for upstream in upstreams:
                    upstream._response.close()
                if client is not None:
                    await client.stop()
                if runner is not None:
                    await runner.cleanup()
                loop.set_exception_handler(previous_handler)
