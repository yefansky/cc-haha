import { createHash, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { readFile, mkdir, access, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileNoThrow } from '../execFileNoThrow.js'
import { logForDebugging } from '../debug.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { launchLegacyKeeper, type LegacyKeeper } from './legacyHelperKeeper.js'
import { legacyHelperTimeout } from './legacyHelperPolicy.js'
import { getComputerUseLockOwnerId } from './computerUseLock.js'
import { launchLegacyHelper, LegacyHelperProcessError } from './legacyHelperProcess.js'
import { assertComputerUseRequestActive } from './requestGuard.js'
import { InputBatchError, type InputBatchResult } from '../../vendor/computer-use-mcp/executor.js'
import { buildPipInstallAttempts } from './pipInstall.js'
import { loadStoredComputerUseConfig } from './preauthorizedConfig.js'
import { syncComputerUseRuntimeFiles } from './runtimeResources.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '../../..')

// All runtime state lives in ~/.claude/.runtime — writable in both dev and
// bundled (Tauri app) modes. The setup API (or ensureRuntimeFiles below)
// populates requirements.txt and mac_helper.py here.
const runtimeStateRoot = path.join(getClaudeConfigHomeDir(), '.runtime')
const venvRoot = path.join(runtimeStateRoot, 'venv')
const installStampPath = path.join(runtimeStateRoot, 'requirements.sha256')

const isWindows = process.platform === 'win32'

// Always read from ~/.claude/.runtime/ — works in both dev and bundled mode.
const requirementsPath = path.join(runtimeStateRoot, 'requirements.txt')
const helperFileName = isWindows ? 'win_helper.py' : 'mac_helper.py'
const helperPath = path.join(runtimeStateRoot, helperFileName)

let bootstrapPromise: Promise<void> | undefined

function getPythonCommandEnv(): NodeJS.ProcessEnv | undefined {
  if (!isWindows) return undefined
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
}

function pythonBinPath(): string {
  return isWindows
    ? path.join(venvRoot, 'Scripts', 'python.exe')
    : path.join(venvRoot, 'bin', 'python3')
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function runOrThrow(file: string, args: string[], label: string): Promise<string> {
  const { code, stdout, stderr } = await execFileNoThrow(file, args, { useCwd: false })
  if (code !== 0) {
    throw new Error(`${label} failed with code ${code}: ${stderr || stdout || 'unknown error'}`)
  }
  return stdout
}

export async function runPipInstallWithFallback(
  baseArgs: string[],
  label: string,
  run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> = args =>
    execFileNoThrow(pythonBinPath(), args, { useCwd: false }),
): Promise<void> {
  let firstFailure = ''
  for (const args of buildPipInstallAttempts(baseArgs)) {
    const { code, stdout, stderr } = await run(args)
    if (code === 0) return
    if (!firstFailure) {
      firstFailure = `${label} failed with code ${code}: ${stderr || stdout || 'unknown error'}`
    }
  }
  throw new Error(firstFailure || `${label} failed`)
}

export async function installRuntimeDependencies(
  requirementsPath: string,
  install: typeof runPipInstallWithFallback = runPipInstallWithFallback,
): Promise<void> {
  await install(['-m', 'pip', 'install', '--upgrade', 'pip'], 'pip upgrade')
  await install(['-m', 'pip', 'install', '-r', requirementsPath], 'python dependency install')
}

async function getVenvCreationPythonCommand(): Promise<string> {
  const config = await loadStoredComputerUseConfig()
  if (config.pythonPath) return config.pythonPath
  return isWindows ? 'python' : 'python3'
}

export async function normalizeWindowsPythonIntegrity(
  executable: string,
  platform: NodeJS.Platform = process.platform,
  run: typeof runOrThrow = runOrThrow,
): Promise<void> {
  if (platform !== 'win32') return
  // A venv executable copied under a Low-labeled profile otherwise launches Low.
  await run('icacls', [executable, '/setintegritylevel', 'Medium'], 'Python runtime integrity normalization')
}

export async function ensureBootstrapped(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise
  bootstrapPromise = (async () => {
    // Extract runtime files (requirements.txt, mac_helper.py) to state dir
    await syncComputerUseRuntimeFiles(runtimeStateRoot)

    if (!(await pathExists(pythonBinPath()))) {
      logForDebugging('creating runtime venv at %s', { level: 'debug' })
      const pythonCmd = await getVenvCreationPythonCommand()
      await runOrThrow(pythonCmd, ['-m', 'venv', venvRoot], 'python venv creation')
    }

    await normalizeWindowsPythonIntegrity(pythonBinPath())

    const pipBin = isWindows
      ? path.join(venvRoot, 'Scripts', 'pip.exe')
      : path.join(venvRoot, 'bin', 'pip')
    if (!(await pathExists(pipBin))) {
      logForDebugging('bootstrapping pip with ensurepip', { level: 'debug' })
      await runOrThrow(pythonBinPath(), ['-m', 'ensurepip', '--upgrade'], 'ensurepip')
    }

    const requirements = await readFile(requirementsPath, 'utf8')
    const digest = createHash('sha256').update(requirements).digest('hex')
    let installedDigest = ''
    try {
      installedDigest = (await readFile(installStampPath, 'utf8')).trim()
    } catch {}

    if (installedDigest !== digest) {
      logForDebugging('installing python runtime dependencies', { level: 'debug' })
      await installRuntimeDependencies(requirementsPath)
      await writeFile(installStampPath, `${digest}\n`, 'utf8')
    }
  })()

  try {
    await bootstrapPromise
  } catch (error) {
    bootstrapPromise = undefined
    throw error
  }
}

type LegacyTurn = {
  owner: string; statePath: string; gatePath: string; turnCancelFile: string; lockOwnerId: string;
  inputIssued: boolean; heldInput: boolean; closing: boolean; keeper?: LegacyKeeper;
  active: Set<{ cancelFile: string; exited: Promise<void>; closed: boolean; input: boolean }>
}
const turns = new WeakMap<AbortSignal, LegacyTurn>()
const preparingTurns = new WeakMap<AbortSignal, Promise<LegacyTurn>>()
const liveTurns = new Set<LegacyTurn>()
const isolated = new Map<LegacyTurn | undefined, string>()
const inputCommands = new Set(['input_batch', 'key', 'hold_key', 'type', 'click', 'drag', 'move_mouse', 'scroll', 'mouse_down', 'mouse_up', 'paste_clipboard', 'temporary_clipboard_begin'])

type LegacyResponse<T> = {
  ok: boolean; result?: T; error?: { message?: string };
  legacyInput?: { releaseConfirmed: boolean; owner: string; keys: string[]; buttons: string[]; clipboardPending?: boolean }
}

export function isLegacyComputerUseIsolated(): boolean { return isolated.size > 0 }
export function hasLegacyHeldInput(signal?: AbortSignal): boolean {
  const candidates = signal ? [turns.get(signal)].filter((turn): turn is LegacyTurn => !!turn) : [...liveTurns]
  return candidates.some(turn => turn.heldInput || [...turn.active].some(active => active.input))
}
function ownedEnvironment(turn: LegacyTurn | undefined): NodeJS.ProcessEnv {
  return { ...(getPythonCommandEnv() ?? process.env), ...(turn ? {
    CC_HAHA_LEGACY_INPUT_STATE: turn.statePath, CC_HAHA_LEGACY_INPUT_OWNER: turn.owner,
    CC_HAHA_LEGACY_EXECUTION_GATE: turn.gatePath, CC_HAHA_LEGACY_TURN_CANCEL_FILE: turn.turnCancelFile,
    CC_HAHA_LEGACY_LOCK_PATH: path.join(getClaudeConfigHomeDir(), 'computer-use.lock'),
    CC_HAHA_LEGACY_LOCK_OWNER: turn.lockOwnerId, CC_HAHA_LEGACY_HOST_PID: String(process.pid),
  } : {}) }
}
async function ensureInputKeeper(turn: LegacyTurn): Promise<void> {
  turn.keeper ??= launchLegacyKeeper({ executable: pythonBinPath(), args: [helperPath, 'cleanup_owner'],
    cwd: runtimeStateRoot, env: ownedEnvironment(turn), owner: turn.owner,
    onFailure: error => {
      isolated.set(turn, error.message)
      // Stop this owner's helpers even when an already-fulfilled ready promise cannot reject again.
      try { writeFileSync(turn.turnCancelFile, 'cancelled', { flag: 'w' }) } catch { /* Isolation remains set. */ }
      for (const active of turn.active) {
        try { writeFileSync(active.cancelFile, 'cancelled', { flag: 'w' }) } catch { /* Exit must still be confirmed. */ }
      }
    } })
  await turn.keeper.ready
  turn.keeper.assertLive()
}

async function turnFor(signal: AbortSignal | undefined): Promise<LegacyTurn | undefined> {
  if (!signal) return undefined
  const turn = turns.get(signal)
  if (turn) {
    if (turn.closing) throw new Error('Legacy Computer Use turn is already closing')
    return turn
  }
  let preparation = preparingTurns.get(signal)
  if (!preparation) {
    preparation = createTurn(signal)
    preparingTurns.set(signal, preparation)
    void preparation.finally(() => preparingTurns.delete(signal)).catch(() => {})
  }
  const created = await preparation
  if (created.closing) throw new Error('Legacy Computer Use turn is already closing')
  return created
}
async function createTurn(signal: AbortSignal): Promise<LegacyTurn> {
  const controls = path.join(runtimeStateRoot, 'legacy-controls')
  await mkdir(controls, { recursive: true, mode: 0o700 })
  const owner = randomUUID()
  const turn: LegacyTurn = { owner, statePath: path.join(controls, `${owner}.input.json`), gatePath: path.join(controls, `${owner}.gate`),
    turnCancelFile: path.join(controls, `${owner}.turn-cancel`), lockOwnerId: getComputerUseLockOwnerId(),
    inputIssued: false, heldInput: false, closing: false, active: new Set() }
  try {
    await writeFile(turn.gatePath, '', { flag: 'wx', mode: 0o600 })
    await writeFile(turn.statePath, JSON.stringify({ version: 1, owner, keys: [], buttons: [] }), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    await Promise.all([turn.gatePath, turn.statePath].map(filename => rm(filename, { force: true }).catch(() => {})))
    throw error
  }
  turns.set(signal, turn)
  liveTurns.add(turn)
  return turn
}

async function invokeLegacy<T>(command: string, payload: Record<string, unknown>, turn: LegacyTurn | undefined,
  signal?: AbortSignal, cleanup = false): Promise<LegacyResponse<T>> {
  const controls = path.join(runtimeStateRoot, 'legacy-controls')
  await mkdir(controls, { recursive: true, mode: 0o700 })
  const cancelFile = path.join(controls, `${randomUUID()}.cancel`)
  if (!cleanup) assertComputerUseRequestActive()
  if (!cleanup && turn?.closing) throw new Error('Legacy Computer Use turn is already closing')
  const checkActive = () => {
    assertComputerUseRequestActive()
    if (inputCommands.has(command)) {
      if (!turn?.keeper) throw new Error('Legacy input owner is missing before dispatch')
      turn.keeper.assertLive()
    }
  }
  const invocation = launchLegacyHelper({
    executable: pythonBinPath(), args: [helperPath, command, '--payload', JSON.stringify(payload)],
    cwd: runtimeStateRoot, env: { ...ownedEnvironment(turn), CC_HAHA_LEGACY_CANCEL_FILE: cancelFile },
    signal: cleanup ? undefined : signal,
    checkActive: cleanup ? undefined : checkActive,
    requestCancel: () => { writeFileSync(cancelFile, 'cancelled', { flag: 'w' }) },
    timeoutMs: cleanup ? 5000 : legacyHelperTimeout(command, payload),
  })
  const active = { cancelFile, exited: invocation.exited, closed: false, input: inputCommands.has(command) }
  turn?.active.add(active)
  void invocation.exited.then(() => {
    active.closed = true; turn?.active.delete(active)
    void rm(cancelFile, { force: true }).catch(() => {})
  })
  try {
    const result = await invocation.result
    let parsed: LegacyResponse<T>
    try { parsed = JSON.parse(result.stdout) } catch {
      if (inputCommands.has(command) || cleanup) isolated.set(turn, 'Legacy input result or release receipt is unknown')
      throw new Error(result.stderr || 'Python helper returned invalid JSON; the operation was not retried')
    }
    if ((inputCommands.has(command) || cleanup) && (!parsed.legacyInput || parsed.legacyInput.owner !== turn?.owner ||
      parsed.legacyInput.releaseConfirmed !== true || !Array.isArray(parsed.legacyInput.keys) || !Array.isArray(parsed.legacyInput.buttons) ||
      !parsed.legacyInput.keys.every(key => typeof key === 'string') || !parsed.legacyInput.buttons.every(button => typeof button === 'string'))) {
      isolated.set(turn, 'Legacy input release has not been confirmed; Computer Use remains isolated')
      if (command === 'input_batch' && parsed.result) {
        throw new InputBatchError(isolated.get(turn)!, parsed.result as InputBatchResult)
      }
      throw new Error(isolated.get(turn))
    }
    if (turn && parsed.legacyInput?.owner === turn.owner) turn.heldInput = parsed.legacyInput.keys.length > 0 || parsed.legacyInput.buttons.length > 0 || parsed.legacyInput.clipboardPending === true
    if (result.cancelled || result.timedOut || result.outputLimited) {
      if (parsed.legacyInput?.keys.length || parsed.legacyInput?.buttons.length) isolated.set(turn, 'Cancelled legacy request still owns input; cleanup is required')
      const message = result.timedOut ? 'Python helper timed out; the operation was not retried' : result.outputLimited ? 'Python helper output limit exceeded; the operation was not retried' : 'Python helper cancelled; the operation was not retried'
      if (command === 'input_batch' && parsed.result) throw new InputBatchError(message, parsed.result as InputBatchResult)
      throw new Error(message)
    }
    if (!parsed.ok || result.code !== 0) throw new Error(parsed.error?.message || result.stderr || `Python helper ${command} failed`)
    return parsed
  } catch (error) {
    if (error instanceof LegacyHelperProcessError && !error.exitConfirmed) isolated.set(turn, error.message)
    throw error
  }
}

/** Keep the existing non-Windows helper protocol independent of Windows native coexistence. */
async function callOriginalPlatformHelper<T>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
  await ensureBootstrapped()
  const { code, stdout, stderr } = await execFileNoThrow(
    pythonBinPath(),
    [helperPath, command, '--payload', JSON.stringify(payload)],
    { useCwd: false, env: getPythonCommandEnv() },
  )

  if (code !== 0 && !stdout.trim()) {
    throw new Error(stderr || `Python helper ${command} failed with code ${code}`)
  }

  let parsed: { ok: boolean; result?: T; error?: { message?: string } }
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(stderr || stdout || `Python helper ${command} returned invalid JSON`)
  }

  if (!parsed.ok) {
    throw new Error(parsed.error?.message || `Python helper ${command} failed`)
  }

  return parsed.result as T
}

export async function callPythonHelper<T>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
  if (!isWindows) return callOriginalPlatformHelper<T>(command, payload)
  legacyHelperTimeout(command, payload)
  const signal = assertComputerUseRequestActive()
  if (isLegacyComputerUseIsolated()) throw new Error('Legacy Computer Use remains isolated until owned input and processes are cleaned up')
  if (inputCommands.has(command) && !signal) throw new Error('Legacy input requires a current Computer Use request')
  await ensureBootstrapped()
  assertComputerUseRequestActive()
  const turn = await turnFor(signal)
  try { assertComputerUseRequestActive() } catch (error) {
    await cleanupLegacyComputerUseAfterTurn(signal)
    throw error
  }
  if (turn && inputCommands.has(command)) {
    if ([...liveTurns].some(other => other !== turn && (other.heldInput || [...other.active].some(active => active.input)))) {
      throw new Error('Another legacy turn still owns input; release it before switching turns')
    }
    try { await ensureInputKeeper(turn); assertComputerUseRequestActive() } catch (error) {
      await cleanupLegacyComputerUseAfterTurn(signal)
      throw error
    }
    turn.inputIssued = true
  }
  const parsed = await invokeLegacy<T>(command, payload, turn, signal)
  assertComputerUseRequestActive()
  return parsed.result as T
}

/** The cleanup capability is fixed to this turn's ledger; callers cannot pass new clipboard contents. */
export async function withLegacyTemporaryClipboard<T>(text: string, run: () => Promise<T>): Promise<T> {
  if (!isWindows) throw new Error('Owned temporary clipboard protocol is Windows-only')
  const signal = assertComputerUseRequestActive()
  if (!signal) throw new Error('Temporary clipboard requires a current Computer Use request')
  try {
    await callPythonHelper('temporary_clipboard_begin', { text })
    return await run()
  } finally {
    const turn = turns.get(signal)
    if (turn) {
      if ([...turn.active].some(active => !active.closed)) {
        isolated.set(turn, 'Legacy helper exit remains unconfirmed before clipboard restoration')
        throw new Error(isolated.get(turn))
      }
      await invokeLegacy('temporary_clipboard_restore', {}, turn, undefined, true)
    }
  }
}

/** Cleanup is intentionally independent of the cancelled signal and current session. */
export async function cleanupLegacyComputerUseAfterTurn(signal?: AbortSignal): Promise<void> {
  if (!isWindows || !signal) return
  await preparingTurns.get(signal)
  const turn = turns.get(signal)
  if (!turn) return
  turn.closing = true
  try { writeFileSync(turn.turnCancelFile, 'cancelled', { flag: 'w' }) } catch (error) {
    isolated.set(turn, 'Legacy turn cancellation could not be recorded')
    throw error
  }
  for (const active of turn.active) {
    try { writeFileSync(active.cancelFile, 'cancelled', { flag: 'w' }) } catch { /* Bounded confirmation below still applies. */ }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all([...turn.active].map(active => active.exited)),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Legacy helper exit is unconfirmed during cleanup')), 6500) }),
  ]).catch(error => { isolated.set(turn, error.message); throw error }).finally(() => clearTimeout(timer))
  try {
    if (turn.keeper) {
      try { await turn.keeper.close() } catch (error) {
        if (!turn.keeper.isClosed()) throw error
        if (turn.inputIssued || turn.keeper.isReady()) {
          // The old owner has actually exited and all ordinary children above have exited.
          // This fixed command may only release this turn's ledger, never repeat its operation.
          const result = await invokeLegacy<boolean>('release_owned_input', {}, turn, undefined, true)
          if (!result.legacyInput?.releaseConfirmed || result.legacyInput.keys.length || result.legacyInput.buttons.length || result.legacyInput.clipboardPending) {
            throw new Error('Legacy input owner crashed and owned resource release remains unconfirmed')
          }
        }
        // A failed readiness handshake with no issued input needs no OS input cleanup.
      }
    } else if (turn.inputIssued) {
      const result = await invokeLegacy<boolean>('release_owned_input', {}, turn, undefined, true)
      if (!result.legacyInput?.releaseConfirmed || result.legacyInput.keys.length || result.legacyInput.buttons.length) {
        throw new Error('Legacy owned input release remains unconfirmed')
      }
    }
  } catch (error) {
    isolated.set(turn, error instanceof Error ? error.message : String(error))
    throw error
  }
  isolated.delete(turn)
  turns.delete(signal)
  liveTurns.delete(turn)
  await Promise.all([turn.statePath, turn.gatePath, turn.turnCancelFile].map(filename => rm(filename, { force: true }))).catch(() => {
    logForDebugging('[Computer Use] Retained an empty legacy input ledger after cleanup')
  })
}

export function getRuntimePaths(): { projectRoot: string; runtimeStateRoot: string; venvRoot: string } {
  return { projectRoot, runtimeStateRoot, venvRoot }
}
