"""Independent local security acceptance: real HTTP/WS, isolated loopback fixtures."""
import asyncio
import re
import tempfile
import unittest
from pathlib import Path
from aiohttp import ClientSession, CookieJar, ClientTimeout, WSServerHandshakeError, WSMsgType
from yarl import URL
from cc_haha_gateway.app import GatewayApp
from cc_haha_tunnel.client import TunnelClient, validate_forward_target, TunnelClientError
from tests.fixtures.fake_h5 import FakeH5Server

PASSWORD = 'Local acceptance password 72! river'

class LocalSecurityAcceptance(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='cc-haha-security-')
        self.addCleanup(self.temp.cleanup)
        self.gateway = GatewayApp(data_dir=Path(self.temp.name) / 'data')
        self.addAsyncCleanup(self.gateway.stop)
        self.keys = {}
        for name in ('alice', 'bob'):
            await self.gateway.create_user(username=name, password=PASSWORD)
            self.keys[name] = await self.gateway.create_access_key(owner_username=name, label=name)
        await self.gateway.start(host='127.0.0.1', port=0)
        self.base = self.gateway.base_url
        self.upstream = await FakeH5Server().start()
        self.addAsyncCleanup(self.upstream.stop)
        self.tunnel = TunnelClient(gateway_url=self.base, access_key=self.keys['alice'], upstream_url=self.upstream.base_url)
        await self.tunnel.start()
        self.addAsyncCleanup(self.tunnel.stop)
        await self.tunnel.wait_until_ready(timeout=5)

    async def browser(self, username=None):
        client = ClientSession(cookie_jar=CookieJar(unsafe=True), timeout=ClientTimeout(total=8))
        self.addAsyncCleanup(client.close)
        if username:
            async with client.get(self.base + '/gateway/login') as response:
                token = re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text()).group(1)
            async with client.post(self.base + '/gateway/login', data={'username': username, 'password': PASSWORD, 'csrf_token': token}, headers={'Origin': self.base}, allow_redirects=False) as response:
                self.assertEqual(303, response.status, await response.text())
        return client

    def cookie(self, client, name):
        return client.cookie_jar.filter_cookies(URL(self.base))[name].value

    async def mutation(self, client, path, payload=None, origin=True):
        token = self.cookie(client, 'cc_haha_csrf_http')
        return await client.post(self.base + path, json={**(payload or {}), 'csrf_token': token}, headers={'Origin': self.base if origin else 'http://127.0.0.1:1', 'X-CSRF-Token': token}, allow_redirects=False)

    async def select_alice(self, client):
        response = await self.mutation(client, '/gateway/devices/' + self.keys['alice'].split('.')[0] + '/select')
        self.assertEqual(200, response.status, await response.text())
        response.release()

    async def test_anonymous_and_forged_cookie_cannot_reach_protected_routes(self):
        client = await self.browser()
        for cookie in ('', 'cc_haha_session_http=fake.admin.session; cc_haha_csrf_http=fake'):
            for method, path in [('GET','/'), ('GET','/gateway/account'), ('GET','/gateway/devices'), ('GET','/gateway/client-config'), ('GET','/gateway/admin/users'), ('POST','/api/counter/increment'), ('POST','/gateway/keys/create')]:
                with self.subTest(cookie=bool(cookie), method=method, path=path):
                    async with client.request(method, self.base + path, headers={'Cookie':cookie, 'Origin':self.base}, allow_redirects=False) as response:
                        self.assertEqual(401, response.status, await response.text())
            with self.assertRaises(WSServerHandshakeError) as error:
                await client.ws_connect(self.base + '/ws/echo', headers={'Cookie':cookie, 'Origin':self.base})
            self.assertEqual(401, error.exception.status)
        self.assertEqual(0, self.upstream.counter)

    async def test_identity_isolation_and_csrf_near_valid_control(self):
        alice, bob = await self.browser('alice'), await self.browser('bob')
        alice_id = self.keys['alice'].split('.')[0]
        async with bob.get(self.base + '/gateway/devices') as response:
            devices = (await response.json())['devices']
            self.assertNotIn(alice_id, [item['key_id'] for item in devices])
        for suffix in ('select', 'revoke'):
            path = '/gateway/' + ('devices/' if suffix == 'select' else 'keys/') + alice_id + '/' + suffix
            response = await self.mutation(bob, path)
            self.assertEqual(404, response.status, await response.text())
            response.release()
        async with bob.get(self.base + '/gateway/admin/users') as response:
            self.assertEqual(403, response.status)
        response = await self.mutation(alice, '/gateway/keys/create', {'label':'csrf-reject'}, origin=False)
        self.assertEqual(403, response.status)
        response.release()
        await self.select_alice(alice)
        response = await self.mutation(alice, '/api/counter/increment')
        self.assertEqual(200, response.status, await response.text())
        response.release()
        self.assertEqual(1, self.upstream.counter)
        response = await self.mutation(alice, '/api/counter/increment', origin=False)
        self.assertEqual(403, response.status)
        response.release()
        self.assertEqual(1, self.upstream.counter)

    async def test_websocket_origin_and_logout_revokes_existing_socket_and_replay(self):
        alice = await self.browser('alice')
        await self.select_alice(alice)
        token = self.cookie(alice, 'cc_haha_session_http')
        for origin in (None, 'null', 'http://127.0.0.1:1'):
            with self.assertRaises(WSServerHandshakeError) as error:
                await alice.ws_connect(self.base + '/ws/echo', headers={} if origin is None else {'Origin':origin})
            self.assertEqual(403, error.exception.status)
        socket = await alice.ws_connect(self.base + '/ws/echo', headers={'Origin':self.base})
        await socket.send_str('authorized-control')
        self.assertEqual('authorized-control', (await socket.receive(timeout=3)).data)
        response = await self.mutation(alice, '/gateway/logout')
        self.assertEqual(204, response.status)
        response.release()
        message = await socket.receive(timeout=3)
        self.assertIn(message.type, (WSMsgType.CLOSE, WSMsgType.CLOSED))
        await socket.close()
        attacker = await self.browser()
        async with attacker.get(self.base + '/', headers={'Cookie':'cc_haha_session_http=' + token}) as response:
            self.assertEqual(401, response.status)

    async def test_reserved_encoded_paths_and_absolute_targets_blocked(self):
        alice = await self.browser('alice')
        await self.select_alice(alice)
        for path in ('/_local/gateway', '/%5flocal/gateway/state', '/sdk', '/api/h5-access', '/%73dk', '/x/../sdk', '/%252Fsdk', '/gateway/unknown'):
            with self.subTest(path=path):
                async with alice.get(URL(self.base + path, encoded=True), allow_redirects=False) as response:
                    self.assertIn(response.status, (400,404,502), await response.text())
        for target in ('http://127.0.0.1:1/', '//127.0.0.1:1/', '/_local/gateway', '/%5flocal/gateway/state', '/sdk', '/%73dk', '/x/../sdk', '/api/%25685-access', '/\\sdk', '/x\r\nInjected: 1'):
            with self.subTest(target=target), self.assertRaises(TunnelClientError):
                validate_forward_target(target)
        self.assertEqual('/api/counter/increment?normal=1', validate_forward_target('/api/counter/increment?normal=1'))

    async def registration_page(self, client, base, path):
        async with client.get(base + path) as response:
            self.assertEqual(200, response.status, await response.text())
            return re.search(r'name="csrf_token"[^>]*value="([^"]+)"', await response.text()).group(1)

    async def registration(self, client, base, path, csrf, invite, username, **extra):
        async with client.post(base + path, json={'csrf_token':csrf, 'invitation_token':invite, 'username':username, 'password':PASSWORD, **extra}, headers={'Origin':base, 'Accept':'application/json'}) as response:
            return response.status, await response.text()

    async def test_bootstrap_secret_expiry_concurrency_and_replay(self):
        gateway = GatewayApp(data_dir=Path(self.temp.name) / 'bootstrap')
        self.addAsyncCleanup(gateway.stop)
        await gateway.start(host='127.0.0.1', port=0)
        client = await self.browser()
        csrf = await self.registration_page(client, gateway.base_url, '/gateway/setup')
        for bad in ('', 'fake-initial-secret'):
            status, body = await self.registration(client, gateway.base_url, '/gateway/setup', csrf, bad, 'bad-admin')
            self.assertEqual(400, status, body)
            self.assertEqual([], gateway.store.list_users())
        invitation = gateway.store.create_registration_invitation(bootstrap=True)
        clock = gateway.store._clock
        now = clock()
        gateway.store._clock = lambda: now + 901
        status, body = await self.registration(client, gateway.base_url, '/gateway/setup', csrf, invitation, 'expired-admin')
        self.assertEqual(400, status, body)
        self.assertEqual([], gateway.store.list_users())
        gateway.store._clock = clock
        invitation = gateway.store.create_registration_invitation(bootstrap=True)
        results = await asyncio.gather(*(self.registration(client, gateway.base_url, '/gateway/setup', csrf, invitation, 'admin-' + str(i)) for i in range(2)))
        self.assertEqual([200,400], sorted(status for status, _ in results), results)
        users = gateway.store.list_users()
        self.assertEqual(1, len(users))
        self.assertTrue(users[0].is_admin)
        async with client.get(gateway.base_url + '/gateway/setup') as response:
            self.assertEqual(403, response.status)
        # Obtain a new signed CSRF cookie to ensure replay is rejected by the invitation layer.
        csrf = await self.registration_page(client, gateway.base_url, '/gateway/register')
        status, body = await self.registration(client, gateway.base_url, '/gateway/setup', csrf, invitation, 'replayed-admin')
        self.assertEqual(400, status, body)
        self.assertEqual(1, len(gateway.store.list_users()))

    async def test_invitation_registration_cannot_escalate_and_is_single_use(self):
        admin = await self.gateway.create_user(username='admin', password=PASSWORD, is_admin=True)
        admin_browser = await self.browser('admin')
        bob = await self.browser('bob')
        response = await self.mutation(bob, '/gateway/admin/invitations/create')
        self.assertEqual(403, response.status)
        response.release()
        response = await self.mutation(admin_browser, '/gateway/admin/invitations/create')
        self.assertEqual(201, response.status, await response.text())
        invitation = (await response.json())['invitation_token']
        response.release()
        client = await self.browser()
        csrf = await self.registration_page(client, self.base, '/gateway/register')
        status, body = await self.registration(client, self.base, '/gateway/register', csrf, invitation, 'invited-user', is_admin=True, role='admin', user_id=admin.id)
        self.assertEqual(200, status, body)
        user = self.gateway.store.get_user_by_username('invited-user')
        self.assertFalse(user.is_admin)
        invited = await self.browser('invited-user')
        async with invited.get(self.base + '/gateway/admin/users') as response:
            self.assertEqual(403, response.status)
        csrf = await self.registration_page(client, self.base, '/gateway/register')
        status, body = await self.registration(client, self.base, '/gateway/register', csrf, invitation, 'replayed-user')
        self.assertEqual(400, status, body)
        self.assertIsNone(self.gateway.store.get_user_by_username('replayed-user'))
        invitation2 = self.gateway.store.create_registration_invitation(admin.id)
        results = await asyncio.gather(*(self.registration(client, self.base, '/gateway/register', csrf, invitation2, 'concurrent-' + str(i)) for i in range(2)))
        self.assertEqual([200,400], sorted(status for status, _ in results), results)

    async def test_remembered_cookie_survives_browser_client_and_expires_server_side(self):
        alice = await self.browser()
        csrf = await self.registration_page(alice, self.base, '/gateway/login')
        async with alice.post(self.base + '/gateway/login', data={'username':'alice', 'password':PASSWORD, 'csrf_token':csrf, 'remember_me':'1'}, headers={'Origin':self.base}, allow_redirects=False) as response:
            self.assertEqual(303, response.status)
            cookie = response.cookies['cc_haha_session_http']
            self.assertTrue(cookie['httponly'])
            self.assertEqual('Lax', cookie['samesite'])
            self.assertEqual(604800, int(cookie['max-age']))
            token = cookie.value
        copied = await self.browser()
        copied.cookie_jar.update_cookies({'cc_haha_session_http':token, 'cc_haha_csrf_http':self.cookie(alice, 'cc_haha_csrf_http')}, response_url=URL(self.base))
        async with copied.get(self.base + '/gateway/account') as response:
            self.assertEqual(200, response.status)
        clock = self.gateway.store._clock
        now = clock()
        try:
            self.gateway.store._clock = lambda: now + 3600
            async with copied.get(self.base + '/gateway/account') as response:
                self.assertEqual(200, response.status)
            self.gateway.store._clock = lambda: now + 604801
            async with copied.get(self.base + '/gateway/account') as response:
                self.assertEqual(401, response.status)
        finally:
            self.gateway.store._clock = clock


    async def test_invitation_failed_validation_rolls_back_and_cross_connection_is_atomic(self):
        admin = await self.gateway.create_user(username='transaction-admin', password=PASSWORD, is_admin=True)
        invitation = self.gateway.store.create_registration_invitation(admin.id)
        client = await self.browser()
        csrf = await self.registration_page(client, self.base, '/gateway/register')
        for username, password in [('new-user','short'), ('alice',PASSWORD)]:
            status, body = await self.registration(client, self.base, '/gateway/register', csrf, invitation, username, password=password)
            self.assertEqual(400, status, body)
        status, body = await self.registration(client, self.base, '/gateway/register', csrf, invitation, 'valid-after-failures')
        self.assertEqual(200, status, body)
        second = GatewayApp(data_dir=Path(self.temp.name) / 'data')
        self.addAsyncCleanup(second.stop)
        invitation = self.gateway.store.create_registration_invitation(admin.id)
        results = await asyncio.gather(
            asyncio.to_thread(self.gateway.store.register_invited_user, invitation, 'connection-one', PASSWORD),
            asyncio.to_thread(second.store.register_invited_user, invitation, 'connection-two', PASSWORD),
            return_exceptions=True)
        self.assertEqual(1, sum(not isinstance(result, BaseException) for result in results), results)
        self.assertEqual(1, sum(isinstance(result, ValueError) for result in results), results)
        # Existing product has no disabled flag/API; password-reset state invalidates the issuer.
        invitation = self.gateway.store.create_registration_invitation(admin.id)
        self.gateway.store.reset_password(admin.id)
        csrf = await self.registration_page(client, self.base, '/gateway/register')
        status, body = await self.registration(client, self.base, '/gateway/register', csrf, invitation, 'reset-issuer-invite')
        self.assertEqual(400, status, body)
        self.assertIsNone(self.gateway.store.get_user_by_username('reset-issuer-invite'))
