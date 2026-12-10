import { test, expect } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startServer, stopServerRuntimeForShutdown } from '../index.js'
import { sessionService } from '../services/sessionService.js'

test('background operations enforce HTTP credentials before routing', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/http-auth-')
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.SERVER_AUTH_REQUIRED = '1'
  process.env.CC_HAHA_LOCAL_ACCESS_TOKEN = 'synthetic-desktop-token'
  process.env.CC_HAHA_PET_ACCESS_TOKEN = 'synthetic-pet-token'
  const target = join(workspace, 'guard.txt')
  const original = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
  await writeFile(target, original)
  const { sessionId } = await sessionService.createSession(workspace)
  const operationId = randomUUID()
  const server = startServer(0, '127.0.0.1')
  try {
    const base = `http://127.0.0.1:${server.port}/api/sessions/${sessionId}/background-operations`
    const cases = [
      { method: 'GET', path: '' },
      { method: 'GET', path: `/${operationId}` },
      { method: 'POST', path: `/${operationId}` },
    ]
    for (const request of cases) {
      for (const token of [undefined, 'synthetic-wrong-token', 'synthetic-pet-token']) {
        const response = await fetch(base + request.path, {
          method: request.method,
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        })
        expect([401, 403]).toContain(response.status)
        expect(await readFile(target)).toEqual(original)
      }
      const response = await fetch(base + request.path, {
        method: request.method,
        headers: { Authorization: 'Bearer synthetic-desktop-token' },
      })
      // No operation exists: a handler-level 404 proves auth did not reject it.
      if (request.path) expect(response.status).toBe(404)
      else expect(response.status).toBe(200)
    }
    expect(await readFile(target)).toEqual(original)
  } finally {
    await stopServerRuntimeForShutdown({ waitForCli: false })
    await server.stop(true)
  }
}, 30000)
