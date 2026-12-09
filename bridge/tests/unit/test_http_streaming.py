import asyncio
import unittest
from dataclasses import replace

from cc_haha_gateway.protocol import make_chunk
from cc_haha_gateway.tunnel import GatewayTunnel, TunnelError, TunnelHTTPBusyError


class Socket:
    closed = False

    async def send_str(self, payload):
        pass

    async def close(self):
        self.closed = True


class HTTPStreamingTests(unittest.IsolatedAsyncioTestCase):
    async def test_admission_precedes_body_iteration(self):
        tunnel = GatewayTunnel(Socket())
        tunnel._http_inflight = 32
        async def body():
            self.fail('rejected body was read')
            yield b'never'
        with self.assertRaises(TunnelHTTPBusyError):
            await tunnel.stream_request('POST', '/echo', body=body())

    async def test_full_queue_keeps_terminal_separate_and_isolates_stream(self):
        tunnel = GatewayTunnel(Socket())
        task = asyncio.create_task(tunnel.stream_request('GET', '/stream'))
        while not tunnel._states:
            await asyncio.sleep(0)
        stream_id, state = next(iter(tunnel._states.items()))
        tunnel._dispatch_http(stream_id, state, {
            'type': 'http.response.start', 'status': 200, 'headers': []})
        response = await task
        for seq in range(1, 5):
            tunnel._dispatch_http(stream_id, state, make_chunk(stream_id, b'x' * 65536, seq=seq))
        self.assertEqual(4, state.queue.qsize())
        tunnel._dispatch_http(stream_id, state, make_chunk(stream_id, b'overflow', seq=5))
        with self.assertRaises(TunnelError) as error:
            await anext(response)
        self.assertEqual('PROTOCOL_ERROR', error.exception.code)
        self.assertFalse(tunnel.closed)
        await response.aclose()
        self.assertEqual(0, tunnel._http_inflight)
        self.assertFalse(tunnel._states)
        await tunnel.close()

    async def test_end_fits_when_all_four_data_slots_are_full(self):
        tunnel = GatewayTunnel(Socket())
        task = asyncio.create_task(tunnel.stream_request('GET', '/'))
        while not tunnel._states:
            await asyncio.sleep(0)
        stream_id, state = next(iter(tunnel._states.items()))
        tunnel._dispatch_http(stream_id, state, {'type': 'http.response.start', 'status': 200, 'headers': []})
        response = await task
        for seq in range(1, 5):
            tunnel._dispatch_http(stream_id, state, make_chunk(stream_id, b'chunk', seq=seq))
        tunnel._dispatch_http(stream_id, state, {'type': 'stream.end', 'last_seq': 4})
        self.assertEqual(4, state.queue.qsize())
        self.assertEqual(b'chunk' * 4, b''.join([chunk async for chunk in response]))
        await response.aclose()
        self.assertEqual(0, tunnel._http_inflight)
        await tunnel.close()

    async def test_response_size_exact_boundaries(self):
        for size in (7, 8, 9):
            with self.subTest(size=size):
                tunnel = GatewayTunnel(Socket())
                tunnel.limits = replace(tunnel.limits, max_response_body=8)
                task = asyncio.create_task(tunnel.stream_request('GET', '/'))
                while not tunnel._states:
                    await asyncio.sleep(0)
                stream_id, state = next(iter(tunnel._states.items()))
                tunnel._dispatch_http(stream_id, state, {'type': 'http.response.start', 'status': 200, 'headers': []})
                response = await task
                tunnel._dispatch_http(stream_id, state, make_chunk(stream_id, b'x' * size, seq=1))
                if size <= 8:
                    tunnel._dispatch_http(stream_id, state, {'type': 'stream.end', 'last_seq': 1})
                    self.assertEqual(b'x' * size, b''.join([chunk async for chunk in response]))
                else:
                    with self.assertRaises(TunnelError) as error:
                        await anext(response)
                    self.assertEqual('LIMIT_EXCEEDED', error.exception.code)
                await response.aclose()
                self.assertEqual(0, tunnel._http_inflight)
                await tunnel.close()

    async def test_deadline_covers_body_after_response_head(self):
        tunnel = GatewayTunnel(Socket())
        task = asyncio.create_task(tunnel.stream_request('GET', '/', timeout=0.05))
        while not tunnel._states:
            await asyncio.sleep(0)
        stream_id, state = next(iter(tunnel._states.items()))
        tunnel._dispatch_http(stream_id, state, {'type': 'http.response.start', 'status': 200, 'headers': []})
        response = await task
        with self.assertRaises(TunnelError) as error:
            await anext(response)
        self.assertEqual('UPSTREAM_TIMEOUT', error.exception.code)
        self.assertEqual(0, tunnel._http_inflight)
        await tunnel.close()

    async def test_cancel_before_head_releases_slot_and_upload(self):
        tunnel = GatewayTunnel(Socket())
        entered = asyncio.Event()
        exited = asyncio.Event()
        async def body():
            entered.set()
            try:
                await asyncio.Event().wait()
                yield b'never'
            finally:
                exited.set()
        task = asyncio.create_task(tunnel.stream_request('POST', '/', body=body()))
        await entered.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(exited.wait(), 1)
        self.assertEqual(0, tunnel._http_inflight)
        self.assertFalse(tunnel._states)
        await tunnel.close()
