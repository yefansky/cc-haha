import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as path from 'node:path'

for (const script of ['check_brain_search_hit.cjs', 'check_cc_haha_evidence.cjs', 'check_session_evidence.cjs', 'check_scoped_fs.cjs']) {
  test(`project brain core: ${script}`, () => {
    const result = spawnSync('node', [path.resolve('plugins/project-brain', script)], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000, windowsHide: true })
    expect(result.error?.message ?? result.stderr).toBe('')
    expect(result.status).toBe(0)
  })
}
