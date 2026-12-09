"""Real transport epochs: reconnect without replaying accepted operations."""

from __future__ import annotations

import asyncio
import re
import tempfile
import unittest
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, CookieJar, WSMsgType, web

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient
from cc_haha_tunnel.supervisor import SupervisorState, TunnelSupervisor


class TunnelReconnectTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_epoch_disconnect_never_replays_http_or_websocket(self):
        temp = tempfile.TemporaryDirectory(prefix="tunnel-reconnect-")
        self.addCleanup(temp.cleanup)
        posted, messages, clients = [], [], []
        post_seen, message_seen = asyncio.Event(), asyncio.Event()
        release_post, retry_entered, allow_retry = (
            asyncio.Event(), asyncio.Event(), asyncio.Event()
        )
        handlers = set()

        async def post(request):
            task = asyncio.current_task()
            handlers.add(task)
            try:
                body = await request.text()
                posted.append(body)
                if body == "old-http":
                    post_seen.set()
                    await release_post.wait()
                return web.Response(text="reply:" + body)
            finally:
                handlers.discard(task)

        async def websocket(request):
            task = asyncio.current_task()
            handlers.add(task)
            try:
                socket = web.WebSocketResponse()
                await socket.prepare(request)
                async for message in socket:
                    if message.type == WSMsgType.TEXT:
                        messages.append(message.data)
                        if message.data == "old-ws":
                            message_seen.set()  # accepted, deliberately no reply
                        else:
                            await socket.send_str("reply:" + message.data)
                return socket
            finally:
                handlers.discard(task)

        upstream = web.Application()
        upstream.router.add_post("/api/operation", post)
        upstream.router.add_get("/ws/operation", websocket)
        runner = web.AppRunner(upstream, access_log=None, handler_cancellation=True)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        upstream_url = f"http://127.0.0.1:{runner.addresses[0][1]}"

        gateway = GatewayApp(data_dir=Path(temp.name) / "gateway")
        self.addAsyncCleanup(gateway.stop)
        password = "Stage3 reconnect password 7! river slate"
        await gateway.create_user(
            username="alice", password=password, must_change_password=False
        )
        key = await gateway.create_access_key(owner_username="alice", label="reconnect")
        key_id = key.split(".", 1)[0]
        await gateway.start(host="127.0.0.1", port=0)

        def factory(**kwargs):
            client = TunnelClient(**kwargs)
            clients.append(client)
            return client

        async def controlled_backoff(_delay):
            retry_entered.set()
            await allow_retry.wait()

        supervisor = TunnelSupervisor(
            gateway_url=gateway.base_url, access_key=key,
            upstream_url=upstream_url, forwarder_token=None,
            client_factory=factory, sleep=controlled_backoff,
        )
        self.addAsyncCleanup(supervisor.stop)
        await supervisor.start()

        async def online():
            async with asyncio.timeout(3):
                while supervisor.state != SupervisorState.ONLINE:
                    await asyncio.sleep(0.01)
            return await gateway.tunnels.require(key_id)

        first = await online()
        browser = ClientSession(cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=5))
        self.addAsyncCleanup(browser.close)
        async with browser.get(f"{gateway.base_url}/gateway/login") as response:
            csrf = re.search(r'name="csrf_token" value="([^"]+)"', await response.text()).group(1)
        async with browser.post(
            f"{gateway.base_url}/gateway/login",
            data={"username": "alice", "password": password, "csrf_token": csrf},
            headers={"Origin": gateway.base_url}, allow_redirects=False,
        ) as response:
            self.assertEqual(303, response.status)
        async with browser.get(f"{gateway.base_url}/gateway/devices") as response:
            csrf = (await response.json())["csrf_token"]
        async with browser.post(
            f"{gateway.base_url}/gateway/devices/{key_id}/select",
            json={"csrf_token": csrf},
            headers={"Origin": gateway.base_url, "X-CSRF-Token": csrf},
        ) as response:
            self.assertEqual(200, response.status)

        async def send_post(body):
            async with browser.post(
                f"{gateway.base_url}/api/operation", data=body,
                headers={"Origin": gateway.base_url},
            ) as response:
                return response.status, await response.text()

        old_socket = await browser.ws_connect(
            f"{gateway.base_url}/ws/operation", origin=gateway.base_url
        )
        self.addAsyncCleanup(old_socket.close)
        pending = asyncio.create_task(send_post("old-http"))

        async def cleanup_pending():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)

        self.addAsyncCleanup(cleanup_pending)
        await old_socket.send_str("old-ws")
        await asyncio.wait_for(post_seen.wait(), 2)
        await asyncio.wait_for(message_seen.wait(), 2)
        # Abort the real TCP transport, without invoking supervisor.stop().
        clients[0]._socket._response.connection.transport.abort()
        await asyncio.wait_for(retry_entered.wait(), 2)
        async with asyncio.timeout(2):
            while await gateway.tunnels.is_online(key_id):
                await asyncio.sleep(0.01)
        status, body = await asyncio.wait_for(pending, 2)
        self.assertEqual(503, status, body)
        self.assertIn("DEVICE_OFFLINE", body)
        closed = await old_socket.receive(timeout=2)
        self.assertIn(closed.type, {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING})
        self.assertNotEqual(1000, old_socket.close_code)
        status, body = await send_post("during-offline")
        self.assertEqual(503, status, body)
        self.assertEqual(["old-http"], posted)

        allow_retry.set()
        second = await online()
        self.assertNotEqual(first.connection_id, second.connection_id)
        self.assertEqual(2, len(clients))
        release_post.set()
        self.assertEqual((200, "reply:new-http"), await send_post("new-http"))
        new_socket = await browser.ws_connect(
            f"{gateway.base_url}/ws/operation", origin=gateway.base_url
        )
        self.addAsyncCleanup(new_socket.close)
        await new_socket.send_str("new-ws")
        self.assertEqual("reply:new-ws", (await new_socket.receive(timeout=2)).data)
        self.assertEqual(["old-http", "new-http"], posted)
        self.assertEqual(["old-ws", "new-ws"], messages)
        self.assertTrue(pending.done())
        self.assertTrue(old_socket.closed)

        await asyncio.wait_for(supervisor.stop(), 2)
        await asyncio.wait_for(supervisor.wait_closed(), 0.2)
        closed = await new_socket.receive(timeout=2)
        self.assertIn(closed.type, {WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING})
        async with asyncio.timeout(2):
            while await gateway.tunnels.is_online(key_id) or handlers:
                await asyncio.sleep(0.01)
        self.assertEqual(SupervisorState.STOPPED, supervisor.state)
        self.assertIsNone(supervisor._runner_task)
        self.assertIsNone(supervisor._client)
        for client in clients:
            self.assertIsNone(client._session)
            self.assertIsNone(client._socket)
            self.assertFalse(client._streams)
            self.assertFalse(client._stream_tasks)
            self.assertFalse(client._http_controls)
            self.assertTrue(client._reader_task is None or client._reader_task.done())
        for tunnel in (first, second):
            self.assertFalse(tunnel._states)
            self.assertEqual(0, tunnel._http_inflight)
            self.assertFalse(tunnel._control_tasks)
        await supervisor.stop()
        self.assertEqual(2, len(clients))


if __name__ == "__main__":
    unittest.main()
