import { spawn } from 'node:child_process'
import { realpathSync, existsSync, readdirSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { buildNativeHeadlessCommand } from '../../entrypoints/ccHaha.js'
import type { EffortValue } from '../../utils/effort.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import { redactHeadlessText } from '../../utils/headlessRedaction.js'
import { selectHeadlessProvider } from '../../server/services/headlessProviderAuth.js'
import { createHeadlessProviderRuntime } from '../../server/services/headlessProviderRuntime.js'
import { ProviderService } from '../../server/services/providerService.js'
import { BUILT_IN_PROVIDER_IDS, type SavedProvider } from '../../server/types/provider.js'
import { getProviderModelCapability } from '../../utils/model/providerModelCapabilities.js'
import { getManagedEnvKeys } from '../../server/services/providerRuntimeEnv.js'

// The non-interactive child cannot prompt. Pass only literal files already
// read by the unrestricted parent and named in this assignment, never a directory.
export function delegatedReadRules(paths: string[], assignment: string, mode: string): string[] {
  if (mode !== 'bypassPermissions') return []
  const text = assignment.replaceAll('\\', '/')
  const rules: string[] = []
  for (const path of paths) {
    const normalized = path.replaceAll('\\', '/')
    if (!isAbsolute(path) || normalized.startsWith('//') || /[*?[\]()\r\n]/.test(normalized)) continue
    const start = text.indexOf(normalized)
    if (start < 0) continue
    const next = text[start + normalized.length]
    if (next && !/[\s，。；、：！？”’」】,;:!"'）)\x60]/.test(next)) continue
    try {
      if (realpathSync.native(path) !== path || !statSync(path).isFile()) continue
    } catch { continue }
    rules.push('Read(/' + normalized.replace(/^([A-Za-z]):\//, '/$1/') + ')')
    if (rules.length === 16) break
  }
  return rules
}

export type RoutedHistoryEvent =
  | { type: 'assistant'; block: { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } }
  | { type: 'result'; toolId: string; content: string; failed: boolean }
  | { type: 'boundary'; trigger: 'manual' | 'auto'; preTokens: number }
  | { type: 'summary'; text: string }
  | { type: 'status'; compacting: boolean }
  | { type: 'complete'; provider?: string; verified: boolean }

type RoutedHistorySink = (event: RoutedHistoryEvent) => void

// Only cc-haha's own SDK has a known event contract. Never forward a raw
// SDK envelope, initial JSON prompt, hidden thinking or diagnostic fields.
function nativeHistory(sink: RoutedHistorySink, secrets: string[], prompt: string) {
  const open = new Set<string>()
  const used = new Set<string>()
  const compactBoundaries = new Set<string>()
  let waitingForSummary = false
  let valid = true
  let lastText = ''
  const masked = new Set(secrets)
  masked.add(prompt)
  try {
    const input = JSON.parse(prompt)
    for (const field of [input.system, input.systemContext, input.userContext]) {
      if (!field) continue
      for (const text of typeof field === 'string' ? [field] : Object.values(field)) {
        if (typeof text === 'string' && text.length >= 8) masked.add(text)
      }
    }
  } catch { /* Test and external callers may use a plain prompt. */ }
  const clean = (s: string) => {
    const result = redactHeadlessText(s, [...masked].filter(item => item.length <= s.length))
      .replace(/((?:api[_-]?key|password|authorization|access[_-]?token)\s*[:=]\s*)[^\s,;]+/gi, '$1[已打码]')
    if (result !== s) valid = false
    return result
  }
  const safeInput = (obj: Record<string, unknown>) => JSON.parse(JSON.stringify(obj, (key, value) => {
    if (/^(?:api[_-]?key|password|authorization|token|secret|cookie|system(?:prompt|context)?)$/i.test(key)) {
      valid = false
      return '[已打码]'
    }
    return typeof value === 'string' ? clean(value) : value
  }))
  const flushText = () => {
    if (lastText) sink({ type: 'assistant', block: { type: 'text', text: lastText } })
    lastText = ''
  }
  return {
    clean,
    observe(event: any) {
      if (event.parent_tool_use_id || event.isReplay || event.error || event.message?.isApiErrorMessage) return
      if (event.type === 'system') {
        if (event.subtype === 'status') sink({ type: 'status', compacting: event.status === 'compacting' })
        if (event.subtype === 'compact_boundary') {
          if (typeof event.uuid === 'string') {
            if (compactBoundaries.has(event.uuid)) return
            compactBoundaries.add(event.uuid)
          }
          flushText()
          if (open.size || waitingForSummary || event.compact_metadata?.preserved_segment) valid = false
          waitingForSummary = true
          sink({ type: 'boundary', trigger: event.compact_metadata?.trigger === 'manual' ? 'manual' : 'auto',
            preTokens: Number.isSafeInteger(event.compact_metadata?.pre_tokens) ? event.compact_metadata.pre_tokens : 0 })
        }
        return
      }
      if (event.type !== 'assistant' && event.type !== 'user') return
      const content = event.message?.content
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
      if (!Array.isArray(blocks)) { valid = false; return }
      for (const b of blocks) {
        if (event.type === 'assistant' && b?.type === 'text' && typeof b.text === 'string') {
          flushText()
          lastText = clean(b.text)
        } else if (event.type === 'assistant' && b?.type === 'tool_use') {
          flushText()
          if (typeof b.id !== 'string' || !b.id || typeof b.name !== 'string' || used.has(b.id) ||
            !b.input || typeof b.input !== 'object' || Array.isArray(b.input)) { valid = false; continue }
          used.add(b.id)
          open.add(b.id)
          sink({ type: 'assistant', block: { type: 'tool_use', id: clean(b.id), name: clean(b.name), input: safeInput(b.input) } })
        } else if (event.type === 'user' && b?.type === 'tool_result') {
          if (!open.delete(b.tool_use_id)) { valid = false; continue }
          if (typeof b.content !== 'string' && (!Array.isArray(b.content) || b.content.some((p: any) => p?.type !== 'text'))) valid = false
          const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content)
            ? b.content.flatMap((p: any) => p?.type === 'text' && typeof p.text === 'string' ? [p.text] : []).join('\n') : ''
          sink({ type: 'result', toolId: clean(b.tool_use_id), content: clean(text), failed: !!b.is_error })
        } else if (event.type === 'user' && waitingForSummary && event.isSynthetic && b?.type === 'text' &&
          typeof b.text === 'string' && b.text.startsWith('This session is being continued from a previous conversation')) {
          waitingForSummary = false
          sink({ type: 'summary', text: clean(b.text.split('If you need specific details from before compaction')[0]!.trim()) })
        } else if (b?.type !== 'thinking' && b?.type !== 'redacted_thinking') valid = false
      }
    },
    invalidate() { valid = false },
    finish(result: string) {
      // runAgent already records and yields the final answer exactly once.
      const matched = !!lastText && lastText.trim() === result.trim()
      if (!matched) flushText()
      sink({ type: 'complete', verified: valid && matched && !waitingForSummary && !open.size })
    },
  }
}

export type RoutedSubagentOptions = {
  model: string
  effort?: EffortValue
  provider?: string
  cli?: string
  prompt: string
  cwd: string
  signal: AbortSignal
  onPreview?: (snapshot: string, length: number) => void
  onHistory?: RoutedHistorySink
  parentModel: string
  allowedTools?: string[]
  maxTurns?: number
  permissions?: { deny: string[]; ask: string[]; planMode: boolean; readRules?: string[]; writeRules?: string[] }
  thinkingConfig?: ThinkingConfig
}

function routeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

function routeHeader(cli: string, options: RoutedSubagentOptions, provider: string): string {
  return `[route ${JSON.stringify({ method: 'cli', cli, model: options.model, effort: options.effort ?? 'inherit', provider })}]`
}

const retryableRouteFailures = new Set(['AUTH_REQUIRED', 'MODEL_UNAVAILABLE', 'ROUTE_UNAVAILABLE'])

export function classifySubagentFailure(message: string): string {
  if (/workspace trust required|do you trust the contents|workspace.{0,30}not trusted/i.test(message)) return 'WORKSPACE_UNTRUSTED'
  if (/sandbox.{0,80}(?:not available|not supported)|sandbox requires macos or linux/i.test(message)) return 'CLI_SANDBOX_UNAVAILABLE'
  if (/authentication_error|invalid_api_key|unauthenticated|authentication (?:failed|required)|unauthorized|not logged in|login required|please (?:log|sign) in|invalid api key|missing api key|token expired|expired token|\b401\b/i.test(message)) return 'AUTH_REQUIRED'
  if (/model_not_found|model_access_denied|model.{0,80}(?:does not exist|not found|not supported|unavailable|not available|invalid)|(?:unknown|unsupported|invalid) model/i.test(message)) return 'MODEL_UNAVAILABLE'
  if (/unknown (?:option|argument)|unrecognized (?:option|argument)|unexpected argument|invalid (?:option|argument)|required (?:option|argument).{0,40}missing/i.test(message)) return 'CLI_ARGUMENT_ERROR'
  if (/\b(?:502|503|504)\b|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|connection (?:error|failed)|fetch failed/i.test(message)) return 'ROUTE_UNAVAILABLE'
  return 'SUBAGENT_FAILED'
}

// One bounded child owns its environment and process tree. Never temporarily
// assign routing credentials to process.env: sibling agents run concurrently.
export async function executeRoutedSubagentProcess(command: string[], options: {
  cwd: string
  env: NodeJS.ProcessEnv
  prompt: string
  signal: AbortSignal
  onPreview?: (snapshot: string, length: number) => void
  onHistory?: RoutedHistorySink
  secrets?: string[]
  protocol: 'native' | 'codex' | 'cursor'
  timeoutMs?: number
}): Promise<string> {
  options.signal.throwIfAborted()
  const child = spawn(command[0]!, command.slice(1), {
    cwd: options.cwd, env: options.env, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  })
  const history = options.onHistory && options.protocol === 'native'
    ? nativeHistory(options.onHistory, options.secrets ?? [], options.prompt) : undefined
  let stopCode: string | undefined
  let bytes = 0
  let streamBytes = 0
  let text = ''
  let resultSeen = false
  let failed = false
  let activitySeen = false
  let preview = ''
  let length = 0
  let streamed = false
  let lastPreview = -Infinity
  const append = (chunk: unknown) => {
    if (typeof chunk !== 'string' || !chunk) return
    activitySeen = true
    length += chunk.length
    if (!options.onPreview) return
    preview += chunk
    const now = Date.now()
    if (now - lastPreview < 250) return
    lastPreview = now
    flushPreview()
  }
  const flushPreview = () => {
    if (!options.onPreview || !preview) return
    // A credential can span several deltas. Withhold unfinished prefixes.
    let visible = preview
    for (const key of options.secrets ?? []) {
      if (key.length < 4) continue
      for (const secret of [key, encodeURIComponent(key)]) {
        for (let n = Math.min(secret.length - 1, preview.length); n > 0; n--) {
          if (preview.endsWith(secret.slice(0, n))) {
            visible = visible.slice(0, preview.length - n)
            break
          }
        }
      }
    }
    options.onPreview(history?.clean(visible) ?? redactHeadlessText(visible, options.secrets), length)
  }
  let failureDetails = ''
  const stop = (code: string) => {
    if (stopCode) return
    stopCode = code
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.once('error', () => child.kill())
      killer.once('close', code => { if (code) child.kill() })
    } else if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
  }
  const abort = () => stop('INTERRUPTED')
  options.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop('TIMEOUT'), options.timeoutMs ?? 600_000)
  const bound = (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > 4_000_000) stop('OUTPUT_LIMIT')
  }
  child.stdout.on('data', bound)
  child.stderr.on('data', bound)
  child.stderr.on('data', chunk => { failureDetails = `${failureDetails}${chunk.toString()}`.slice(-16_000) })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    if (stopCode) return
    try {
      const event = JSON.parse(line)
      try { history?.observe(event) } catch { history?.invalidate() }
      // Partial packets duplicate the final response and include per-delta
      // envelopes. Bound them separately without relaxing the result limit.
      if (event.type === 'stream_event') {
        const size = Buffer.byteLength(line)
        streamBytes += size
        bytes -= size
        if (streamBytes > 32_000_000) return stop('OUTPUT_LIMIT')
      }
      if (event.type === 'stream_event' && !event.parent_tool_use_id) {
        const block = event.event
        if (block?.type === 'message_start') streamed = false
        if (block?.type === 'content_block_start' && block.content_block?.type === 'tool_use') activitySeen = true
        if (block?.type === 'content_block_delta' && block.delta?.type === 'text_delta') {
          streamed = true
          append(block.delta.text)
        }
      }
      if (event.error || event.is_error || event.errors) failureDetails = `${failureDetails}${JSON.stringify(event.error ?? event.errors ?? event.result ?? '')}`.slice(-16_000)
      if (event.type === 'assistant' && (event.error || event.isApiErrorMessage || event.message?.isApiErrorMessage)) {
        failureDetails = (failureDetails + JSON.stringify(event.message?.content ?? '')).slice(-16_000)
      }
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        const apiError = event.error || event.isApiErrorMessage || event.message?.isApiErrorMessage
        if (!apiError && !streamed && !event.parent_tool_use_id) {
          for (const block of event.message.content) if (block.type === 'text') append(block.text)
        }
        activitySeen ||= event.message.content.some((block: { type?: string; text?: string }) =>
          block.type === 'tool_use' || !apiError && block.type === 'text' && !!block.text)
      }
      if (event.type === 'result') {
        flushPreview()
        resultSeen = true
        failed ||= !!event.is_error
        text = typeof event.result === 'string' ? event.result : ''
      }
      if (options.protocol === 'codex') {
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') { append(event.item.text); text += `${event.item.text ?? ''}\n` }
        if (event.type === 'turn.completed') resultSeen = true
        if (event.type === 'turn.failed' || event.type === 'error') failed = true
      }
    } catch { history?.invalidate() /* Never expose malformed diagnostics. */ }
  })
  child.stdin.on('error', () => undefined)
  child.stdin.end(options.prompt)
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', () => reject(routeError('CLI_UNAVAILABLE', '无法启动指定命令行')))
      child.once('close', code => resolve(code ?? 1))
    })
    if (!resultSeen || options.protocol === 'codex') flushPreview()
    if (stopCode) throw routeError(stopCode, '子代理进程已终止')
    if (code || failed || !resultSeen) {
      const category = classifySubagentFailure(failureDetails)
      const errorCode = activitySeen && retryableRouteFailures.has(category) ? 'SUBAGENT_FAILED' : category
      throw routeError(errorCode, `子代理未成功完成（${category}）；未回显可能包含凭据的原始诊断`)
    }
    const result = history?.clean(text) ?? redactHeadlessText(text, options.secrets)
    history?.finish(result)
    return result
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', abort)
    lines.close()
  }
}

export function resolveExternalSubagentCommand(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const directories = (env.PATH ?? '').split(delimiter).filter(Boolean)
  if (process.platform === 'win32') {
    if (env.APPDATA) directories.push(join(env.APPDATA, 'npm'))
    if (env.LOCALAPPDATA) directories.push(join(env.LOCALAPPDATA, 'cursor-agent'))
    if (name === 'codex' && env.LOCALAPPDATA) {
      const bin = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
      try {
        const versions = readdirSync(bin, { withFileTypes: true })
          .filter(entry => entry.isDirectory())
          .map(entry => join(bin, entry.name))
          .filter(path => existsSync(join(path, 'codex.exe')))
          .sort((left, right) => statSync(join(right, 'codex.exe')).mtimeMs - statSync(join(left, 'codex.exe')).mtimeMs)
        directories.push(...versions)
      } catch { /* App installation is optional; continue with normal discovery. */ }
    }
  }
  const names = process.platform === 'win32' ? [`${name}.exe`] : [name]
  for (const directory of directories) {
    for (const candidate of names) {
      const path = join(directory, candidate)
      if (existsSync(path)) return [path]
    }
    if (process.platform === 'win32') {
      // npm's KSCC wrapper points to this native executable; bypass a shell.
      const kscc = join(directory, 'node_modules', '@seasun', 'kscc', 'kscc.exe')
      if (name === 'kscc' && existsSync(kscc)) return [kscc]
      const script = join(directory, `${name}.ps1`)
      if (name === 'cursor-agent' && existsSync(script)) return ['powershell.exe', '-NoProfile', '-NonInteractive', '-File', script]
    }
  }
  throw routeError('CLI_UNAVAILABLE', '本机没有找到指定命令行')
}

export function buildExternalSubagentArgs(cli: string, model: string, effort?: EffortValue, platform: NodeJS.Platform = process.platform): string[] {
  if (typeof effort === 'number') throw routeError('EFFORT_UNSUPPORTED', '外部命令行不支持数值思考深度')
  if (cli === 'codex') return ['exec', '--model', model, '--sandbox', 'read-only', '--ephemeral', '--json', ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []), '-']
  if (cli === 'cursor') {
    if (platform === 'win32') throw routeError('CLI_SANDBOX_UNAVAILABLE', '当前 Windows Cursor 不支持操作系统沙箱，尚未实测其 ask 模式写保护；请调配 native 或 codex')
    if (effort && /[\[\]]/.test(model)) throw routeError('EFFORT_UNSUPPORTED', '请使用未带参数的模型名称指定思考深度')
    return ['--print', '--mode', 'ask', '--sandbox', 'enabled', '--output-format', 'stream-json', '--model', effort ? `${model}[effort=${effort}]` : model]
  }
  if (cli === 'kscc') return ['--print', '--model', model, '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', ...(effort ? ['--effort', effort] : [])]
  throw routeError('CLI_UNSUPPORTED', '当前未验证此命令行的非交互协议，请选择 codex、cursor 或 kscc')
}

function supports(provider: SavedProvider, model: string): boolean {
  if (provider.modelCatalog?.length) return provider.modelCatalog.some(entry => entry.id === model)
  return Object.values(provider.models).includes(model) || Object.hasOwn(provider.modelContextWindows ?? {}, model)
}

export function buildExternalSubagentEnv(cli: string, inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...inherited }
  delete env.MAX_THINKING_TOKENS
  if (cli === 'kscc') {
    // KSCC shares Anthropic variable names but owns a separate login/config.
    // A cc-haha scoped proxy or config directory is not the KSCC CLI's identity.
    for (const key of [...getManagedEnvKeys(), 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST']) delete env[key]
    for (const key of Object.keys(env)) if (key.startsWith('CC_HAHA_')) delete env[key]
  }
  return env
}

export async function runRoutedSubagent(options: RoutedSubagentOptions): Promise<string> {
  const cli = options.cli?.trim().toLowerCase() ?? 'native'
  if (!options.model.trim()) throw routeError('INVALID_MODEL', '必须提供有效模型')
  if (options.maxTurns !== undefined && (!Number.isSafeInteger(options.maxTurns) || options.maxTurns < 1)) throw routeError('INVALID_LIMIT', '轮数限制必须是正整数')
  if (cli !== 'native' && cli !== 'cc-haha') {
    if (options.permissions?.deny.length || options.permissions?.ask.length) throw routeError('PERMISSION_UNSUPPORTED', '外部命令行无法精确保留父代理的动态权限规则')
    if (options.provider) throw routeError('PROVIDER_UNSUPPORTED', '外部命令行使用其自身配置，不支持映射 cc-haha 服务商；请用 native 指定服务商')
    const args = buildExternalSubagentArgs(cli, options.model, options.effort)
    if (options.maxTurns !== undefined) {
      if (cli !== 'kscc') throw routeError('LIMIT_UNSUPPORTED', '此命令行没有已验证的轮数限制参数')
      args.push('--max-turns', String(options.maxTurns))
    }
    const externalEnv = buildExternalSubagentEnv(cli, process.env)
    const result = await executeRoutedSubagentProcess([...resolveExternalSubagentCommand(cli === 'cursor' ? 'cursor-agent' : cli), ...args, ...(cli === 'cursor' ? [options.prompt] : [])], {
      ...options, onHistory: undefined, prompt: cli === 'cursor' ? '' : options.prompt, env: externalEnv, protocol: cli === 'codex' ? 'codex' : cli === 'cursor' ? 'cursor' : 'native',
    })
    return `${routeHeader(cli, options, `${cli}-config`)}\n[tools=read-only; native_thinking_mode=not-mapped; external_depth=effort-only]\n${result}`
  }

  const service = new ProviderService()
  let preferred: SavedProvider | undefined
  let missingLogin = false
  if (options.provider) {
    try {
      preferred = await selectHeadlessProvider(options.provider, 'subagent')
    } catch (error) {
      // A signed-out integration may no longer have a saved account. Unknown
      // or ambiguous references still require correction by the caller.
      if ((error as { code?: string }).code !== 'LOGIN_REQUIRED') throw error
      missingLogin = true
    }
  }
  // Trace identity is optional. The inherited process environment is the true
  // parent route even when desktop's mutable active provider has since changed.
  const parentId = process.env.CC_HAHA_SUBAGENT_PROVIDER_ID ?? process.env.CC_HAHA_TRACE_PROVIDER_ID
  // Validate a known inherited account against the current index, but retain
  // the parent's process-scoped environment when it is still usable.
  const inherited = !options.provider && parentId
    ? await selectHeadlessProvider(parentId, 'subagent').catch(() => undefined)
    : undefined
  const candidates: Array<SavedProvider | undefined> = [preferred]
  const attempts: string[] = []
  for (const provider of candidates) {
    options.signal.throwIfAborted()
    let runtime: Awaited<ReturnType<typeof createHeadlessProviderRuntime>> | undefined
    const id = provider?.id ?? (missingLogin ? options.provider! : parentId ?? 'inherited')
    try {
      if (!provider && missingLogin) throw routeError('AUTH_REQUIRED', '服务商未登录')
      const account = provider ?? inherited
      if (account?.modelCatalog?.length && !supports(account, options.model)) {
        throw routeError('MODEL_UNAVAILABLE', '模型不在服务商目录中')
      }
      if (account && !await service.hasProviderCredentials(account)) throw routeError('AUTH_REQUIRED', '服务商未登录')
      if (provider) runtime = await createHeadlessProviderRuntime(provider, options.model, options.cwd, process.env, 'subagent')
      const env = runtime?.env ?? { ...process.env }
      if (provider) env.CC_HAHA_SUBAGENT_PROVIDER_ID = provider.id
      delete env.CLAUDE_CODE_SUBAGENT_MODEL
      // A noninteractive plan child must not wait for a permission prompt or
      // gain write access through Shell/Agent/Skill. Keep dontAsk and intersect
      // the parent's pool with the verified read-only built-in tools.
      const readOnlyTools = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch'])
      const toolNames = (options.allowedTools ?? []).filter(name => !options.permissions?.planMode || readOnlyTools.has(name))
      const args = ['--print', '--model', options.model, '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', toolNames.join(',')]
      const settings: { permissions?: { deny: string[]; ask: string[]; allow?: string[] }; alwaysThinkingEnabled?: boolean } = {}
      if (options.permissions) settings.permissions = { deny: options.permissions.deny, ask: options.permissions.ask }
      if (settings.permissions && options.permissions?.readRules?.length && !options.permissions.planMode && toolNames.includes('Read')) {
        settings.permissions.allow = options.permissions.readRules
      }
      if (settings.permissions && options.permissions?.writeRules?.length && !options.permissions.planMode &&
          (toolNames.includes('Write') || toolNames.includes('Edit'))) {
        settings.permissions.allow = [...(settings.permissions.allow ?? []), ...options.permissions.writeRules]
      }
      if (options.thinkingConfig) {
        settings.alwaysThinkingEnabled = options.thinkingConfig.type !== 'disabled'
        if (options.thinkingConfig.type === 'adaptive') delete env.MAX_THINKING_TOKENS
        else env.MAX_THINKING_TOKENS = options.thinkingConfig.type === 'disabled' ? '0' : String(options.thinkingConfig.budgetTokens)
      }
      if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings))
      if (options.maxTurns !== undefined) args.push('--max-turns', String(options.maxTurns))
      if (options.effort !== undefined) {
        // Empty provider catalogs mean unknown capability, not an upstream
        // rejection. Explicit low/medium/high must reach the proxy/API; an
        // upstream rejection is then returned to the parent for a decision.
        if ((options.effort === 'xhigh' || options.effort === 'max') &&
          !/^gpt-|^o[1-9](?:-|$)/i.test(options.model) &&
          getProviderModelCapability(options.model, `${options.effort}_effort`, env.CC_HAHA_PROVIDER_MODEL_CAPABILITIES) !== true) {
          throw routeError('EFFORT_UNSUPPORTED', '该模型尚未确认支持此思考深度，请指定 low、medium 或 high')
        }
        env.CLAUDE_CODE_EFFORT_LEVEL = String(options.effort)
        env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = '1'
        // Suppressing experimental output_config would silently drop an
        // explicitly requested effort on third-party/scoped proxy routes.
        env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '0'
      }
      const result = await executeRoutedSubagentProcess(buildNativeHeadlessCommand(args, env), {
        ...options, env,
        onHistory: options.onHistory && (event => options.onHistory?.(event.type === 'complete'
          ? { ...event, provider: id } : event)),
        secrets: runtime?.secrets ?? [env.ANTHROPIC_API_KEY ?? '', env.ANTHROPIC_AUTH_TOKEN ?? ''], protocol: 'native',
      })
      return `${routeHeader('cc-haha', options, id)}\n${attempts.length ? `[previous_attempts=${attempts.join(',')}]\n` : ''}${result}`
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'SUBAGENT_FAILED'
      if (options.signal.aborted || ['INTERRUPTED', 'TIMEOUT', 'OUTPUT_LIMIT'].includes(code)) throw routeError(code, '子代理已停止，未继续调配')
      attempts.push(`${id}:${code}`)
      if (!retryableRouteFailures.has(code)) throw routeError(code, `${routeHeader('cc-haha', options, id)} attempts=${attempts.join(',')}；未自动重跑以避免重复操作`)
      if (candidates.length === 1) {
        try {
          const index = await service.listProviders({ readOnly: true })
          const available = [...index.providers]
          for (const builtin of BUILT_IN_PROVIDER_IDS) {
            if (builtin !== id) available.push(await selectHeadlessProvider(builtin, 'subagent'))
          }
          // activeId is the desktop default, not a global enable switch.
          const order = new Set([index.activeId, ...index.providerOrder, ...available.map(p => p.id)])
          for (const candidateId of order) {
            if (!candidateId || candidateId === id) continue
            const candidate = available.find(p => p.id === candidateId)
            if (candidate && supports(candidate, options.model)) candidates.push(candidate)
          }
        } catch { /* Preserve the original failure if discovery is unavailable. */ }
      }
    } finally { runtime?.dispose() }
  }
  throw routeError('SUBAGENT_ROUTING_FAILED', `所有允许的路由均未完成；${attempts.join(',')}。没有其他可用的同名模型服务商`)
}
