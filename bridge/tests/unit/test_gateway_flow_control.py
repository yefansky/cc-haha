"""Gateway delivery ownership and negotiated flow-control regressions."""

import asyncio
import json
import unittest
from types import SimpleNamespace

from aiohttp import WSMsgType
from cc_haha_gateway.protocol import CREDIT_WINDOW_CAPABILITY, ProtocolError, make_chunk

from cc_haha_gateway.tunnel import (
    GatewayTunnel, ReceivedChunk, ReceivedWSMessage, TunnelError, TunnelWSMessage,
)


class DeliveryLeaseTests(unittest.TestCase):
    def test_http_lease_acknowledges_only_on_delivery_and_once(self):
        acknowledgements = []
        lease = ReceivedChunk(b"body", 1, acknowledgements.append)
        self.assertEqual(b"body", lease.data)
        self.assertEqual(1, lease.seq)
        self.assertEqual([], acknowledgements)
        lease.delivered()
        lease.delivered()
        self.assertEqual([1], acknowledgements)


class Socket:
    def __init__(self):
        self.closed = False
        self.sent = []
        self.changed = asyncio.Event()
        self.incoming = asyncio.Queue()
        self.fail_credit = False

    async def send_str(self, payload):
        message = json.loads(payload)
        if self.fail_credit and message['type'] == 'stream.credit':
            raise ConnectionError('transport unavailable')
        self.sent.append(message)
        self.changed.set()

    async def close(self):
        self.closed = True

    async def receive(self):
        return await self.incoming.get()

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.receive()

    async def wait_frames(self, kind, count):
        async with asyncio.timeout(2):
            while True:
                found = [m for m in self.sent if m['type'] == kind]
                if len(found) >= count:
                    return found
                self.changed.clear()
                await self.changed.wait()


class GatewayFlowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.socket = Socket()
        self.tunnel = GatewayTunnel(self.socket)
        self.addAsyncCleanup(self.tunnel.close)

    async def http(self, body=None, timeout=None):
        task = asyncio.create_task(self.tunnel.stream_request('POST', '/', body=body, timeout=timeout))
        count = sum(m['type'] == 'http.request.start' for m in self.socket.sent)
        frames = await self.socket.wait_frames('http.request.start', count + 1)
        stream_id = frames[-1]['stream_id']
        state = self.tunnel._states[stream_id]
        self.tunnel._dispatch_http(stream_id, state, {
            'type': 'http.response.start', 'status': 200, 'headers': []})
        response = await task
        self.addAsyncCleanup(response.aclose)
        return stream_id, state, response

    async def ws(self):
        count = sum(m['type'] == 'ws.open' for m in self.socket.sent)
        task = asyncio.create_task(self.tunnel.ws_connect('/ws'))
        frames = await self.socket.wait_frames('ws.open', count + 1)
        stream_id = frames[-1]['stream_id']
        state = self.tunnel._states[stream_id]
        self.tunnel._dispatch_ws(state, {'type': 'ws.accept', 'stream_id': stream_id, 'headers': []})
        websocket = await task
        self.addAsyncCleanup(websocket.close)
        return stream_id, state, websocket

    def data(self, stream_id, state, seq, payload=b'x'):
        self.tunnel._dispatch_http(stream_id, state, make_chunk(stream_id, payload, seq=seq))

    async def test_http_upload_stops_reading_at_four_until_cumulative_credit(self):
        reads = []
        async def body():
            for i in range(6):
                reads.append(i)
                yield bytes([i])
        stream_id, state, response = await self.http(body())
        await self.socket.wait_frames('stream.data', 4)
        self.assertEqual([0, 1, 2, 3], reads)
        self.assertEqual(4, state.send_window.sent_seq)
        self.assertFalse(self.tunnel._send_lock.locked())
        self.tunnel._dispatch_http(stream_id, state, {'type': 'stream.credit', 'consumed': 1})
        await self.socket.wait_frames('stream.data', 5)
        self.assertEqual(5, len(reads))
        self.tunnel._dispatch_http(stream_id, state, {'type': 'stream.credit', 'consumed': 1})
        self.assertEqual(1, state.send_window.peer_consumed)
        self.tunnel._dispatch_http(stream_id, state, {'type': 'stream.credit', 'consumed': 4})
        ends = await self.socket.wait_frames('stream.end', 1)
        self.assertEqual(6, ends[-1]['last_seq'])
        self.assertEqual(list(range(1, 7)), [m['seq'] for m in self.socket.sent if m['type'] == 'stream.data'])

    async def test_dequeue_does_not_release_download_slot(self):
        stream_id, state, response = await self.http()
        for seq in range(1, 5):
            self.data(stream_id, state, seq)
        lease = await response.receive_chunk()
        self.assertEqual(3, state.queue.qsize())
        self.assertEqual(0, state.receive_window.local_consumed)
        self.assertEqual(0, self.tunnel._credit_pump.pending_count)
        lease.delivered()
        lease.delivered()
        self.assertEqual(1, state.receive_window.local_consumed)
        credit = await self.socket.wait_frames('stream.credit', 1)
        self.assertEqual(1, credit[-1]['consumed'])
        self.data(stream_id, state, 5)
        self.assertIsNone(state.terminal)
        self.assertEqual(4, state.queue.qsize())

    async def test_http_compat_iterator_acknowledges_previous_only(self):
        stream_id, state, response = await self.http()
        self.data(stream_id, state, 1, b'a')
        self.data(stream_id, state, 2, b'b')
        self.tunnel._dispatch_http(stream_id, state, {'type': 'stream.end', 'last_seq': 2})
        self.assertEqual(b'a', await anext(response))
        self.assertEqual(0, state.receive_window.local_consumed)
        self.assertEqual(b'b', await anext(response))
        self.assertEqual(1, state.receive_window.local_consumed)
        with self.assertRaises(StopAsyncIteration):
            await anext(response)
        self.assertEqual(2, state.receive_window.local_consumed)
        self.assertEqual(0, self.tunnel._http_inflight)

    async def test_end_bypasses_full_receive_queue_and_is_drained(self):
        stream_id, state, response = await self.http()
        for seq in range(1, 5):
            self.data(stream_id, state, seq)
        self.tunnel._dispatch_http(stream_id, state, {'type': 'stream.end', 'last_seq': 4})
        self.assertTrue(state.ended)
        self.assertEqual(b'xxxx', b''.join([c async for c in response]))

    async def test_empty_end_does_not_need_credit(self):
        stream_id, state, response = await self.http()
        ends = await self.socket.wait_frames('stream.end', 1)
        self.assertEqual(0, ends[-1]['last_seq'])
        self.tunnel._dispatch_http(stream_id, state, {'type': 'stream.end', 'last_seq': 0})
        self.assertIsNone(await response.receive_chunk())

    async def test_bad_sequence_and_credit_fail_only_their_http_stream(self):
        for frame in ({'type': 'stream.credit', 'consumed': 1},
                      {'type': 'stream.end', 'last_seq': 1}):
            stream_id, state, response = await self.http()
            self.tunnel._dispatch_http(stream_id, state, frame)
            with self.assertRaises(TunnelError) as error:
                await response.receive_chunk()
            self.assertEqual('PROTOCOL_ERROR', error.exception.code)
            self.assertFalse(self.tunnel.closed)
        stream_id, state, response = await self.http()
        self.data(stream_id, state, 2)
        with self.assertRaises(TunnelError):
            await response.receive_chunk()

    async def test_oversending_peer_fails_without_hidden_fifth_slot(self):
        stream_id, state, response = await self.http()
        for seq in range(1, 5):
            self.data(stream_id, state, seq)
        lease = await response.receive_chunk()
        self.data(stream_id, state, 5)
        with self.assertRaises(TunnelError):
            await response.receive_chunk()
        lease.delivered()
        self.assertEqual(0, state.receive_window.local_consumed)
        self.assertEqual(0, self.tunnel._credit_pump.pending_count)

    async def test_cancel_wakes_blocked_http_upload_and_releases_admission(self):
        stream_id, state, response = await self.http(b'x' * (5 * 65536))
        await self.socket.wait_frames('stream.data', 4)
        await response.aclose()
        self.assertTrue(response._upload.done())
        self.assertEqual(0, self.tunnel._http_inflight)
        self.assertNotIn(stream_id, self.tunnel._states)
        self.assertEqual(0, self.tunnel._credit_pump.pending_count)

    async def test_cancel_at_window_wait_closes_original_body_generator(self):
        exited = asyncio.Event()
        async def body():
            try:
                for _ in range(6):
                    yield b'x'
            finally:
                exited.set()
        _, _, response = await self.http(body())
        await self.socket.wait_frames('stream.data', 4)
        self.assertFalse(exited.is_set())
        await response.aclose()
        self.assertTrue(exited.is_set())

    async def test_absolute_http_deadline_still_applies_to_window_wait(self):
        stream_id, state, response = await self.http(b'x' * (5 * 65536), timeout=.05)
        await self.socket.wait_frames('stream.data', 4)
        await asyncio.wait_for(response.wait_failed(), 1)
        with self.assertRaises(TunnelError) as error:
            await response.receive_chunk()
        self.assertEqual('UPSTREAM_TIMEOUT', error.exception.code)

    async def test_ws_reservation_can_precede_browser_read_and_close_wakes_wait(self):
        stream_id, state, websocket = await self.ws()
        for i in range(4):
            reservation = await websocket.reserve_send()
            await websocket.send_str(str(i), reservation=reservation)
        waiting = asyncio.create_task(websocket.reserve_send())
        await asyncio.sleep(0)
        self.assertFalse(waiting.done())
        self.assertFalse(self.tunnel._send_lock.locked())
        await websocket.close(code=1009, reason='limit')
        with self.assertRaises(TunnelError):
            await waiting
        self.assertEqual(1009, self.socket.sent[-1]['code'])

    async def test_ws_send_credit_and_compat_delivery(self):
        stream_id, state, websocket = await self.ws()
        for _ in range(4):
            await websocket.send_bytes(b'a')
        sending = asyncio.create_task(websocket.send_bytes(b'b'))
        await asyncio.sleep(0)
        self.assertFalse(sending.done())
        self.tunnel._dispatch_ws(state, {'type': 'stream.credit', 'stream_id': stream_id, 'consumed': 1})
        await asyncio.wait_for(sending, 1)
        for seq in (1, 2):
            self.tunnel._dispatch_ws(state, {'type': 'ws.message', 'stream_id': stream_id,
                                            'kind': 'text', 'text': str(seq), 'seq': seq})
        self.assertEqual('1', (await websocket.receive()).data)
        self.assertEqual(0, state.receive_window.local_consumed)
        self.assertEqual('2', (await websocket.receive()).data)
        self.assertEqual(1, state.receive_window.local_consumed)
        self.tunnel._dispatch_ws(state, {'type': 'ws.close', 'stream_id': stream_id, 'code': 1009})
        self.assertEqual(1009, (await websocket.receive()).code)
        self.assertEqual(2, state.receive_window.local_consumed)

    async def test_ws_explicit_delivery_and_close_lease(self):
        stream_id, state, websocket = await self.ws()
        self.tunnel._dispatch_ws(state, {'type': 'ws.message', 'stream_id': stream_id,
                                        'kind': 'text', 'text': 'a', 'seq': 1})
        lease = await websocket.receive_message()
        self.assertEqual(1, lease.seq)
        self.assertEqual(0, state.receive_window.local_consumed)
        lease.delivered()
        self.assertEqual(1, state.receive_window.local_consumed)
        self.tunnel._dispatch_ws(state, {'type': 'ws.close', 'stream_id': stream_id, 'code': 1009})
        close = await websocket.receive_message()
        self.assertIsNone(close.seq)
        close.delivered()
        self.assertEqual(1, state.receive_window.local_consumed)

    async def test_invalid_ws_payload_releases_external_reservation(self):
        stream_id, state, websocket = await self.ws()
        reservation = await websocket.reserve_send()
        with self.assertRaises(TunnelError):
            await websocket.send_bytes(b'x' * 32769, reservation=reservation)
        self.assertEqual(0, state.send_window.reserved)
        self.assertEqual(0, state.send_window.sent_seq)

    async def test_single_pump_and_transport_failure_closes_tunnel(self):
        stream_id, state, response = await self.http()
        pump_task = self.tunnel._credit_task
        await self.ws()
        self.assertIs(pump_task, self.tunnel._credit_task)
        self.socket.fail_credit = True
        self.data(stream_id, state, 1)
        (await response.receive_chunk()).delivered()
        await asyncio.wait_for(self.tunnel.wait_closed(), 1)
        await asyncio.wait_for(pump_task, 1)
        self.assertTrue(self.socket.closed)
        self.assertFalse(self.tunnel._states)

    async def test_invalid_wire_sequence_isolated_and_reader_keeps_other_stream(self):
        bad_id, bad_state, bad_response = await self.http()
        good_id, good_state, good_response = await self.http()
        self.tunnel._reader_task = asyncio.create_task(self.tunnel._read_loop())
        for message in (
            {**make_chunk(bad_id, b'bad', seq=1), 'seq': True},
            make_chunk(good_id, b'good', seq=1),
            {'type': 'stream.end', 'stream_id': good_id, 'last_seq': 1},
        ):
            await self.socket.incoming.put(SimpleNamespace(type=WSMsgType.TEXT, data=json.dumps(message)))
        with self.assertRaises(TunnelError) as error:
            await asyncio.wait_for(bad_response.receive_chunk(), 1)
        self.assertEqual('PROTOCOL_ERROR', error.exception.code)
        self.assertEqual(b'good', b''.join([c async for c in good_response]))
        self.assertFalse(self.tunnel.closed)

    async def test_waiting_http_does_not_prevent_another_stream_or_ws(self):
        first_id, first_state, first_response = await self.http(b'x' * (5 * 65536))
        await self.socket.wait_frames('stream.data', 4)
        other_id, other_state, other_response = await self.http()
        self.data(other_id, other_state, 1, b'other')
        self.tunnel._dispatch_http(other_id, other_state, {'type': 'stream.end', 'last_seq': 1})
        self.assertEqual(b'other', b''.join([c async for c in other_response]))
        _, _, websocket = await self.ws()
        await websocket.send_str('still alive')
        self.assertEqual(4, first_state.send_window.sent_seq)
        self.assertFalse(first_response._upload.done())

    async def test_ws_no_deadline_does_not_inherit_http_timeout(self):
        from dataclasses import replace
        self.tunnel.limits = replace(self.tunnel.limits, http_timeout=.001)
        _, state, websocket = await self.ws()
        for _ in range(4):
            await websocket.send_str('x')
        waiting = asyncio.create_task(websocket.reserve_send())
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(waiting), .02)
        self.assertFalse(waiting.done())
        await websocket.close()
        with self.assertRaises(TunnelError):
            await waiting

    async def test_late_lease_cannot_acknowledge_successor_or_revive_stream(self):
        stream_id, state, response = await self.http()
        self.data(stream_id, state, 1)
        lease = await response.receive_chunk()
        await response.aclose()
        next_id, next_state, _ = await self.http()
        lease.delivered()
        self.assertNotEqual(stream_id, next_id)
        self.assertEqual(0, next_state.receive_window.local_consumed)
        self.assertEqual(0, self.tunnel._credit_pump.pending_count)

    async def test_cancel_pending_ws_open_notifies_peer_and_releases_admission(self):
        task = asyncio.create_task(self.tunnel.ws_connect('/ws'))
        frames = await self.socket.wait_frames('ws.open', 1)
        stream_id = frames[0]['stream_id']
        state = self.tunnel._states[stream_id]
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertNotIn(stream_id, self.tunnel._states)
        self.assertEqual(0, self.tunnel._ws_cleanup_count)
        self.assertTrue(state.cleanup.done())
        self.assertEqual(stream_id, (await self.socket.wait_frames('cancel', 1))[-1]['stream_id'])

    async def test_ws_invalid_credit_does_not_close_other_stream(self):
        bad_id, bad_state, bad_ws = await self.ws()
        good_id, good_state, good_ws = await self.ws()
        self.tunnel._reader_task = asyncio.create_task(self.tunnel._read_loop())
        for message in (
            {'type': 'stream.credit', 'stream_id': bad_id, 'consumed': 1},
            {'type': 'ws.message', 'stream_id': good_id, 'kind': 'text', 'text': 'healthy', 'seq': 1},
        ):
            await self.socket.incoming.put(SimpleNamespace(type=WSMsgType.TEXT, data=json.dumps(message)))
        with self.assertRaises(TunnelError) as error:
            await asyncio.wait_for(bad_ws.receive_message(), 1)
        self.assertEqual('PROTOCOL_ERROR', error.exception.code)
        lease = await asyncio.wait_for(good_ws.receive_message(), 1)
        self.assertEqual('healthy', lease.message.data)
        lease.delivered()
        self.assertFalse(self.tunnel.closed)

    async def test_tunnel_shutdown_wakes_reserved_ws_producer_and_stops_pump(self):
        _, state, websocket = await self.ws()
        for _ in range(4):
            await websocket.send_str('x')
        waiting = asyncio.create_task(websocket.reserve_send())
        await asyncio.sleep(0)
        await self.tunnel.close()
        with self.assertRaises(TunnelError):
            await waiting
        self.assertTrue(self.tunnel._credit_task.done())
        self.assertFalse(self.tunnel._states)
        self.assertEqual(0, self.tunnel._credit_pump.pending_count)

    async def test_missing_capability_is_rejected_and_ready_confirms_subset(self):
        for capabilities in (['http'], ['http', CREDIT_WINDOW_CAPABILITY]):
            socket = Socket()
            await socket.incoming.put(SimpleNamespace(type=WSMsgType.TEXT, data=json.dumps({
                'type': 'hello', 'protocol_version': 1, 'client_version': 'test',
                'capabilities': capabilities})))
            if CREDIT_WINDOW_CAPABILITY not in capabilities:
                with self.assertRaises(ProtocolError):
                    await GatewayTunnel.accept(socket)
                self.assertTrue(socket.closed)
                self.assertEqual('PROTOCOL_ERROR', socket.sent[0]['code'])
            else:
                tunnel = await GatewayTunnel.accept(socket)
                try:
                    ready = socket.sent[0]
                    self.assertEqual(set(capabilities), set(ready['capabilities']))
                finally:
                    await tunnel.close()

    def test_ws_data_lease_acknowledges_only_on_delivery_and_once(self):
        acknowledgements = []
        message = TunnelWSMessage("text", "payload")
        lease = ReceivedWSMessage(message, 2, acknowledgements.append)
        self.assertIs(message, lease.message)
        self.assertEqual([], acknowledgements)
        lease.delivered()
        lease.delivered()
        self.assertEqual([2], acknowledgements)

    def test_ws_close_lease_does_not_acknowledge_a_data_slot(self):
        acknowledgements = []
        lease = ReceivedWSMessage(
            TunnelWSMessage("close", code=1009, reason="too large"),
            None, acknowledgements.append,
        )
        lease.delivered()
        lease.delivered()
        self.assertIsNone(lease.seq)
        self.assertEqual(1009, lease.message.code)
        self.assertEqual([], acknowledgements)
