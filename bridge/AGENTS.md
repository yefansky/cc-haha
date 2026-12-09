# Repository Instructions

This repository contains the Python-first cc-haha remote gateway and tunnel client.

## Current delivery stage

Stages 1 through 5 have passed their recorded functional acceptance checks, including real H5 browser recovery, four-slot cumulative flow control, desktop integration, active shutdown and native Windows/Ubuntu release testing. The delivery is an internal-network release candidate, not a claim of public deployment or a clean pre-existing cc-haha branch; preserve the baseline loop:

`login -> select owned device -> outbound tunnel -> HTTP -> WebSocket -> operation event -> disconnect becomes offline`

Administrator management is implemented. Desktop integration is Stage 4 and deployment packaging is Stage 5; each stage requires its own acceptance evidence before it is reported complete.

## Security boundaries

- Use standard HTTP(S) and WebSocket(S). Never add DPI, audit, or traffic-identification evasion.
- The browser never receives the tunnel access key or a cc-haha local credential.
- The gateway stores password hashes and HMAC digests only; no plaintext passwords, sessions, or key secrets.
- The tunnel target is a fixed loopback URL supplied locally. Never accept an upstream host, port, absolute URL, or CONNECT request from the gateway.
- Never tunnel `/_gateway/**`, `/api/h5-access/**`, or `/sdk/**`.
- Never log Authorization, Cookie, passwords, key secrets, session tokens, CSRF tokens, query strings, H5 bodies, or WebSocket content.
- Keep runtime data outside the source/install tree.

## Python and dependencies

- Python 3.11+.
- `aiohttp` is the only direct third-party runtime dependency.
- Use standard-library sqlite3, hashlib.scrypt, hmac, secrets, ssl, json, logging, and unittest where practical.
- Do not add an ORM, template engine, Redis, external database, reverse proxy, Docker runtime requirement, or custom crypto.

## Editing and verification

- Preserve unrelated changes and honor assigned file ownership.
- Use type hints and small explicit interfaces; avoid cyclic imports.
- Tests use temporary directories and loopback ephemeral ports only.
- Run the narrow test first, then the Stage 1 E2E before claiming completion.
- Do not commit, push, create a release, or modify the GitHub repository unless the primary agent requests it.
