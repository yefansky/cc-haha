"""CLI transport policy is checked before opening persistent state."""
import asyncio
from contextlib import redirect_stdout
import io
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from cc_haha_gateway import __main__ as cli


class CliTransportTests(unittest.IsolatedAsyncioTestCase):
    def test_transport_options_before_and_after_server(self):
        options = ["--tls-cert", "cert.pem", "--tls-key", "key.pem",
                   "--allow-insecure-http"]
        for arguments in [options + ["server"], ["server"] + options, options]:
            _, args = cli._parse_args(["--data-dir", "unused", *arguments])
            self.assertEqual(Path("cert.pem"), args.tls_cert)
            self.assertEqual(Path("key.pem"), args.tls_key)
            self.assertTrue(args.allow_insecure_http)

    async def test_unsafe_bind_is_rejected_before_data_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / "not-created"
            _, args = cli._parse_args(["--data-dir", str(data), "--host", "0.0.0.0"])
            with self.assertRaisesRegex(ValueError, "INSECURE_HTTP_NOT_ALLOWED"):
                await cli._serve(args)
            self.assertFalse(data.exists())

    async def test_partial_tls_is_rejected_before_data_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / "not-created"
            _, args = cli._parse_args(["--data-dir", str(data), "--tls-cert", "missing.pem"])
            with self.assertRaisesRegex(ValueError, "TLS_CONFIG_INVALID"):
                await cli._serve(args)
            self.assertFalse(data.exists())

    async def test_loopback_ready_warning_and_cleanup_on_cancel(self):
        with tempfile.TemporaryDirectory() as directory:
            _, args = cli._parse_args(["--data-dir", directory, "--port", "0"])
            output = io.StringIO()
            actual_gateway = cli.GatewayApp
            instances = []
            def capture(**kwargs):
                instance = actual_gateway(**kwargs)
                instances.append(instance)
                return instance
            with mock.patch.object(cli, "GatewayApp", side_effect=capture), redirect_stdout(output):
                task = asyncio.create_task(cli._serve(args))
                try:
                    for _ in range(200):
                        if "gateway listening on http://127.0.0.1:" in output.getvalue():
                            break
                        await asyncio.sleep(0.01)
                    self.assertIn("HTTP is unencrypted", output.getvalue())
                    self.assertIn("gateway listening on http://127.0.0.1:", output.getvalue())
                finally:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
            self.assertEqual(1, len(instances))


if __name__ == "__main__":
    unittest.main()
