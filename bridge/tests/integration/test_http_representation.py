"""Representation fidelity through an authenticated real gateway and client."""
import asyncio
import gzip
import re
import tempfile
import unittest
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, CookieJar, web

from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient


class HTTPRepresentationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='http-representation-')
        self.addCleanup(self.temp.cleanup)
        self.plain = b'representation fidelity\n' * 50
        self.compressed = gzip.compress(self.plain, mtime=0)
        self.observed = []
        upstream = web.Application()
        upstream.router.add_route('*', '/{path:.*}', self.upstream)
        # Observe raw representation bytes, not aiohttp's decoded request body.
        self.runner = web.AppRunner(upstream, access_log=None, auto_decompress=False)
        await self.runner.setup()
        self.addAsyncCleanup(self.runner.cleanup)
        await web.TCPSite(self.runner, '127.0.0.1', 0).start()
        self.gateway = GatewayApp(data_dir=Path(self.temp.name) / 'gateway')
        self.addAsyncCleanup(self.gateway.stop)
        password = 'Temporary representation password 91!'
        await self.gateway.create_user(username='review', password=password, must_change_password=False)
        key = await self.gateway.create_access_key(owner_username='review', label='review')
        await self.gateway.start(host='127.0.0.1', port=0)
        self.client = TunnelClient(gateway_url=self.gateway.base_url, access_key=key,
                                   upstream_url=f'http://127.0.0.1:{self.runner.addresses[0][1]}')
        self.addAsyncCleanup(self.client.stop)
        await self.client.start()
        await self.client.wait_until_ready(timeout=3)
        self.browser = ClientSession(cookie_jar=CookieJar(unsafe=True),
                                     auto_decompress=False, timeout=ClientTimeout(total=4))
        self.addAsyncCleanup(self.browser.close)
        self.url = self.gateway.base_url
        async with self.browser.get(self.url + '/gateway/login') as response:
            page = await response.text()
        csrf = re.search(r'name="csrf_token" value="([^"]+)"', page).group(1)
        async with self.browser.post(self.url + '/gateway/login',
                                     data={'username': 'review', 'password': password, 'csrf_token': csrf},
                                     headers={'Origin': self.url}, allow_redirects=False) as response:
            self.assertEqual(303, response.status)
        async with self.browser.get(self.url + '/gateway/devices') as response:
            csrf = (await response.json())['csrf_token']
        async with self.browser.post(self.url + '/gateway/devices/' + key.split('.')[0] + '/select',
                                     json={'csrf_token': csrf},
                                     headers={'Origin': self.url, 'X-CSRF-Token': csrf}) as response:
            self.assertEqual(200, response.status)

    async def upstream(self, request):
        if request.path == '/upload':
            body = await request.read()
            self.observed.append((body, dict(request.headers)))
            return web.Response(body=b'ok')
        if request.path == '/gzip':
            return web.Response(body=self.compressed, headers={'Content-Encoding': 'gzip'})
        if request.path in ('/204', '/304'):
            return web.Response(status=int(request.path[1:]), headers={'ETag': '"test"'})
        if request.path == '/truncated':
            response = web.StreamResponse(headers={'Content-Length': '100'})
            await response.prepare(request)
            await response.write(b'short')
            request.transport.close()
            return response
        return web.Response(body=self.plain)

    async def healthy(self):
        async with self.browser.get(self.url + '/plain') as response:
            self.assertEqual(200, response.status)
            self.assertEqual(self.plain, await response.read())

    async def test_gzip_request_preserves_encoded_bytes_and_header(self):
        async with self.browser.post(self.url + '/upload', data=self.compressed,
                                     headers={'Origin': self.url, 'Content-Encoding': 'gzip'}) as response:
            self.assertEqual(200, response.status)
            await response.read()
        await self.healthy()
        body, headers = self.observed[-1]
        self.assertEqual('gzip', headers.get('Content-Encoding'))
        self.assertEqual(self.compressed, body,
                         'upstream received decoded bytes still labelled Content-Encoding: gzip')

    async def test_gzip_response_preserves_encoded_bytes_and_header(self):
        async with self.browser.get(self.url + '/gzip') as response:
            self.assertEqual('gzip', response.headers.get('Content-Encoding'))
            body = await response.read()
            self.assertEqual(self.compressed, body)
            self.assertEqual(self.plain, gzip.decompress(body))
            self.assertNotIn('Content-Length', response.headers)
        await self.healthy()

    async def test_chunked_gzip_request_preserves_encoded_bytes(self):
        async def chunks():
            yield self.compressed[:20]
            yield self.compressed[20:]
        async with self.browser.post(self.url + '/upload', data=chunks(),
                                     headers={'Origin': self.url, 'Content-Encoding': 'gzip'}) as response:
            self.assertEqual(200, response.status)
            await response.read()
        await self.healthy()
        body, headers = self.observed[-1]
        self.assertEqual('gzip', headers.get('Content-Encoding'))
        self.assertEqual(self.compressed, body,
                         'chunked upload must retain compressed representation bytes')

    async def test_head_204_304_end_without_body_and_next_request_works(self):
        for method, path, status in [('HEAD', '/plain', 200), ('GET', '/204', 204), ('GET', '/304', 304)]:
            with self.subTest(method=method, path=path):
                async with self.browser.request(method, self.url + path) as response:
                    self.assertEqual(status, response.status)
                    self.assertEqual(b'', await response.read())
                    self.assertNotIn('Transfer-Encoding', response.headers)
                await self.healthy()

    async def test_content_length_removal_reframes_upload_and_response(self):
        async with self.browser.post(self.url + '/upload', data=self.plain,
                                     headers={'Origin': self.url}) as response:
            self.assertEqual(b'ok', await response.read())
        body, headers = self.observed[-1]
        self.assertEqual(self.plain, body)
        if 'Content-Length' in headers:
            self.assertEqual(len(body), int(headers['Content-Length']))
        else:
            self.assertEqual('chunked', headers.get('Transfer-Encoding'))
        async def chunks():
            yield self.plain[:20]
            yield self.plain[20:]
        async with self.browser.post(self.url + '/upload', data=chunks(),
                                     headers={'Origin': self.url}) as response:
            self.assertEqual(b'ok', await response.read())
        body, headers = self.observed[-1]
        self.assertEqual(self.plain, body)
        self.assertNotIn('Content-Length', headers)
        self.assertEqual('chunked', headers.get('Transfer-Encoding'))
        await self.healthy()

    async def test_truncated_upstream_fails_only_its_stream(self):
        async def broken():
            try:
                async with self.browser.get(self.url + '/truncated') as response:
                    body = await response.read()
                    self.assertGreaterEqual(response.status, 400, (response.status, body))
            except (OSError, asyncio.TimeoutError) as error:
                self.fail(f'failure must be bounded and explicit: {type(error).__name__}')
            except Exception as error:
                from aiohttp import ClientPayloadError, ServerDisconnectedError
                if not isinstance(error, (ClientPayloadError, ServerDisconnectedError)):
                    raise
        await asyncio.gather(broken(), self.healthy())
        await self.healthy()
