"""The real CLI must stop gracefully and report local watcher failures."""

import asyncio
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from cc_haha_gateway import __main__ as cli
from cc_haha_gateway import transport_security


class ServeLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_watcher_failure_is_non_success_and_closes_gateway_before_lock(self):
        args = SimpleNamespace(tls_cert=None, tls_key=None, host="127.0.0.1", port=0,
                               public_origin=None, allow_insecure_http=True, data_dir=Path("unused"))
        order = []
        async def stop():
            order.append("gateway-stop")
        gateway = Mock(base_url="http://127.0.0.1:0", start=AsyncMock(), stop=AsyncMock(side_effect=stop))
        owner = Mock(data_dir=args.data_dir,
                     watch_stop=AsyncMock(side_effect=PermissionError("must-not-be-logged-secret")),
                     close=Mock(side_effect=lambda: order.append("lock-close")))
        with patch.object(cli, "InstanceLifecycle", return_value=owner), \
             patch.object(cli, "GatewayApp", return_value=gateway), \
             patch.object(transport_security, "build_server_ssl_context", return_value=None), \
             patch.object(transport_security, "validate_listener_transport"), \
             patch("builtins.print"), self.assertRaises(cli.LifecycleError) as raised:
            await asyncio.wait_for(cli._serve(args), timeout=2)
        self.assertNotIn("must-not-be-logged-secret", str(raised.exception))
        self.assertEqual(["gateway-stop", "lock-close"], order)


if __name__ == "__main__":
    unittest.main()
