# Background operation HTTP authorization test

Base: eb5b0bc44. Test-only change; no product contract or dependency changes.
CH-03.3 and CH-04.1/.3 depend on session routing and background operation evidence;
CH-01.7/CH-08.1 cover authorization boundaries. The test exercises the real HTTP
server, authorization, router, and operation handlers with isolated credentials and
workspace. Rejected requests must not alter the workspace; accepted requests must
reach the handler. It does not test desktop UI, real provider, or installation.

Run: Bun 1.3.14, isolated process environment and G: test root, server bound to
127.0.0.1; 1 pass, 0 fail, 22 assertions. Existing dependencies were reused via
the workspace's node_modules junction; no install. The first test load failed
because the fresh worktree had no dependency junction (0 tests executed).
The isolated fixture is retained at G:/tmp/cc-haha-tracking-tests/http-auth-GEnbKc.
Invalid operation IDs deliberately prove authorized requests reach the handlers;
this does not test a successful HTTP restore or a production credential.
