import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getComputerUseRuntimeResources, syncComputerUseRuntimeFiles } from './runtimeResources.js'

test('shared embedded resources upgrade stale helpers on both platforms without changing venv or dependency stamp', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cu-runtime-resources-'))
  try {
    for (const platform of ['win32', 'darwin'] as const) {
      const root = path.join(directory, platform), resources = getComputerUseRuntimeResources(platform)
      const stamp = createHash('sha256').update(resources.requirements).digest('hex')
      await mkdir(path.join(root, 'venv'), { recursive: true })
      await writeFile(path.join(root, 'venv', 'keep'), 'existing installed environment')
      await writeFile(path.join(root, 'requirements.txt'), resources.requirements)
      await writeFile(path.join(root, 'requirements.sha256'), stamp)
      await writeFile(path.join(root, resources.helperFileName), '# legacy helper without owner protocol\n')
      await Promise.all(Array.from({ length: 4 }, () => syncComputerUseRuntimeFiles(root, platform)))
      expect(await readFile(path.join(root, resources.helperFileName), 'utf8')).toBe(resources.helper)
      if (platform === 'win32') expect(resources.helper).toContain('def cleanup_owner_main()')
      else expect(resources.helper).not.toContain('def cleanup_owner_main()')
      expect(await readFile(path.join(root, 'requirements.sha256'), 'utf8')).toBe(stamp)
      expect(await readFile(path.join(root, 'venv', 'keep'), 'utf8')).toBe('existing installed environment')
      expect((await readdir(root)).some(name => name.endsWith('.tmp'))).toBe(false)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a standalone compiled bootstrap replaces an old helper before use with matching installed requirements and no source runtime', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cu-runtime-compiled-'))
  try {
    const config = path.join(directory, 'profile'), runtime = path.join(config, '.runtime')
    const windows = process.platform === 'win32'
    const resources = getComputerUseRuntimeResources()
    const bin = path.join(runtime, 'venv', windows ? 'Scripts' : 'bin')
    await mkdir(bin, { recursive: true })
    // These files are deliberately not executable. Bootstrap must preserve them and run no Python/pip.
    await writeFile(path.join(bin, windows ? 'python.exe' : 'python3'), 'existing venv marker')
    await writeFile(path.join(bin, windows ? 'pip.exe' : 'pip'), 'existing pip marker')
    const stamp = createHash('sha256').update(resources.requirements).digest('hex')
    await writeFile(path.join(runtime, 'requirements.txt'), resources.requirements)
    await writeFile(path.join(runtime, 'requirements.sha256'), stamp)
    await writeFile(path.join(runtime, resources.helperFileName), '# old installed helper; no cleanup_owner\n')
    const bridge = path.join(import.meta.dir, 'pythonBridge.ts').replaceAll('\\', '/')
    const entry = path.join(directory, 'entry.ts'), executable = path.join(directory, windows ? 'upgrade.exe' : 'upgrade')
    await writeFile(entry, `import {ensureBootstrapped,getRuntimePaths} from ${JSON.stringify(bridge)};import {existsSync} from 'node:fs';await ensureBootstrapped();console.log(JSON.stringify({bootstrapped:true,sourceRuntimeExists:existsSync(getRuntimePaths().projectRoot+'/runtime')}))`)
    const env: Record<string, string> = { CLAUDE_CONFIG_DIR: config, PIP_NO_INDEX: '1' }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'BUN_INSTALL_CACHE_DIR', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH']) if (process.env[key]) env[key] = process.env[key]!
    // Optional cloud SDKs are unrelated to local bootstrap and absent in the baseline checkout.
    // Leave their lazy imports external instead of introducing any production/mock replacement.
    const optionalCloud = ['@aws-sdk/client-sts', '@aws-sdk/client-bedrock', '@anthropic-ai/bedrock-sdk', '@anthropic-ai/foundry-sdk', '@azure/identity', '@anthropic-ai/vertex-sdk']
    const build = Bun.spawn([process.execPath, 'build', '--compile', entry, '--outfile', executable, ...optionalCloud.flatMap(name => ['--external', name])], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' })
    const [buildOut, buildError, buildCode] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited])
    expect({ buildCode, diagnostic: buildCode ? buildOut + buildError : '' }).toEqual({ buildCode: 0, diagnostic: '' })
    // API and CLI may first use the same installed profile concurrently.
    await Promise.all(Array.from({ length: 3 }, async () => {
      const child = Bun.spawn([executable], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' })
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      expect(JSON.parse(stdout)).toEqual({ bootstrapped: true, sourceRuntimeExists: false })
    }))
    expect(await readFile(path.join(runtime, resources.helperFileName), 'utf8')).toBe(resources.helper)
    expect(await readFile(path.join(runtime, 'requirements.sha256'), 'utf8')).toBe(stamp)
    expect(await readFile(path.join(bin, windows ? 'python.exe' : 'python3'), 'utf8')).toBe('existing venv marker')
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)
