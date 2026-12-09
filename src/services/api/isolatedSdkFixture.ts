import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'

export const IS_SDK_FIXTURE_CHILD = process.env.CC_HAHA_ISOLATED_SDK_FIXTURE === '1'

export function registerIsolatedSdkFixture(moduleUrl: string, expectedCases: number): void {
  if (IS_SDK_FIXTURE_CHILD) return
  test('runs loopback SDK fixture in an isolated runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sdk-fixture-'))
    const child = Bun.spawn([process.execPath, '--no-env-file', 'test', fileURLToPath(moduleUrl)], {
      cwd: root,
      env: createSandboxedTestEnvironment(root, {
        CC_HAHA_ISOLATED_SDK_FIXTURE: '1', NODE_ENV: 'production',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '0',
      }),
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 45000)
    try {
      const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(exit, stdout + stderr).toBe(0)
      expect(stdout + stderr).toContain(`${expectedCases} pass`)
    } finally {
      clearTimeout(timer); child.kill(); await child.exited
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  }, 55000)
}
