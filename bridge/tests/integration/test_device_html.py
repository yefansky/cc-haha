"""Browser device selection must be a real HTML flow, retaining the JSON API."""
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from aiohttp import ClientSession, CookieJar

from cc_haha_gateway.app import GatewayApp


class DeviceHtmlTests(unittest.IsolatedAsyncioTestCase):
    async def test_html_devices_form_selection_and_json_compatibility(self):
        with tempfile.TemporaryDirectory() as directory:
            gateway = GatewayApp(data_dir=Path(directory))
            await gateway.create_user(username='device-user', password='Local-device-password-123')
            await gateway.create_access_key(owner_username='device-user', label='<Local device>')
            await gateway.start()
            try:
                async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as client:
                    origin = gateway.base_url
                    async with client.get(origin + '/gateway/login') as response:
                        token = re.search(r'name="csrf_token" value="([^"]+)"', await response.text())[1]
                    await client.post(origin + '/gateway/login', headers={'Origin': origin}, data={
                        'username': 'device-user', 'password': 'Local-device-password-123', 'csrf_token': token,
                    }, allow_redirects=False)
                    async with client.get(origin + '/gateway/devices', headers={'Accept': 'text/html'}) as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.content_type, 'text/html')
                        body = await response.text()
                        self.assertIn('离线', body)
                        self.assertIn('当前用户：device-user', body)
                        self.assertIn('&lt;Local device&gt;', body)
                        self.assertNotIn('选择并进入 cc-haha', body)
                    gateway.tunnels.is_online = AsyncMock(return_value=True)
                    async with client.get(origin + '/gateway/devices', headers={'Accept': 'text/html'}) as response:
                        body = await response.text()
                        action = re.search(r'action="([^"]+/select)"', body)[1]
                        csrf = re.search(r'name="csrf_token" value="([^"]+)"', body)[1]
                        self.assertIn('选择并进入 cc-haha', body)
                    async with client.post(origin + action, headers={'Accept': 'text/html', 'Origin': origin}, data={'csrf_token': 'bad'}, allow_redirects=False) as response:
                        self.assertEqual(response.status, 403)
                    async with client.post(origin + action, headers={'Accept': 'text/html', 'Origin': origin}, data={'csrf_token': csrf}, allow_redirects=False) as response:
                        self.assertEqual(response.status, 303)
                        self.assertEqual(response.headers['Location'], '/')
                    async with client.get(origin + '/gateway/devices', headers={'Accept': 'application/json'}) as response:
                        self.assertEqual(response.content_type, 'application/json')
                        payload = await response.json()
                        self.assertTrue(payload['devices'][0]['selected'])
                    async with client.post(origin + action, headers={'Accept': 'application/json', 'Origin': origin}, data={'csrf_token': csrf}) as response:
                        self.assertEqual(response.status, 200)
                        self.assertIn('selected_key_id', await response.json())
            finally:
                await gateway.stop()

    async def test_anonymous_document_redirects_but_api_and_websocket_stay_unauthorized(self):
        with tempfile.TemporaryDirectory() as directory:
            gateway = GatewayApp(data_dir=Path(directory))
            await gateway.start()
            try:
                async with ClientSession() as client:
                    headers = {'Accept': 'text/html', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate'}
                    async with client.get(gateway.base_url + '/', headers=headers, allow_redirects=False) as response:
                        self.assertEqual(response.status, 303)
                        self.assertEqual(response.headers['Location'], '/gateway/login')
                    for path, extra in [('/api/sessions', headers), ('/', {'Accept': 'application/json'}), ('/', {'Accept': 'text/html'}), ('/', {**headers, 'Upgrade': 'websocket'})]:
                        async with client.get(gateway.base_url + path, headers=extra, allow_redirects=False) as response:
                            self.assertEqual(response.status, 401, (path, extra))
            finally:
                await gateway.stop()
