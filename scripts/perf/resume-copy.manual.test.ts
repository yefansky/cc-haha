import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, open, readFile, stat, writeFile } from 'node:fs/promises'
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

test.each(['hardlink', 'mode'] as const)('rejects an existing backup with unsafe %s', async scenario => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    await writeFile(join(sourceDir, backup), 'source contents')
    if (scenario === 'hardlink') {
      const other = join(root, 'other.txt')
      await writeFile(other, 'source contents'); await link(other, join(destDir, backup))
    } else {
      await writeFile(join(destDir, backup), 'source contents')
      await chmod(join(destDir, backup), 0o444)
      expect((await stat(join(sourceDir, backup))).mode & 0o7777).not.toBe((await stat(join(destDir, backup))).mode & 0o7777)
    }
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const result = await copyFileHistoryForResume({ messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption)
    expect(result.failedSnapshots).toBe(1)
    expect(await readFile(join(destDir, backup), 'utf8')).toBe('source contents')
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)

test('rejects a hard-linked source backup without creating a destination', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    const original = join(root, 'original.txt')
    await writeFile(original, 'unchanged source')
    await link(original, join(sourceDir, backup))
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const result = await copyFileHistoryForResume({ messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption)
    expect(result.failedSnapshots).toBe(1)
    expect(await Bun.file(join(destDir, backup)).exists()).toBe(false)
    expect(await readFile(original, 'utf8')).toBe('unchanged source')
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)

test('reports a snapshot-recording failure after copying the backup', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    await writeFile(join(sourceDir, backup), 'source contents')
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const log = { messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption
    let attempted = 0
    const result = await copyFileHistoryForResume(log, { recordSnapshot: async () => { attempted++; throw new Error('synthetic recording failure') } })
    expect(attempted).toBe(1)
    expect(result.failedSnapshots).toBe(1)
    expect(await readFile(join(sourceDir, backup), 'utf8')).toBe('source contents')
    expect(await readFile(join(destDir, backup), 'utf8')).toBe('source contents')
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)

test('reports an invalid snapshot instead of treating a rejected task as successful', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID()
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const log = { messages: [{ sessionId: source }], fileHistorySnapshots: [{ messageId: randomUUID(), trackedFileBackups: null }] } as unknown as LogOption
    let attempted = 0
    const result = await copyFileHistoryForResume(log, { recordSnapshot: async () => { attempted++ } })
    expect(result.failedSnapshots).toBe(1)
    expect(attempted).toBe(0)
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)

test('does not publish a partial backup after a copy write fails', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    const bytes = Buffer.alloc(3 * 1024 * 1024, 0x61)
    await writeFile(join(sourceDir, backup), bytes)
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const probe = await open(join(sourceDir, backup), 'r')
    const prototype = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<unknown> }
    await probe.close()
    const originalWrite = prototype.write
    let writes = 0
    prototype.write = async function (...args: unknown[]) {
      if (++writes === 2) throw new Error('injected copy failure')
      return Reflect.apply(originalWrite, this, args) as Promise<unknown>
    }
    try {
      const result = await copyFileHistoryForResume({ messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption)
      expect(result.failedSnapshots).toBe(1)
    } finally { prototype.write = originalWrite }
    expect(await Bun.file(join(destDir, backup)).exists()).toBe(false)
    expect(Array.from(new Bun.Glob('*.tmp').scanSync({ cwd: destDir }))).toEqual([])
    expect(await readFile(join(sourceDir, backup))).toEqual(bytes)
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)

test('concurrent resume copies retain a complete final backup', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    const bytes = Buffer.alloc(3 * 1024 * 1024, 0x61)
    await writeFile(join(sourceDir, backup), bytes)
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const log = { messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption
    const results = await Promise.all([copyFileHistoryForResume(log), copyFileHistoryForResume(log)])
    expect(results.some(result => result.failedSnapshots === 0)).toBe(true)
    expect(await readFile(join(destDir, backup))).toEqual(bytes)
    expect((await stat(join(destDir, backup))).nlink).toBe(1)
    expect(Array.from(new Bun.Glob('*.tmp').scanSync({ cwd: destDir }))).toEqual([])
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

test.each(['equal', 'different-tail'] as const)('compares a large existing backup without whole-file reads: %s', async scenario => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/resume-copy-')
  const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousInteractive = getIsInteractive(), originalSession = getSessionId()
  const source = randomUUID(), destination = randomUUID(), backup = 'fixture@v1'
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    setIsInteractive(true); switchSession(destination as typeof originalSession)
    const sourceDir = join(root, 'file-history', source), destDir = join(root, 'file-history', destination)
    await mkdir(sourceDir, { recursive: true }); await mkdir(destDir, { recursive: true })
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 0x61), dest = Buffer.from(bytes)
    if (scenario === 'different-tail') dest[dest.length - 1] = 0x62
    await writeFile(join(sourceDir, backup), bytes); await writeFile(join(destDir, backup), dest)
    const snapshot = { messageId: randomUUID(), timestamp: new Date(), trackedFileBackups: { 'fixture.txt': { backupFileName: backup, version: 1, backupTime: new Date() } } }
    const log = { messages: [{ sessionId: source }], fileHistorySnapshots: [snapshot] } as unknown as LogOption
    const probe = await open(join(sourceDir, backup), 'r')
    const prototype = Object.getPrototypeOf(probe) as { readFile: (...args: unknown[]) => Promise<unknown> }
    await probe.close()
    const originalReadFile = prototype.readFile
    let wholeFileReads = 0
    prototype.readFile = async function (...args: unknown[]) { wholeFileReads++; return Reflect.apply(originalReadFile, this, args) as Promise<unknown> }
    try {
      const result = await copyFileHistoryForResume(log)
      expect(result.failedSnapshots).toBe(scenario === 'equal' ? 0 : 1)
      expect(wholeFileReads).toBe(0)
    } finally { prototype.readFile = originalReadFile }
    expect(await readFile(join(destDir, backup))).toEqual(dest)
  } finally {
    switchSession(originalSession); setIsInteractive(previousInteractive)
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    console.log(`Synthetic resume-copy fixture retained: ${root}`)
  }
}, 30000)
