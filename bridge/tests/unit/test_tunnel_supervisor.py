"""Deterministic tests for the Stage 3 tunnel supervisor and CLI."""

from __future__ import annotations

import asyncio
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
import subprocess
import threading
import unittest
from unittest import mock


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from cc_haha_gateway.protocol import ErrorCode, ProtocolError  # noqa: E402
from cc_haha_tunnel import __main__ as cli  # noqa: E402
from cc_haha_tunnel.client import TunnelClientError  # noqa: E402
from cc_haha_tunnel.supervisor import (  # noqa: E402
    SupervisorState,
    TunnelSupervisor,
)


class _Clock:
    def __init__(self) -> None:
        self.value = 0.0

    def __call__(self) -> float:
        return self.value


class _ScriptedClient:
    def __init__(
        self,
        *,
        start_error: BaseException | None = None,
        close_error: BaseException | None = None,
        online_for: float = 0.0,
        clock: _Clock | None = None,
        block_start: bool = False,
        block_online: bool = False,
    ) -> None:
        self.start_error = start_error
        self._failure = close_error
        self.online_for = online_for
        self.clock = clock
        self.block_start = block_start
        self.block_online = block_online
        self.start_entered = asyncio.Event()
        self.online_entered = asyncio.Event()
        self.release = asyncio.Event()
        self.stop_calls = 0
        self.application_replay_calls = 0

    async def start(self) -> None:
        self.start_entered.set()
        if self.block_start:
            await self.release.wait()
        if self.start_error is not None:
            raise self.start_error

    async def wait_closed(self) -> None:
        self.online_entered.set()
        if self.block_online:
            await self.release.wait()
        if self.clock is not None:
            self.clock.value += self.online_for

    async def stop(self) -> None:
        self.stop_calls += 1
        self.release.set()


class _Factory:
    def __init__(self, clients: list[_ScriptedClient]) -> None:
        self.clients = clients
        self.created: list[_ScriptedClient] = []
        self.kwargs: list[dict[str, str | None]] = []

    def __call__(self, **kwargs: str | None) -> _ScriptedClient:
        self.kwargs.append(kwargs)
        client = self.clients[len(self.created)]
        self.created.append(client)
        return client


async def _run_until_closed(supervisor: TunnelSupervisor) -> None:
    await supervisor.start()
    await asyncio.wait_for(supervisor.wait_closed(), 1.0)


class TunnelSupervisorTests(unittest.IsolatedAsyncioTestCase):
    async def test_old_stop_cannot_clear_restarted_epoch(self) -> None:
        entered = asyncio.Event()
        release = asyncio.Event()

        class BarrierClient(_ScriptedClient):
            async def stop(self) -> None:
                self.stop_calls += 1
                self.release.set()
                if self.stop_calls == 1:
                    entered.set()
                    await release.wait()

        old = BarrierClient(block_online=True)
        new = _ScriptedClient(block_online=True)
        supervisor = self.make_supervisor([old, new])
        await supervisor.start()
        await old.online_entered.wait()
        runner = supervisor._runner_task
        stopping = asyncio.create_task(supervisor.stop())
        try:
            await asyncio.wait_for(entered.wait(), 1)
            await asyncio.wait_for(asyncio.shield(runner), 1)
            await asyncio.gather(supervisor.start(), supervisor.start())
            await asyncio.wait_for(new.online_entered.wait(), 1)
            release.set()
            await asyncio.wait_for(stopping, 1)
            self.assertIs(supervisor._client, new)
            self.assertEqual(supervisor.state, SupervisorState.ONLINE)
            self.assertFalse(supervisor._closed.is_set())
            self.assertFalse(supervisor._runner_task.done())
            await asyncio.gather(supervisor.stop(), supervisor.stop())
            self.assertEqual(supervisor.state, SupervisorState.STOPPED)
            self.assertIsNone(supervisor._client)
        finally:
            release.set()
            await stopping
            await supervisor.stop()

    def make_supervisor(
        self,
        clients: list[_ScriptedClient],
        *,
        clock: _Clock | None = None,
        random_calls: list[tuple[float, float]] | None = None,
        sleeps: list[float] | None = None,
        sleep=None,
    ) -> TunnelSupervisor:
        local_clock = clock or _Clock()

        def choose(lower: float, upper: float) -> float:
            if random_calls is not None:
                random_calls.append((lower, upper))
            return upper

        async def immediate_sleep(delay: float) -> None:
            if sleeps is not None:
                sleeps.append(delay)
            local_clock.value += delay

        return TunnelSupervisor(
            gateway_url="http://gateway.invalid",
            upstream_url="http://127.0.0.1:3210",
            access_key="secret-access-key",
            forwarder_token="secret-forwarder-token",
            client_factory=_Factory(clients),
            clock=local_clock,
            random=choose,
            sleep=sleep or immediate_sleep,
        )

    async def test_transient_failures_use_full_jitter_exponential_backoff_and_cap(
        self,
    ) -> None:
        random_calls: list[tuple[float, float]] = []
        sleeps: list[float] = []
        clients = [
            *[_ScriptedClient(start_error=OSError("offline")) for _ in range(7)],
            _ScriptedClient(
                start_error=TunnelClientError(ErrorCode.KEY_INVALID, "invalid")
            ),
        ]
        supervisor = self.make_supervisor(
            clients, random_calls=random_calls, sleeps=sleeps
        )

        await _run_until_closed(supervisor)

        self.assertEqual(
            [(0.0, value) for value in (0.5, 1.0, 2.0, 4.0, 8.0, 16.0, 30.0)],
            random_calls,
        )
        self.assertEqual([0.5, 1.0, 2.0, 4.0, 8.0, 16.0, 30.0], sleeps)
        self.assertEqual(SupervisorState.TERMINAL_ERROR, supervisor.state)
        self.assertEqual(ErrorCode.KEY_INVALID.value, supervisor.last_error_code)

    async def test_flapping_connection_does_not_reset_backoff(self) -> None:
        clock = _Clock()
        random_calls: list[tuple[float, float]] = []
        clients = [
            _ScriptedClient(online_for=0.1, clock=clock),
            _ScriptedClient(online_for=0.1, clock=clock),
            _ScriptedClient(
                start_error=TunnelClientError(ErrorCode.KEY_REVOKED, "revoked")
            ),
        ]
        supervisor = self.make_supervisor(
            clients, clock=clock, random_calls=random_calls
        )

        await _run_until_closed(supervisor)

        self.assertEqual([(0.0, 0.5), (0.0, 1.0)], random_calls)

    async def test_stable_connection_resets_backoff_after_thirty_seconds(self) -> None:
        clock = _Clock()
        random_calls: list[tuple[float, float]] = []
        clients = [
            _ScriptedClient(start_error=OSError("first failure")),
            _ScriptedClient(online_for=30.0, clock=clock),
            _ScriptedClient(
                start_error=TunnelClientError(ErrorCode.PROTOCOL_ERROR, "bad peer")
            ),
        ]
        supervisor = self.make_supervisor(
            clients, clock=clock, random_calls=random_calls
        )

        await _run_until_closed(supervisor)

        self.assertEqual([(0.0, 0.5), (0.0, 0.5)], random_calls)

    async def test_terminal_errors_are_never_retried(self) -> None:
        for code in (
            ErrorCode.KEY_INVALID,
            ErrorCode.KEY_REVOKED,
            ErrorCode.PROTOCOL_ERROR,
        ):
            with self.subTest(code=code):
                clients = [
                    _ScriptedClient(start_error=TunnelClientError(code, "terminal"))
                ]
                supervisor = self.make_supervisor(clients)
                await _run_until_closed(supervisor)
                factory = supervisor.client_factory
                self.assertEqual(1, len(factory.created))
                self.assertEqual(code.value, supervisor.last_error_code)

    async def test_protocol_error_object_is_terminal(self) -> None:
        clients = [_ScriptedClient(start_error=ProtocolError("invalid protocol"))]
        supervisor = self.make_supervisor(clients)

        await _run_until_closed(supervisor)

        self.assertEqual(ErrorCode.PROTOCOL_ERROR.value, supervisor.last_error_code)
        self.assertEqual(1, len(supervisor.client_factory.created))

    async def test_key_in_use_retries_at_low_frequency_without_leaking_secret(
        self,
    ) -> None:
        random_calls: list[tuple[float, float]] = []
        events: list[dict[str, object]] = []
        clients = [
            _ScriptedClient(
                start_error=TunnelClientError(
                    ErrorCode.KEY_IN_USE, "secret-access-key must not leak"
                )
            ),
            _ScriptedClient(
                start_error=TunnelClientError(ErrorCode.KEY_INVALID, "done")
            ),
        ]
        supervisor = self.make_supervisor(clients, random_calls=random_calls)
        supervisor.event_sink = events.append

        await _run_until_closed(supervisor)

        self.assertEqual([(5.0, 5.0)], random_calls)
        self.assertNotIn("secret-access-key", json.dumps(events))
        backoff = next(event for event in events if event["state"] == "backoff")
        self.assertEqual(ErrorCode.KEY_IN_USE.value, backoff["error_code"])
        self.assertEqual(5.0, backoff["retry_delay"])

    async def test_stop_interrupts_connect_and_is_idempotent(self) -> None:
        client = _ScriptedClient(block_start=True)
        supervisor = self.make_supervisor([client])
        await supervisor.start()
        await asyncio.wait_for(client.start_entered.wait(), 1.0)

        await asyncio.wait_for(supervisor.stop(), 0.2)
        await asyncio.wait_for(supervisor.stop(), 0.2)

        self.assertEqual(SupervisorState.STOPPED, supervisor.state)
        self.assertGreaterEqual(client.stop_calls, 1)
        self.assertEqual(1, len(supervisor.client_factory.created))

    async def test_concurrent_starts_create_one_transport_and_explicit_states(
        self,
    ) -> None:
        client = _ScriptedClient(block_online=True)
        events: list[dict[str, object]] = []
        supervisor = self.make_supervisor([client])
        supervisor.event_sink = events.append

        await asyncio.gather(supervisor.start(), supervisor.start())
        await asyncio.wait_for(client.online_entered.wait(), 1.0)
        await supervisor.stop()

        self.assertEqual(1, len(supervisor.client_factory.created))
        self.assertEqual(
            ["connecting", "online", "stopping", "stopped"],
            [event["state"] for event in events],
        )

    async def test_stop_interrupts_online_wait(self) -> None:
        client = _ScriptedClient(block_online=True)
        supervisor = self.make_supervisor([client])
        await supervisor.start()
        await asyncio.wait_for(client.online_entered.wait(), 1.0)

        await asyncio.wait_for(supervisor.stop(), 0.2)

        self.assertEqual(SupervisorState.STOPPED, supervisor.state)
        self.assertEqual(1, len(supervisor.client_factory.created))

    async def test_stop_interrupts_backoff_without_another_connect(self) -> None:
        sleep_entered = asyncio.Event()

        async def blocking_sleep(_delay: float) -> None:
            sleep_entered.set()
            await asyncio.Future()

        clients = [_ScriptedClient(start_error=OSError("offline"))]
        supervisor = self.make_supervisor(clients, sleep=blocking_sleep)
        await supervisor.start()
        await asyncio.wait_for(sleep_entered.wait(), 1.0)

        await asyncio.wait_for(supervisor.stop(), 0.2)

        self.assertEqual(SupervisorState.STOPPED, supervisor.state)
        self.assertEqual(1, len(supervisor.client_factory.created))

    async def test_reconnect_uses_fresh_clients_and_never_replays_application_data(
        self,
    ) -> None:
        clients = [
            _ScriptedClient(online_for=0.1),
            _ScriptedClient(
                start_error=TunnelClientError(ErrorCode.KEY_INVALID, "done")
            ),
        ]
        supervisor = self.make_supervisor(clients)

        await _run_until_closed(supervisor)

        self.assertEqual(2, len(supervisor.client_factory.created))
        self.assertTrue(all(client.application_replay_calls == 0 for client in clients))
        self.assertTrue(
            all(
                set(kwargs) == {
                    "gateway_url",
                    "access_key",
                    "upstream_url",
                    "forwarder_token",
                }
                for kwargs in supervisor.client_factory.kwargs
            )
        )


class TunnelCliTests(unittest.TestCase):
    def test_complete_line_starts_child_while_stdin_pipe_stays_open(self) -> None:
        env = dict(os.environ)
        env.pop("CC_HAHA_TUNNEL_ACCESS_KEY", None)
        env.pop("CC_HAHA_TUNNEL_FORWARDER_TOKEN", None)
        env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2] / "src")
        child = subprocess.Popen(
            [sys.executable, "-c", "import sys; from cc_haha_tunnel.__main__ import _load_secrets; _load_secrets(sys.stdin); print('READY', flush=True)"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env,
        )
        result = []
        reader = threading.Thread(target=lambda: result.append(child.stdout.readline()))
        reader.start()
        try:
            child.stdin.write(b'{"access_key":"private-secret","forwarder_token":"token"}\n')
            child.stdin.flush()
            reader.join(3)
            self.assertFalse(reader.is_alive(), "complete JSON line must not wait for EOF")
            self.assertEqual([line.rstrip(b"\r\n") for line in result], [b"READY"])
            self.assertFalse(child.stdin.closed)
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            reader.join(3)
            child.stdout.close()
            child.stderr.close()

    def test_stdin_limit_counts_utf8_bytes_and_errors_hide_secrets(self) -> None:
        prefix = '{"access_key":"'
        suffix = '","forwarder_token":"token"}'
        for size in (8191, 8192, 8193):
            payload = prefix + "私" * 1000
            payload += "x" * (size - len((payload + suffix).encode("utf-8"))) + suffix
            with self.subTest(size=size), mock.patch.dict(os.environ, {}, clear=True):
                if size <= 8192:
                    self.assertTrue(cli._load_secrets(io.StringIO(payload + "\n")).access_key)
                else:
                    with self.assertRaises(ValueError) as error:
                        cli._load_secrets(io.StringIO(payload + "\n"))
                    self.assertNotIn("私", str(error.exception))

    def test_binary_utf8_crlf_boundary_and_malformed_input_are_secret_safe(self) -> None:
        value = {"access_key": "私-secret", "forwarder_token": "token"}
        payload = json.dumps(value, ensure_ascii=False).encode("utf-8")
        payload += b" " * (8192 - len(payload))
        with mock.patch.dict(os.environ, {}, clear=True):
            source = io.TextIOWrapper(io.BytesIO(payload + b"\r\n"), encoding="ascii")
            self.assertEqual(cli._load_secrets(source).access_key, "私-secret")
            source.close()
            for invalid in (b'{"access_key":"private-secret\xff"}\n',
                            b'private-secret' + b'x' * 8192 + b'\n'):
                with self.subTest(invalid_kind=invalid[:1]):
                    error = io.StringIO()
                    source = io.TextIOWrapper(io.BytesIO(invalid), encoding="ascii")
                    result = cli.main(
                        ["--gateway", "https://gateway.example", "--upstream", "http://127.0.0.1:3210"],
                        stdin=source, stderr=error,
                    )
                    source.close()
                    self.assertEqual(result, 2)
                    self.assertEqual(json.loads(error.getvalue()),
                                     {"event": "error", "error_code": "CONFIG_ERROR"})
                    self.assertNotIn("private-secret", error.getvalue())

    def test_parser_exposes_only_gateway_and_upstream(self) -> None:
        args = cli._parse_args(
            [
                "--gateway",
                "https://gateway.example",
                "--upstream",
                "http://127.0.0.1:3210",
            ]
        )
        self.assertEqual("https://gateway.example", args.gateway)
        self.assertEqual("http://127.0.0.1:3210", args.upstream)

        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit):
            cli._parse_args(
                [
                    "--gateway",
                    "https://gateway.example",
                    "--upstream",
                    "http://127.0.0.1:3210",
                    "--access-key",
                    "must-not-appear",
                ]
            )
        self.assertNotIn("must-not-appear", stderr.getvalue())

    def test_environment_secrets_are_loaded_without_echo(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "CC_HAHA_TUNNEL_ACCESS_KEY": "access-secret",
                "CC_HAHA_TUNNEL_FORWARDER_TOKEN": "forwarder-secret",
            },
            clear=True,
        ):
            secrets = cli._load_secrets(io.StringIO(""))

        self.assertEqual("access-secret", secrets.access_key)
        self.assertEqual("forwarder-secret", secrets.forwarder_token)

    def test_missing_environment_secrets_are_read_from_one_stdin_json_object(self) -> None:
        source = io.StringIO(
            json.dumps(
                {
                    "access_key": "access-secret",
                    "forwarder_token": "forwarder-secret",
                }
            )
        )
        with mock.patch.dict(os.environ, {}, clear=True):
            secrets = cli._load_secrets(source)

        self.assertEqual("access-secret", secrets.access_key)
        self.assertEqual("forwarder-secret", secrets.forwarder_token)

    def test_state_json_lines_never_include_secret_or_exception_message(self) -> None:
        output = io.StringIO()
        sink = cli._json_line_sink(output)

        sink(
            {
                "event": "state",
                "state": "backoff",
                "attempt": 2,
                "retry_delay": 1.25,
                "error_code": ErrorCode.DEVICE_OFFLINE.value,
                "message": "must-not-appear",
                "access_key": "also-must-not-appear",
            }
        )

        value = json.loads(output.getvalue())
        self.assertEqual(
            {
                "attempt": 2,
                "error_code": ErrorCode.DEVICE_OFFLINE.value,
                "event": "state",
                "retry_delay": 1.25,
                "state": "backoff",
            },
            value,
        )
        self.assertNotIn("must-not-appear", output.getvalue())

    def test_invalid_stdin_json_reports_only_stable_error(self) -> None:
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=True), redirect_stderr(stderr):
            result = cli.main(
                [
                    "--gateway",
                    "https://gateway.example",
                    "--upstream",
                    "http://127.0.0.1:3210",
                ],
                stdin=io.StringIO('{"access_key":"must-not-appear"'),
            )

        self.assertEqual(2, result)
        value = json.loads(stderr.getvalue())
        self.assertEqual("CONFIG_ERROR", value["error_code"])
        self.assertNotIn("must-not-appear", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
