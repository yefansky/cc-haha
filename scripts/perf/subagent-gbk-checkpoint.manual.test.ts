import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
function reply(block: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'text'; text: string }) {
  const tool = block.type === 'tool_use'
  return [
    event('message_start', { type: 'message_start', message: { id: 'gbk_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

test('diagnose GBK child file tools and checkpoint evidence', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/agent-gbk-flow-')
  const home = join(root, 'home'), workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true })
  const target = join(workspace, '编码测试.txt'), targetArg = target.replaceAll('\\', '/')
  const rejectUnrepresentable = process.env.GBK_REJECT_SAMPLE === '1'
  const checkpointSample = process.env.GBK_CHECKPOINT_SAMPLE === '1'
  await writeFile(target, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]))
  const neighbor = join(workspace, 'untouched.txt')
  await writeFile(neighbor, 'unchanged fixture')
  const requests: any[] = [], parentRequests: any[] = []
  const childMarker = 'Synthetic child GBK fixture.'
  let afterEdit: Buffer | undefined
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 })
    const body: any = await request.json()
    const isChild = body.messages.some((message: any) => message.role === 'user' && (typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n') : '').includes(childMarker))
    if (!isChild) {
      parentRequests.push(body)
      const parentBlock = parentRequests.length === 1
        ? { type: 'tool_use' as const, id: 'parent_agent', name: 'Agent', input: { description: 'GBK fixture', prompt: childMarker, subagent_type: 'general-purpose' } }
        : { type: 'text' as const, text: 'Parent fixture finished.' }
      return new Response(reply(parentBlock), { headers: { 'content-type': 'text/event-stream' } })
    }
    requests.push(body)
    if (requests.length === 3) afterEdit = await readFile(target)
    const block = requests.length === 1
      ? { type: 'tool_use' as const, id: 'read_fixture', name: 'Read', input: { file_path: targetArg } }
      : requests.length === 2
        ? { type: 'tool_use' as const, id: 'edit_fixture', name: 'Edit', input: { file_path: targetArg, old_string: '中文', new_string: '中国' } }
        : requests.length === 3
          ? { type: 'tool_use' as const, id: 'write_fixture', name: 'Write', input: { file_path: targetArg, content: rejectUnrepresentable ? '中国😀' : '中国好' } }
          : { type: 'text' as const, text: 'Fixture finished.' }
    return new Response(reply(block), { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TEMP: root, TMP: root, TMPDIR: root,
    CALLER_DIR: workspace, PWD: workspace, CI: '1', NODE_ENV: 'production', CC_HAHA_SKIP_DOTENV: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_PROMPT_HISTORY: '0', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1',
    ANTHROPIC_API_KEY: 'fake-loopback-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    CC_HAHA_EXPERIMENTAL_COMPACT_TODO: process.env.TODO_COMPACT_SAMPLE === '1' ? '1' : '0',
    CC_HAHA_EXPERIMENTAL_TRACKING_DEDUP: process.env.DEDUP_SAMPLE === '1' ? '1' : '0', CC_HAHA_TEST_PORT: String(server.port),
    CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: checkpointSample ? '1' : '0',
    BUN_OPTIONS: `--preload=${resolve('scripts/perf/offline-network-guard.js')}`,
  })
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '--allowedTools', 'Agent,Read,Edit,Write', '--output-format', 'stream-json', '--verbose', '-p', 'Run the GBK fixture.'], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 45_000)
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); clearTimeout(timer)
    if (exit !== 0 || requests.length !== 4 || parentRequests.length !== 2) throw new Error(`fixture exit=${exit}; child=${requests.length}; parent=${parentRequests.length}; error=${err.slice(0, 300)}`)
    const blocks = (request: any) => request.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
    const readResult = blocks(requests[1]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === 'read_fixture')
    expect(readResult?.is_error).not.toBe(true); expect(JSON.stringify(readResult?.content)).toContain('中文测试')
    for (const [index, id] of [[2, 'edit_fixture'], [3, 'write_fixture']] as const) {
      const result = blocks(requests[index]).find((block: any) => block.type === 'tool_result' && block.tool_use_id === id)
      expect(result).toBeDefined()
      if (id === 'write_fixture' && rejectUnrepresentable) {
        expect(result.is_error).toBe(true)
        expect(JSON.stringify(result.content)).toContain('GBK cannot represent')
      } else expect(result.is_error).not.toBe(true)
    }
    expect(afterEdit).toEqual(Buffer.from([0xd6, 0xd0, 0xb9, 0xfa, 0xb2, 0xe2, 0xca, 0xd4]))
    expect(await readFile(target)).toEqual(rejectUnrepresentable
      ? Buffer.from([0xd6, 0xd0, 0xb9, 0xfa, 0xb2, 0xe2, 0xca, 0xd4])
      : Buffer.from([0xd6, 0xd0, 0xb9, 0xfa, 0xba, 0xc3]))
    const events = out.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    const sessionId = events.find(event => typeof event.session_id === 'string')?.session_id
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i)
    if (checkpointSample && process.env.EXPECT_CHILD_RESTORE === '1') {
      const matches = Array.from(new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: join(home, '.claude', 'projects'), absolute: true }))
      expect(matches).toHaveLength(1)
      const entries = (await readFile(matches[0]!, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
      const updates = entries.filter(entry => entry.type === 'file-history-snapshot' && entry.isSnapshotUpdate)
      expect(updates.length).toBeGreaterThan(0)
      expect(updates.every(entry => entry.messageId === entry.snapshot.messageId)).toBe(true)
      if (process.env.CLI_LEGACY_SNAPSHOT_SAMPLE === '1') {
        const parentAssistant = entries.find(entry => entry.type === 'assistant' && entry.isSidechain === false)
        expect(parentAssistant?.uuid).toBeDefined()
        for (const update of updates) update.messageId = parentAssistant.uuid
        await writeFile(matches[0]!, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
      }
    }
    const previousConfig = process.env.CLAUDE_CONFIG_DIR, previousFetch = globalThis.fetch
    try {
      process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
      globalThis.fetch = (async () => { throw new Error('Network disabled in parent fixture') }) as unknown as typeof fetch
      const { sessionService } = await import('../../src/server/services/sessionService.js')
      const persisted = await sessionService.getSessionMessagesWithEvidence(sessionId)
      expect(persisted.transcriptEvidenceComplete).toBe(true)
      const prompt = persisted.messages.find(message => message.type === 'user' && message.content === 'Run the GBK fixture.')
      expect(prompt).toBeDefined()
      if (process.env.CLI_FORK_REOPEN_SAMPLE === '1') {
        if (!checkpointSample || process.env.EXPECT_CHILD_RESTORE !== '1') throw new Error('Fork reopen requires a restorable child checkpoint')
        const forkId = randomUUID()
        const prefix = [process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use']
        const invoke = async (args: string[]) => {
          const process = Bun.spawn([...prefix, ...args], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
          const timer = setTimeout(() => process.kill(), 45_000)
          try { return await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]) }
          finally { clearTimeout(timer) }
        }
        const source = process.env.CLI_PATH_FORK_SAMPLE === '1'
          ? Array.from(new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: join(home, '.claude', 'projects'), absolute: true }))[0]!
          : sessionId
        const [forkOut, forkErr, forkExit] = await invoke(['--fork-session', '--session-id', forkId, '--resume', source, '--output-format', 'stream-json', '--verbose', '-p', 'Fork continuation fixture.'])
        if (forkExit !== 0) throw new Error(`Fork failed: ${forkErr.slice(0, 300)}`)
        expect(forkOut).toContain('Parent fixture finished.')
        const forked = await sessionService.getSessionMessagesWithEvidence(forkId)
        expect(forked.messages.some(message => message.id === prompt!.id)).toBe(true)
        expect(forked.messages.some(message => message.type === 'user' && message.content === 'Fork continuation fixture.')).toBe(true)
        const [rewindOut, rewindErr, rewindExit] = await invoke(['-p', '--resume', forkId, '--rewind-files', prompt!.id])
        if (rewindExit !== 0) throw new Error(`Fork reopen rewind failed: ${rewindErr.slice(0, 300)}`)
        expect(rewindOut).toContain('Files rewound to state at message')
        expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]))
        expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
        const originalAfter = await sessionService.getSessionMessagesWithEvidence(sessionId)
        expect(originalAfter.messages.map(message => message.id)).toEqual(persisted.messages.map(message => message.id))
        return
      }
      if (process.env.CLI_REWIND_SAMPLE === '1') {
        if (!checkpointSample || process.env.EXPECT_CHILD_RESTORE !== '1') throw new Error('CLI rewind sample requires a restorable child checkpoint')
        const changedBytes = await readFile(target)
        const missingSample = process.env.CLI_MISSING_SAMPLE === '1'
        const forkConflict = process.env.CLI_FORK_CONFLICT_SAMPLE === '1'
        const forkSample = forkConflict || process.env.CLI_FORK_SAMPLE === '1'
        const forkId = randomUUID()
        let conflictingBackup: string | undefined
        if (forkConflict) {
          const matches = Array.from(new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: join(home, '.claude', 'projects'), absolute: true }))
          const entries = (await readFile(matches[0]!, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
          const update = entries.find(entry => entry.type === 'file-history-snapshot' && entry.isSnapshotUpdate)
          const backup = (Object.values(update.snapshot.trackedFileBackups) as any[])[0].backupFileName
          const forkDir = join(home, '.claude', 'file-history', forkId)
          await mkdir(forkDir, { recursive: true })
          conflictingBackup = join(forkDir, backup)
          await writeFile(conflictingBackup, 'conflicting fixture')
        }
        if (missingSample) {
          const matches = Array.from(new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: join(home, '.claude', 'projects'), absolute: true }))
          expect(matches).toHaveLength(1)
          const entries = (await readFile(matches[0]!, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
          const update = entries.find(entry => entry.type === 'file-history-snapshot' && entry.isSnapshotUpdate)
          expect(update).toBeDefined()
          for (const backup of Object.values(update.snapshot.trackedFileBackups) as any[]) backup.backupFileName = 'nonexistent-fixture@v1'
          await writeFile(matches[0]!, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
        }
        const resumeSource = process.env.CLI_PATH_RESUME_SAMPLE === '1'
          ? Array.from(new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: join(home, '.claude', 'projects'), absolute: true }))[0]!
          : sessionId
        const resumed = Bun.spawn([process.execPath, '--no-env-file', '--feature=TRANSCRIPT_CLASSIFIER', '--preload=' + resolve('scripts/perf/offline-network-guard.js'), '--preload=' + resolve('preload.ts'), resolve('src/entrypoints/cli.tsx'), '--no-computer-use', '-p', '--resume', resumeSource, ...(forkSample ? ['--fork-session', '--session-id', forkId] : []), '--rewind-files', prompt!.id], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true })
        const timer = setTimeout(() => resumed.kill(), 45_000)
        const [resumeOut, resumeErr, resumeExit] = await Promise.all([new Response(resumed.stdout).text(), new Response(resumed.stderr).text(), resumed.exited]); clearTimeout(timer)
        if (forkConflict) {
          expect(resumeExit).not.toBe(0)
          expect(resumeOut).not.toContain('Files rewound to state at message')
          expect(resumeErr).toContain('Could not safely copy file checkpoints')
          expect(await readFile(target)).toEqual(changedBytes)
          expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
          expect(await readFile(conflictingBackup!, 'utf8')).toBe('conflicting fixture')
          return
        }
        if (missingSample) {
          expect(resumeExit).not.toBe(0)
          expect(resumeErr).toContain('Failed to rewind')
          expect(resumeOut).not.toContain('Files rewound to state at message')
          expect(await readFile(target)).toEqual(changedBytes)
          expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
          return
        }
        if (resumeExit !== 0) throw new Error(`CLI resume/rewind exit=${resumeExit}: ${resumeErr.slice(0, 300)}`)
        expect(resumeOut).toContain('Files rewound to state at message')
        expect(await readFile(target)).toEqual(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]))
        expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
        const backupFiles = Array.from(new Bun.Glob('**/*@v1').scanSync({ cwd: join(home, '.claude', 'file-history'), absolute: true }))
        expect(backupFiles.length).toBeGreaterThan(0)
        for (const backup of backupFiles) {
          expect((await stat(backup)).nlink).toBe(1)
          expect(await readFile(backup)).toEqual(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]))
        }
        await writeFile(target, changedBytes)
      }
      const { handleSessionsApi } = await import('../../src/server/api/sessions.js')
      const url = new URL(`http://127.0.0.1/api/sessions/${sessionId}/turn-checkpoints`)
      const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', sessionId, 'turn-checkpoints'])
      expect(response.status).toBe(200)
      const body = await response.json() as { checkpoints: Array<{ target: { targetUserMessageId: string }; code: { filesChanged: string[] }; restoreAvailable: boolean }> }
      const checkpoint = body.checkpoints.find(item => item.target.targetUserMessageId === prompt!.id)
      expect(checkpoint).toBeDefined()
      expect(checkpoint!.code.filesChanged.map(path => path.replaceAll('\\', '/').toLowerCase())).toContain(targetArg.toLowerCase())
      console.log(`Diagnostic checkpoint restoreAvailable=${checkpoint!.restoreAvailable}; files=${JSON.stringify(checkpoint!.code.filesChanged.map(path => relative(workspace, path)))}`)
      const expectRestorable = checkpointSample && process.env.EXPECT_CHILD_RESTORE === '1'
      expect(checkpoint!.restoreAvailable).toBe(expectRestorable)
      const beforeRewind = await readFile(target)
      const rewindUrl = new URL(`http://127.0.0.1/api/sessions/${sessionId}/rewind`)
      let rewindRejected = false
      try {
        const rewind = await handleSessionsApi(new Request(rewindUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'files', targetUserMessageId: prompt!.id, paths: [targetArg] }) }), rewindUrl, ['api', 'sessions', sessionId, 'rewind'])
        console.log(`Diagnostic rewind status=${rewind?.status}; body=${rewind ? await rewind.clone().text() : 'no response'}`)
        rewindRejected = Boolean(rewind && rewind.status >= 400)
      } catch (error) {
        console.log(`Diagnostic rewind rejection: ${error instanceof Error ? error.message : String(error)}`)
        rewindRejected = error instanceof Error && /restor|checkpoint/i.test(error.message)
      }
      expect(rewindRejected).toBe(!expectRestorable)
      expect(await readFile(target)).toEqual(expectRestorable ? Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]) : beforeRewind)
      expect(await readFile(neighbor, 'utf8')).toBe('unchanged fixture')
      const afterRewind = await sessionService.getSessionMessagesWithEvidence(sessionId)
      expect(afterRewind.messages.map(message => message.id)).toEqual(persisted.messages.map(message => message.id))
    } finally {
      globalThis.fetch = previousFetch
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig
    }
    console.log(`Synthetic GBK fixture: ${requests.length} requests; compact=${process.env.TODO_COMPACT_SAMPLE === '1'}; rejectedWrite=${rejectUnrepresentable}; checkpoints=${checkpointSample}`)
  } finally { server.stop(true); console.log(`Isolated synthetic runtime retained at: ${root}`) }
}, 60000)
