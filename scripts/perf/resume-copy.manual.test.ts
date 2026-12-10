import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getIsInteractive, getSessionId, setIsInteractive, switchSession } from '../../src/bootstrap/state.js'
import type { LogOption } from '../../src/types/logs.js'
import { copyFileHistoryForResume } from '../../src/utils/fileHistory.js'

test('resume copy rejects a conflicting existing backup without overwriting it', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    await writeFile(join(sourceDir, backup), 'source contents')
    await writeFile(join(destDir, backup), 'different contents')
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const log = { messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption
    const result = await copyFileHistoryForResume(log)
    expect(result).toMatchObject({ failedSnapshots: 1 })
    expect(await readFile(join(destDir, backup), 'utf8')).toBe('different contents')
    expect(await readFile(join(sourceDir, backup), 'utf8')).toBe('source contents')
    expect((await stat(join(sourceDir, backup))).nlink).toBe(1)
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)

test.each(['missing-destination', 'matching-destination', 'missing-source'] as const)(
  'resume copy handles duplicate references with %s', async scenario => {
    const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
    const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
    const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      setIsInteractive(true); switchSession(destination as typeof originalSession)
      const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
      await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
      if (scenario !== 'missing-source') await writeFile(join(sourceDir, backup), 'source contents')
      if (scenario === 'matching-destination') await writeFile(join(destDir, backup), 'source contents')
      const snapshots = [1, 2].map(() => ({ messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }))
      const log = { messages: [{ sessionId: source }], fileHistorySnapshots: snapshots } as unknown as LogOption
      const result = await copyFileHistoryForResume(log)
      expect(result.failedSnapshots).toBe(scenario === 'missing-source' ? 2 : 0)
      if (scenario === 'missing-source') expect(await Bun.file(join(destDir, backup)).exists()).toBe(false)
      else {
        expect(await readFile(join(destDir, backup), 'utf8')).toBe('source contents')
        expect((await stat(join(destDir, backup))).nlink).toBe(1)
        expect((await stat(join(sourceDir, backup))).nlink).toBe(1)
      }
    } finally {
      switchSession(originalSession); setIsInteractive(previousInteractive)
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
      console.log(`Synthetic resume-copy fixture retained: ${root}`)
    }
  }, 30000,
)
