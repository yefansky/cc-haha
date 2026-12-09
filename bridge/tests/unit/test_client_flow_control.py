"""Client-side delivery timing and bounded producer contracts."""
import asyncio
import unittest
from types import SimpleNamespace

from aiohttp import WSMsgType

from cc_haha_gateway.flow_control import CreditPump, FlowClosedError
from cc_haha_gateway.protocol import ProtocolError, make_chunk
from cc_haha_tunnel.client import TunnelClient, _HTTPInbound, _WSInbound


SID = "client_flow_test_0001"


class ClientFlowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TunnelClient(gateway_url="http://127.0.0.1:1", access_key="private", upstream_url="http://127.0.0.1:2")
        self.frames = []
        async def send(frame):
            self.frames.append(frame)
        self.client._send = send
        self.client._credit_pump = CreditPump(send)

    async def asyncTearDown(self):
        await self.client.stop()

    def register(self, state):
        self.client._register_flow(SID)
        self.client._streams[SID] = state
        return state

    async def test_http_sequence_end_and_credit(self):
        state = self.register(_HTTPInbound(asyncio.Queue(maxsize=4)))
        for seq in range(1, 5):
            await self.client._dispatch(make_chunk(SID, b"data", seq=seq))
        self.assertEqual(state.queue.qsize(), 4)
        self.assertEqual(state.receiving.local_consumed, 0)
        await self.client._dispatch({"type": "stream.end", "stream_id": SID, "last_seq": 4})
        self.assertTrue(state.ended)
        with self.assertRaises(ProtocolError):
            await self.client._dispatch({"type": "stream.end", "stream_id": SID, "last_seq": 4})

    async def test_cumulative_credit_does_not_double_release(self):
        state = self.register(_WSInbound())
        for _ in range(4):
            (await state.sending.reserve()).commit()
        for consumed in (1, 1, 0):
            await self.client._dispatch({"type": "stream.credit", "stream_id": SID, "consumed": consumed})
        self.assertEqual(state.sending.peer_consumed, 1)
        with self.assertRaises(ProtocolError):
            await self.client._dispatch({"type": "stream.credit", "stream_id": SID, "consumed": 5})

    async def test_ws_reserve_before_read_and_idle_has_no_deadline(self):
        state = self.register(_WSInbound())
        read_count = 0
        fourth = asyncio.Event()
        fifth = asyncio.Event()
        async def receive():
            nonlocal read_count
            read_count += 1
            if read_count == 4:
                fourth.set()
            if read_count == 5:
                fifth.set()
            return SimpleNamespace(type=WSMsgType.TEXT, data="hello")
        task = asyncio.create_task(self.client._ws_upstream_to_gateway(SID, SimpleNamespace(receive=receive)))
        try:
            await asyncio.wait_for(fourth.wait(), 1)
            with self.assertRaises(TimeoutError):
                await asyncio.wait_for(fifth.wait(), 0.03)
            self.assertEqual(read_count, 4)
            self.assertFalse(task.done())
            state.sending.apply_credit(1)
            await asyncio.wait_for(fifth.wait(), 1)
            self.assertEqual([f["seq"] for f in self.frames], [1, 2, 3, 4, 5])
            self.client._release_flow(SID, state)
            with self.assertRaises(FlowClosedError):
                await task
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_ws_delivery_ack_only_after_local_send(self):
        state = self.register(_WSInbound())
        entered, release = asyncio.Event(), asyncio.Event()
        async def send_str(value):
            entered.set()
            await release.wait()
        async def close(**kwargs):
            pass
        upstream = SimpleNamespace(send_str=send_str, close=close)
        await self.client._dispatch({"type": "ws.message", "stream_id": SID, "kind": "text", "text": "x", "seq": 1})
        task = asyncio.create_task(self.client._ws_gateway_to_upstream(state, upstream, stream_id=SID))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            self.assertEqual(state.receiving.local_consumed, 0)
            self.assertEqual(self.client._credit_pump.pending_count, 0)
            release.set()
            # The next terminal operation is an event barrier after delivery.
            await self.client._dispatch({"type": "ws.close", "stream_id": SID, "code": 1000})
            await asyncio.wait_for(task, 1)
            self.assertEqual(state.receiving.local_consumed, 1)
            self.assertEqual(self.client._credit_pump.pending_count, 1)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_cancel_wakes_window_and_discards_pending(self):
        state = self.register(_HTTPInbound(asyncio.Queue(maxsize=4)))
        for _ in range(4):
            (await state.sending.reserve()).commit()
        waiting = asyncio.create_task(state.sending.reserve())
        state.receiving.accept(1)
        self.client._delivered(SID, state, 1)
        await self.client._dispatch({"type": "cancel", "stream_id": SID})
        with self.assertRaises(FlowClosedError):
            await waiting
        self.assertEqual(self.client._credit_pump.pending_count, 0)

    async def test_late_release_cannot_remove_successor(self):
        old = self.register(_WSInbound())
        self.client._release_flow(SID, old)
        new = self.register(_WSInbound())
        self.client._release_flow(SID, old)
        self.assertIs(self.client._streams[SID], new)

    async def test_pump_failure_closes_client(self):
        async def fail(frame):
            raise OSError("transport failure")
        pump = CreditPump(fail)
        self.client._credit_pump = pump
        state = self.register(_WSInbound())
        state.receiving.accept(1)
        self.client._delivered(SID, state, 1)
        task = asyncio.create_task(self.client._run_credit_pump(pump))
        self.client._credit_task = task
        await asyncio.wait_for(task, 1)
        self.assertIsNotNone(self.client._failure)
        self.assertFalse(self.client._streams)
        self.assertEqual(pump.pending_count, 0)

    async def test_http_yield_resume_and_download_window(self):
        state = self.register(_HTTPInbound(asyncio.Queue(maxsize=4)))
        state.deadline = asyncio.get_running_loop().time() + 2
        await self.client._dispatch(make_chunk(SID, b"upload", seq=1))
        await self.client._dispatch({"type": "stream.end", "stream_id": SID, "last_seq": 1})
        fourth, fifth = asyncio.Event(), asyncio.Event()
        reads = 0
        test = self
        class Content:
            async def read(self, maximum):
                nonlocal reads
                reads += 1
                if reads == 4:
                    fourth.set()
                if reads == 5:
                    fifth.set()
                return b"response" if reads <= 5 else b""
        class Response:
            status = 200
            raw_headers = []
            headers = {}
            content = Content()
            async def __aenter__(self):
                return self
            async def __aexit__(self, *args):
                pass
        class Session:
            closed = False
            def request(self, *args, **kwargs):
                source = kwargs["data"]
                class Exchange(Response):
                    async def __aenter__(self):
                        test.assertEqual(await anext(source), b"upload")
                        test.assertEqual(state.receiving.local_consumed, 0)
                        with test.assertRaises(StopAsyncIteration):
                            await anext(source)
                        test.assertEqual(state.receiving.local_consumed, 1)
                        return self
                return Exchange()
        self.client._require_session = lambda: Session()
        task = asyncio.create_task(self.client._forward_http(SID, state, {"method": "POST", "target": "/", "headers": []}))
        try:
            await asyncio.wait_for(fourth.wait(), 1)
            with self.assertRaises(TimeoutError):
                await asyncio.wait_for(fifth.wait(), 0.03)
            self.assertEqual(reads, 4)
            state.sending.apply_credit(4)
            await asyncio.wait_for(task, 1)
            self.assertEqual([f["seq"] for f in self.frames if f["type"] == "stream.data"], [1, 2, 3, 4, 5])
            self.assertEqual(self.frames[-1]["last_seq"], 5)
            self.assertNotIn(SID, self.client._streams)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_http_absolute_deadline_ends_credit_wait(self):
        state = self.register(_HTTPInbound(asyncio.Queue(maxsize=4)))
        deadline = asyncio.get_running_loop().time() + 0.03
        for _ in range(4):
            (await state.sending.reserve(deadline=deadline)).commit()
        with self.assertRaises(TimeoutError):
            await state.sending.reserve(deadline=deadline)

    async def test_ws_cancelled_local_write_never_acknowledges(self):
        state = self.register(_WSInbound())
        entered = asyncio.Event()
        async def send_str(value):
            entered.set()
            await asyncio.Event().wait()
        await self.client._dispatch({"type": "ws.message", "stream_id": SID, "kind": "text", "text": "x", "seq": 1})
        task = asyncio.create_task(self.client._ws_gateway_to_upstream(state, SimpleNamespace(send_str=send_str), stream_id=SID))
        await asyncio.wait_for(entered.wait(), 1)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(state.receiving.local_consumed, 0)
        self.assertEqual(self.client._credit_pump.pending_count, 0)

    async def test_pending_credit_coalesces_and_late_delivery_is_ignored(self):
        state = self.register(_HTTPInbound(asyncio.Queue(maxsize=4)))
        for seq in range(1, 5):
            state.receiving.accept(seq)
            self.client._delivered(SID, state, seq)
        self.assertEqual(self.client._credit_pump.pending_count, 1)
        self.client._release_flow(SID, state)
        self.client._delivered(SID, state, 4)
        self.assertEqual(self.client._credit_pump.pending_count, 0)
