import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from cc_haha_gateway.tunnel import GatewayTunnel, GatewayWebSocket, TunnelError, _WSState
from cc_haha_tunnel.client import TunnelClient, _WSInbound
from cc_haha_gateway.protocol import ProtocolError


class WSBackpressureTests(unittest.IsolatedAsyncioTestCase):
    def gateway(self):
        tunnel = GatewayTunnel(SimpleNamespace(closed=False, send_str=AsyncMock(), close=AsyncMock()))
        head = asyncio.get_running_loop().create_future()
        head.set_result({'headers': [], 'protocol': None})
        state = _WSState(head)
        tunnel._states['slow'] = state
        return tunnel, state, GatewayWebSocket(tunnel, 'slow', state, head.result())

    async def test_gateway_overflow_terminates_only_one_stream(self):
        tunnel, state, socket = self.gateway()
        failed = asyncio.create_task(socket.wait_failed())
        for i in range(5):
            try:
                tunnel._dispatch_ws(state, {'type': 'ws.message', 'seq': i + 1, 'stream_id': 'slow', 'kind': 'text', 'text': str(i)})
            except ProtocolError as exc:
                # Mirror the reader's stream-error boundary; wire isolation is
                # independently asserted by test_ws_backpressure integration.
                self.assertEqual(4, i)
                tunnel._fail_ws('slow', state, TunnelError(exc.code, str(exc)))
        self.assertLessEqual(state.queue.qsize(), 4)
        with self.assertRaises(TunnelError) as error:
            await socket.receive(timeout=1)
        self.assertEqual('PROTOCOL_ERROR', error.exception.code)
        await asyncio.wait_for(failed, 0.2)
        with self.assertRaises(TunnelError):
            await socket.send_str('must not send after failure')
        self.assertFalse(tunnel.closed)
        self.assertNotIn('slow', tunnel._states)
        await socket.close()
        await socket.close()
        await tunnel.close()
        # Python 3.12 may resume an already-completed task's awaiter before
        # its set.discard done callback. Require bounded cleanup, not ordering
        # between two callbacks scheduled for the same loop turn.
        self.assertTrue(all(task.done() for task in tunnel._control_tasks))
        async with asyncio.timeout(0.2):
            while tunnel._control_tasks:
                await asyncio.sleep(0)
        self.assertFalse(tunnel._control_tasks)

    async def test_gateway_full_queue_preserves_normal_close(self):
        tunnel, state, socket = self.gateway()
        for i in range(4):
            tunnel._dispatch_ws(state, {'type': 'ws.message', 'seq': i + 1, 'stream_id': 'slow', 'kind': 'text', 'text': str(i)})
        tunnel._dispatch_ws(state, {'type': 'ws.close', 'stream_id': 'slow', 'code': 1013, 'reason': 'later'})
        for i in range(4):
            self.assertEqual(str(i), (await socket.receive(timeout=1)).data)
        closed = await socket.receive(timeout=1)
        self.assertEqual((1013, 'later'), (closed.code, closed.reason))
        await tunnel.close()

    async def test_transport_error_wakes_full_gateway_queue(self):
        tunnel, state, socket = self.gateway()
        for i in range(4):
            tunnel._dispatch_ws(state, {'type': 'ws.message', 'seq': i + 1, 'stream_id': 'slow', 'kind': 'text', 'text': str(i)})
        await tunnel._mark_closed(TunnelError('DEVICE_OFFLINE', 'offline'))
        with self.assertRaises(TunnelError):
            await socket.receive(timeout=1)
        self.assertFalse(tunnel._states)

    async def test_client_overflow_is_nonblocking_and_cleanup_is_bounded(self):
        client = TunnelClient(gateway_url='http://127.0.0.1:1', access_key='test', upstream_url='http://127.0.0.1:2')
        client._send = AsyncMock()
        state = _WSInbound()
        state.task = client._spawn(asyncio.Event().wait())
        client._streams['slow'] = state
        for i in range(5):
            try:
                await asyncio.wait_for(client._dispatch({'type': 'ws.message', 'seq': i + 1, 'stream_id': 'slow', 'kind': 'text', 'text': str(i)}), 0.2)
            except ProtocolError as exc:
                self.assertEqual(4, i)
                client._fail_ws('slow', state, exc.code)
        self.assertLessEqual(state.queue.qsize(), 4)
        await asyncio.sleep(0)
        self.assertTrue(state.task.done())
        self.assertNotIn('slow', client._streams)
        await client._cancel_streams()
        self.assertFalse(client._stream_tasks)

    async def test_client_full_queue_preserves_close_after_data(self):
        client = TunnelClient(gateway_url='http://127.0.0.1:1', access_key='test', upstream_url='http://127.0.0.1:2')
        state = _WSInbound()
        client._streams['slow'] = state
        for i in range(4):
            await client._dispatch({'type': 'ws.message', 'seq': i + 1, 'stream_id': 'slow', 'kind': 'text', 'text': str(i)})
        await client._dispatch({'type': 'ws.close', 'stream_id': 'slow', 'code': 1001, 'reason': 'leaving'})
        upstream = SimpleNamespace(send_str=AsyncMock(), close=AsyncMock())
        await asyncio.wait_for(client._ws_gateway_to_upstream(state, upstream), 1)
        self.assertEqual(4, upstream.send_str.await_count)
        upstream.close.assert_awaited_once_with(code=1001, message=b'leaving')
        await client.stop()
