/**
 * WebSocket connection handler
 *
 * 管理 WebSocket 连接生命周期，处理消息路由。
 * 用户消息通过 CLI 子进程（stream-json 模式）处理，
 * CLI stdout 消息被转换为 ServerMessage 并转发到 WebSocket。
 */

import type { ServerWebSocket } from 'bun'
import type {
  ClientMessage,
  PermissionMode,
  ServerMessage,
  TokenUsage,
  UserDecisionResponseResult,
  UserDecisionSnapshot,
} from './events.js'
import {
  RUNTIME_CONFIG_APPLIED_EVENT,
  USER_DECISION_RESPONSE_PROTOCOL,
} from './events.js'
import * as os from 'node:os'
import {
  ConversationStartupError,
  conversationService,
} from '../services/conversationService.js'
import { computerUseApprovalService } from '../services/computerUseApprovalService.js'
import { ComputerUsePlanRequestQueue } from '../../utils/computerUse/planRequestQueue.js'
import { createPlanExecutionBridge, type PlanExecutionBridge } from '../../utils/computerUse/planExecutionBridge.js'
import { ApiError } from '../middleware/errorHandler.js'
import { RewindProcessGuard } from '../services/rewindProcesses.js'
import { sessionMutationCoordinator } from '../services/sessionMutationCoordinator.js'
import {
  sessionService,
} from '../services/sessionService.js'
import {
  projectUserDecisions,
  selectUserDecisionDeliveryCapability,
  type SessionUserDecisionSnapshot,
} from '../services/userDecisionReadModel.js'
import {
  UserDecisionDeliveryCoordinator,
  type UserDecisionDeliveryClaimResult,
  type UserDecisionDeliveryLease,
  type UserDecisionDeliverySnapshot,
} from '../services/userDecisionDeliveryCoordinator.js'
import type { UserDecisionResponse } from '../userDecision.js'
import { SettingsService } from '../services/settingsService.js'
import { ProviderService } from '../services/providerService.js'
import { getPresetDefaultEnv } from '../services/providerRuntimeEnv.js'
import { isOpenAIOfficialProviderId } from '../services/openaiOfficialProvider.js'
import { isGrokOfficialProviderId } from '../services/grokOfficialProvider.js'
import { getOpenAICodexModelCatalog } from '../../services/openaiAuth/modelCatalog.js'
import {
  OPENAI_DEFAULT_MAIN_MODEL,
  getOpenAIModelCatalogEntry,
  isOpenAIReasoningEffort,
} from '../../services/openaiAuth/models.js'
import { GROK_DEFAULT_MAIN_MODEL } from '../../services/grokAuth/models.js'
import { getGrokModelCatalog } from '../../services/grokAuth/modelCatalog.js'
import { hahaGrokOAuthService } from '../services/hahaGrokOAuthService.js'
import {
  DEFAULT_MODEL_REASONING_EFFORT,
  getModelReasoningCapabilityOverride,
  isModelReasoningEffort,
  normalizeModelReasoningEffort,
  pickEffectiveReasoningEffort,
  resolveModelReasoningProfile,
  type ModelReasoningEffort,
} from '../../shared/modelReasoning.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import {
  buildConversationTitleInput,
  deriveTitle,
  extractSessionTitleIntent,
  generateTitle,
  resolveTitleLanguagePreference,
  saveAiTitle,
  type TitleConversationTurn,
} from '../services/titleService.js'
import { parseSlashCommand } from '../../utils/slashCommandParsing.js'
import { normalizeModelStringForAPI } from '../../utils/model/model.js'
import { withTimeout } from '../../utils/sleep.js'
import { archiveRemoteSession } from '../../utils/teleport/api.js'
import { shouldCreateWorktreeForSessionLaunch } from '../services/repositoryLaunchService.js'
import { getDisconnectGraceMs } from './disconnectGraceConfig.js'
import {
  isPetClientMessageAllowed,
  toPetServerMessage,
} from '../petAccessPolicy.js'
import {
  activeBackgroundTaskIds,
  activeAgentTasks,
  activeSynchronousAgentCalls,
  activeNonAgentTasks,
  authoritativeStoppedTaskIds,
  agentStopRequestedSessions,
  runtimeExitStoppedSessions,
  getCliBackgroundTaskLifecycle,
  isAgentTaskType,
  untrackCliBackgroundTask,
  clearAgentRuntimeState,
  markTaskAuthoritativelyStopped,
  hasActiveBackgroundTasks,
  clearAgentStopFinalizationRetry,
  markActiveAgentsStopping,
  trackSynchronousAgentCalls,
} from './agentTaskState.js'
import type {
  ActiveAgentTaskState,
  CliBackgroundTaskLifecycle,
} from './agentTaskState.js'
import {
  ROOT_STREAM_SCOPE,
  extractAssistantStreamTextForTitle,
  extractAssistantMessageTextForTitle,
  cliParentToolUseId,
  cliStreamScope,
  scopedToolUseId,
  extractAssistantText,
  normalizeAskUserQuestionToolResult,
  classifyRuntimeErrorCode,
  toApiRetryServerMessage,
  toStreamingFallbackServerMessage,
  extractLocalCommandOutput,
  isCompactLocalCommandOutput,
  extractLocalCommand,
  extractGoalEvent,
  looksLikeGoalCommandOutput,
  getCompactBoundaryMessage,
  isCompactSummaryMessageContent,
  extractReplayUserText,
  normalizeCliTaskNotification,
} from './cliMessageParsing.js'
import {
  resetCurrentStreamAttempt,
  streamBlockKey,
  rememberActiveBlockScope,
  forgetActiveBlockScope,
  resolveActiveBlockKey,
  pendingToolBlockKey,
  rememberToolParentUseId,
  forgetToolParentUseId,
  consumeToolParentUseId,
} from './streamBlocks.js'
import type {
  SessionStreamState,
} from './streamBlocks.js'

const settingsService = new SettingsService()
const providerService = new ProviderService()
function createUserDecisionDeliveryCoordinator(): UserDecisionDeliveryCoordinator {
  return new UserDecisionDeliveryCoordinator({
    capacity: 256,
    maxAttemptsPerDecision: 8,
    maxResponseBytes: 64 * 1_024,
    maxFailureBytes: 4 * 1_024,
  })
}
let userDecisionDeliveryCoordinator = createUserDecisionDeliveryCoordinator()
const MAX_USER_DECISION_ID_BYTES = 2_048
const MAX_USER_DECISION_ATTEMPT_ID_BYTES = 128

type UserDecisionFailureNextAction =
  | 'edit_response'
  | 'resync'
  | 'blocked'
  | 'retry_new_attempt'
  | 'verify_same_attempt'

type UserDecisionClaimRejectionCode = Extract<
  UserDecisionDeliveryClaimResult,
  { status: 'rejected' }
>['code']

type UserDecisionUnavailableCode = Extract<
  ReturnType<typeof selectUserDecisionDeliveryCapability>,
  { status: 'unavailable' }
>['code']

type UserDecisionHandlerFailureCode =
  | UserDecisionClaimRejectionCode
  | UserDecisionUnavailableCode
  | 'INVALID_USER_DECISION_IDENTIFIERS'
  | 'INVALID_USER_DECISION_RESPONSE'
  | 'USER_DECISION_RESPONSE_TOO_LARGE'
  | 'DECISION_RESPONSE_MISMATCH'
  | 'USER_DECISION_DELIVERY_BUSY'
  | 'USER_DECISION_RESPONSE_FAILED'
  | 'PERMISSION_DELIVERY_INDETERMINATE'
  | 'ORPHANED_DELIVERY_INDETERMINATE'
  | 'USER_DECISION_DELIVERY_IN_PROGRESS'
  | 'RUNTIME_CALLBACK_UNAVAILABLE'
  | 'SESSION_RUNTIME_BUSY'
  | 'CLI_RECOVERY_PREPARE_FAILED'
  | 'CLI_SHUTDOWN_FAILED'
  | 'CLI_SHUTDOWN_UNCONFIRMED'
  | 'DECISION_EVIDENCE_READ_FAILED'
  | 'USER_DECISION_ROUTE_CHANGED'
  | 'CLI_RECOVERY_START_FAILED'
  | 'RECOVERY_SESSION_UNAVAILABLE'
  | 'FAILURE_DETAIL_TOO_LARGE'

const USER_DECISION_FAILURE_ACTIONS = {
  INVALID_USER_DECISION_IDENTIFIERS: 'resync',
  INVALID_USER_DECISION_RESPONSE: 'edit_response',
  USER_DECISION_RESPONSE_TOO_LARGE: 'edit_response',
  DECISION_NOT_FOUND: 'resync',
  DECISION_CONFLICTED: 'resync',
  EVIDENCE_INCOMPLETE: 'resync',
  RECOVERY_UNAVAILABLE: 'resync',
  DECISION_RESPONSE_MISMATCH: 'resync',
  USER_DECISION_DELIVERY_BUSY: 'resync',
  ATTEMPT_RESPONSE_MISMATCH: 'resync',
  RESPONSE_MISMATCH: 'resync',
  ATTEMPT_ALREADY_USED: 'retry_new_attempt',
  ATTEMPT_CAPACITY_EXHAUSTED: 'blocked',
  RESPONSE_TOO_LARGE: 'edit_response',
  // No coordinator entry or delivery side effect exists when global capacity
  // rejects a claim, so a fresh attempt is safe once capacity becomes available.
  CAPACITY_EXHAUSTED: 'retry_new_attempt',
  USER_DECISION_RESPONSE_FAILED: 'verify_same_attempt',
  PERMISSION_DELIVERY_INDETERMINATE: 'verify_same_attempt',
  ORPHANED_DELIVERY_INDETERMINATE: 'verify_same_attempt',
  USER_DECISION_DELIVERY_IN_PROGRESS: 'verify_same_attempt',
  RUNTIME_CALLBACK_UNAVAILABLE: 'retry_new_attempt',
  SESSION_RUNTIME_BUSY: 'retry_new_attempt',
  CLI_RECOVERY_PREPARE_FAILED: 'retry_new_attempt',
  CLI_SHUTDOWN_FAILED: 'retry_new_attempt',
  CLI_SHUTDOWN_UNCONFIRMED: 'retry_new_attempt',
  DECISION_EVIDENCE_READ_FAILED: 'retry_new_attempt',
  USER_DECISION_ROUTE_CHANGED: 'resync',
  CLI_RECOVERY_START_FAILED: 'retry_new_attempt',
  RECOVERY_SESSION_UNAVAILABLE: 'retry_new_attempt',
  FAILURE_DETAIL_TOO_LARGE: 'retry_new_attempt',
} as const satisfies Record<UserDecisionHandlerFailureCode, UserDecisionFailureNextAction>

function buildSdkWebSocketUrl(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
): string {
  const url = new URL(`ws://${ws.data.serverHost}:${ws.data.serverPort}/sdk/${sessionId}`)
  url.searchParams.set('token', crypto.randomUUID())
  return url.toString()
}

/**
 * Cache slash commands from CLI init messages, keyed by sessionId.
 */
export type SessionSlashCommand = {
  name: string
  description: string
  argumentHint?: string
}

const sessionSlashCommands = new Map<string, SessionSlashCommand[]>()

/**
 * Timers for delayed session cleanup after client disconnect.
 * If a client reconnects before the timer fires, the timer is cancelled.
 */
const PENDING_PERMISSION_DISCONNECT_CLEANUP_MS = 30 * 60_000
const sessionCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()
/**
 * Per-session removers for the active-work watcher (issue #764). When the last
 * client disconnects while a turn or background task is still running, we let
 * that work finish instead of killing the CLI, then start the idle grace timer.
 * The remover is also cleared on reconnect/cleanup.
 */
const sessionDisconnectWatchers = new Map<string, () => void>()

/**
 * Track sessions where user requested stop. Until a replacement turn begins
 * or the runtime is cleaned up, this keeps late foreground output from
 * reviving the renderer and suppresses the CLI_ERROR produced by the interrupt.
 */
const sessionStopRequested = new Set<string>()
// A replacement after Stop must not inherit a request that the SDK ignored the
// interrupt for. Give the old process a brief chance to exit, then force-kill
// it before a fresh runtime accepts the replacement.
const STOPPED_TURN_RESTART_SHUTDOWN_TIMEOUT_MS = 250

/**
 * Track user message count and title state per session for auto-title generation.
 */
const sessionTitleState = new Map<string, {
  userMessageCount: number
  hasCustomTitle: boolean
  hasExistingTranscript: boolean
  firstUserMessage: string
  completedTurns: TitleConversationTurn[]
  activeTurn?: TitleConversationTurn & { count: number }
  startedGenerationKeys: Set<string>
  generationSeq: number
}>()

type RuntimeOverride = {
  providerId: string | null
  modelId: string
  effort?: string
  requestId?: string
  rollback?: RuntimeOverride
  pending?: boolean
}

type ActiveUserTurnState = {
  messageSent: boolean
  sendStarted?: boolean
  interruptBoundaryPending?: boolean
  replacementAfterStop?: boolean
  expectedReplayUuid?: string
  awaitingConsumptionReplay?: boolean
  expectedLocalCommand?: NonNullable<ReturnType<typeof parseSlashCommand>>
  cancelled?: boolean
}




const runtimeOverrides = new Map<string, RuntimeOverride>()
const activeUserTurns = new Map<string, ActiveUserTurnState>()
const computerUsePlanQueue = new ComputerUsePlanRequestQueue()
const planExecutionBridges = new Map<string, { bridge: PlanExecutionBridge; turnNonce: string }>()
const planExecutionProcessedMessages = new WeakSet<object>()
const activeCliRuns = new Set<string>()
const pendingInterruptedTurnResults = new Map<string, number>()
const interruptedTurnResultMessages = new WeakMap<object, string>()
const sessionClearInProgress = new Set<string>()
const deferredRuntimeRestarts = new Map<string, RuntimeOverride>()
const deferredPermissionModes = new Map<string, PermissionMode>()

export type SessionChatActivityState =
  | 'waiting'
  | 'failed'
  | 'review'
  | 'running'
  | 'idle'

/**
 * Pet/activity status deliberately reuses the authoritative WebSocket turn and
 * permission state above. Only failures and the legacy REST queue fallback
 * need their own memory; successful completion returns directly to idle.
 */
const terminalSessionChatStates = new Map<string, 'failed'>()
const legacyQueuedSessionChats = new Set<string>()
const interruptedSessionChats = new Set<string>()

function beginSessionChatActivity(sessionId: string): void {
  terminalSessionChatStates.delete(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
}

function failSessionChatActivity(sessionId: string): void {
  legacyQueuedSessionChats.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
  terminalSessionChatStates.set(sessionId, 'failed')
}

function settleSessionChatActivity(sessionId: string, cliMsg: any): void {
  if (cliMsg?.type !== 'result') return

  legacyQueuedSessionChats.delete(sessionId)
  if (interruptedSessionChats.has(sessionId)) {
    terminalSessionChatStates.delete(sessionId)
    return
  }
  if (cliMsg.is_error) {
    terminalSessionChatStates.set(sessionId, 'failed')
    return
  }

  // A successful result is complete. Keeping the tab open does not imply that
  // the user has an outstanding review action.
  terminalSessionChatStates.delete(sessionId)
}







function trackCliBackgroundTaskLifecycle(
  sessionId: string,
  cliMsg: any,
): CliBackgroundTaskLifecycle | null {
  const rawTaskId = cliMsg?.type === 'system' && typeof cliMsg.task_id === 'string'
    ? cliMsg.task_id.trim()
    : ''
  if (rawTaskId && authoritativeStoppedTaskIds.get(sessionId)?.has(rawTaskId)) {
    // The lifecycle parser intentionally ignores progress and tool-activity
    // messages. Check the raw task id first so no late task-scoped event can
    // revive an Agent after its durable stopped bookend has been published.
    return {
      taskId: rawTaskId,
      running: false,
      status: 'stopped',
      suppressForward: true,
    }
  }

  const lifecycle = getCliBackgroundTaskLifecycle(cliMsg)
  if (!lifecycle) return null

  const existingAgentTask = activeAgentTasks.get(sessionId)?.get(lifecycle.taskId)
  if (
    lifecycle.running &&
    existingAgentTask?.stopIntent &&
    existingAgentTask.localStopConfirmed
  ) {
    // Once the local task has acknowledged Stop, any queued start/progress
    // event is stale. Do not let it revive Activity or cancel idle cleanup
    // while strict archive/bookend finalization is being retried.
    return {
      ...lifecycle,
      running: false,
      status: 'stopped',
      suppressForward: true,
    }
  }

  if (lifecycle.running) {
    let taskIds = activeBackgroundTaskIds.get(sessionId)
    if (!taskIds) {
      taskIds = new Set()
      activeBackgroundTaskIds.set(sessionId, taskIds)
    }
    taskIds.add(lifecycle.taskId)
    if (isAgentTaskType(lifecycle.taskType)) {
      let sessionAgentTasks = activeAgentTasks.get(sessionId)
      if (!sessionAgentTasks) {
        sessionAgentTasks = new Map()
        activeAgentTasks.set(sessionId, sessionAgentTasks)
      }
      const existing = sessionAgentTasks.get(lifecycle.taskId)
      if (existing) {
        existing.toolUseId = lifecycle.toolUseId ?? existing.toolUseId
        if (lifecycle.remoteSessionId) existing.remoteSessionId = lifecycle.remoteSessionId
        if (lifecycle.description) existing.description = lifecycle.description
      } else {
        sessionAgentTasks.set(lifecycle.taskId, {
          taskId: lifecycle.taskId,
          taskType: lifecycle.taskType,
          toolUseId: lifecycle.toolUseId ?? lifecycle.taskId,
          ...(lifecycle.remoteSessionId
            ? { remoteSessionId: lifecycle.remoteSessionId }
            : {}),
          ...(lifecycle.description ? { description: lifecycle.description } : {}),
          stopIntent: false,
          stopRequested: false,
          localStopConfirmed: false,
          bookendPending: false,
          finalizationRetryCount: 0,
        })
      }
    } else {
      let sessionNonAgentTasks = activeNonAgentTasks.get(sessionId)
      if (!sessionNonAgentTasks) {
        sessionNonAgentTasks = new Map()
        activeNonAgentTasks.set(sessionId, sessionNonAgentTasks)
      }
      sessionNonAgentTasks.set(lifecycle.taskId, {
        taskId: lifecycle.taskId,
        ...(lifecycle.taskType ? { taskType: lifecycle.taskType } : {}),
        toolUseId: lifecycle.toolUseId ?? lifecycle.taskId,
        ...(lifecycle.description ? { description: lifecycle.description } : {}),
      })
    }
    return lifecycle
  }

  const sessionAgentTasks = activeAgentTasks.get(sessionId)
  const agentTask = sessionAgentTasks?.get(lifecycle.taskId)
  if (agentTask?.stopIntent) {
    // A terminal event proves the local Agent process/poller has stopped. Turn
    // it into the same durable synthetic bookend used by the control response
    // so a renderer that disconnected during Stop can reconcile from history.
    // Remote Agents additionally remain gated on strict archive confirmation.
    agentTask.localStopConfirmed = true
    void emitAuthoritativeAgentStopped(sessionId, agentTask)
    return { ...lifecycle, suppressForward: true }
  }

  untrackCliBackgroundTask(sessionId, lifecycle.taskId)
  return lifecycle
}


function trackCliRunState(sessionId: string, cliMsg: any): 'running' | 'idle' | null {
  trackSynchronousAgentCalls(sessionId, cliMsg)
  if (
    cliMsg?.type === 'result' &&
    cliMsg.is_error === true &&
    !conversationService.hasSession(sessionId)
  ) {
    // ConversationService removes a crashed subprocess before publishing its
    // synthetic terminal result. No CLI idle event can follow that exit.
    activeCliRuns.delete(sessionId)
    return 'idle'
  }
  if (cliMsg?.type !== 'system' || cliMsg.subtype !== 'session_state_changed') {
    return null
  }
  if (cliMsg.state === 'running') {
    activeCliRuns.add(sessionId)
    return 'running'
  }
  if (cliMsg.state === 'idle') {
    activeCliRuns.delete(sessionId)
    return 'idle'
  }
  return null
}

function hasActiveCliRun(sessionId: string): boolean {
  return activeCliRuns.has(sessionId)
}

function hasActiveSessionWork(sessionId: string): boolean {
  return hasPendingOrActiveUserTurn(sessionId) ||
    hasActiveCliRun(sessionId) ||
    hasActiveBackgroundTasks(sessionId)
}

export function getSessionChatActivityState(sessionId: string): SessionChatActivityState {
  // An explicit stop wins over permission queues that the CLI has not emitted
  // cancellation events for yet. Otherwise the stopped pet would remain stuck
  // in waiting until that asynchronous cleanup arrived.
  if (interruptedSessionChats.has(sessionId)) return 'idle'
  if (
    conversationService.getPendingPermissionRequests(sessionId).length > 0 ||
    computerUseApprovalService.getPendingRequests(sessionId).length > 0
  ) {
    return 'waiting'
  }
  if (
    activeUserTurns.has(sessionId) ||
    hasActiveCliRun(sessionId) ||
    hasActiveBackgroundTasks(sessionId)
  ) return 'running'
  return terminalSessionChatStates.get(sessionId)
    ?? (legacyQueuedSessionChats.has(sessionId) ? 'running' : 'idle')
}

/** Compatibility fallback for the legacy REST enqueue endpoint. */
export function markSessionChatQueued(sessionId: string): void {
  beginSessionChatActivity(sessionId)
  legacyQueuedSessionChats.add(sessionId)
}

/** Compatibility reset for the legacy REST stop endpoint. */
export function clearLegacySessionChatState(sessionId: string): void {
  legacyQueuedSessionChats.delete(sessionId)
  terminalSessionChatStates.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
}
const validPermissionModes = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
])

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && validPermissionModes.has(value as PermissionMode)
}

const sessionStartupPromises = new Map<string, Promise<void>>()
const lastResolvedStartupWorkDirs = new Map<string, string>()
const prewarmPendingSessions = new Set<string>()
const prewarmedSessions = new Set<string>()
const prewarmIdleTimers = new Map<string, ReturnType<typeof setTimeout>>()
const DEFAULT_PREWARM_IDLE_TIMEOUT_MS = 5 * 60_000
const VALID_CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

async function sendRepositoryStartupStatus(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  reason: 'user_message' | 'prewarm_session',
): Promise<void> {
  if (reason !== 'user_message') return

  const launchInfo = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)
  const repository = launchInfo?.repository
  if (!repository) return

  if (shouldCreateWorktreeForSessionLaunch(launchInfo)) {
    sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Creating worktree' })
  }
}

export function getSlashCommands(sessionId: string): SessionSlashCommand[] {
  return sessionSlashCommands.get(sessionId) || []
}

function usageNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function translateCliUsage(usage: unknown): TokenUsage {
  const record = usage && typeof usage === 'object'
    ? usage as Record<string, unknown>
    : {}
  const cacheReadTokens = usageNumber(record.cache_read_input_tokens ?? record.cache_read_tokens)
  const cacheCreationTokens = usageNumber(record.cache_creation_input_tokens ?? record.cache_creation_tokens)

  return {
    input_tokens: usageNumber(record.input_tokens),
    output_tokens: usageNumber(record.output_tokens),
    ...(cacheReadTokens > 0 ? { cache_read_tokens: cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cache_creation_tokens: cacheCreationTokens } : {}),
  }
}

export type WebSocketData = {
  sessionId: string
  connectedAt: number
  channel: 'client' | 'sdk'
  clientKind?: 'full' | 'pet'
  sdkToken: string | null
  serverPort: number
  serverHost: string
}

// Active WebSocket clients, grouped by session. Desktop, H5, and IM adapters can
// legitimately watch the same running session at the same time.
const activeSessions = new Map<string, Set<ServerWebSocket<WebSocketData>>>()
let activePetClient: ServerWebSocket<WebSocketData> | null = null

const USER_DECISION_SNAPSHOT_TIMEOUT_MS = 1_500
const MAX_CONNECTION_SNAPSHOT_QUEUED_MESSAGES = 256
type ConnectionSnapshotBarrier = {
  token: symbol
  queuedMessages: ServerMessage[]
}
const connectionSnapshotBarriers = new WeakMap<
  ServerWebSocket<WebSocketData>,
  ConnectionSnapshotBarrier
>()

const clientOutputCallbacks = new Map<
  ServerWebSocket<WebSocketData>,
  {
    sessionId: string
    callback: (cliMsg: any) => void
  }
>()
const taskNotificationPersistence = new Map<string, Map<string, Promise<void>>>()
const sessionTranscriptEpochs = new Map<string, number>()

export const handleWebSocket = {
  open(ws: ServerWebSocket<WebSocketData>) {
    const { sessionId, channel, sdkToken } = ws.data

    if (channel === 'sdk') {
      if (!conversationService.authorizeSdkConnection(sessionId, sdkToken)) {
        console.warn(`[WS] Rejected SDK connection for session: ${sessionId}`)
        ws.close(1008, 'Invalid SDK token')
        return
      }

      conversationService.attachSdkConnection(sessionId, ws)
      console.log(`[WS] SDK connected for session: ${sessionId}`)
      return
    }

    if (ws.data.clientKind === 'pet') {
      const previousPetClient = activePetClient
      activePetClient = ws
      if (previousPetClient && previousPetClient !== ws) {
        previousPetClient.close(1000, 'Pet session switched')
      }
    }

    console.log(`[WS] Client connected for session: ${sessionId}`)

    const usesConnectionSnapshotBarrier = ws.data.clientKind !== 'pet'
    if (usesConnectionSnapshotBarrier) installConnectionSnapshotBarrier(ws)

    // Cancel pending cleanup timer if client reconnects
    const pendingTimer = sessionCleanupTimers.get(sessionId)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      sessionCleanupTimers.delete(sessionId)
    }
    // Cancel any "let the running turn finish, then clean up" watcher too —
    // the session is observed again (issue #764).
    cancelSessionDisconnectWatcher(sessionId)

    addActiveClient(sessionId, ws)
    if (prewarmPendingSessions.has(sessionId) || prewarmedSessions.has(sessionId)) {
      bindPrewarmMetadataCapture(sessionId)
    } else {
      bindClientSessionOutput(sessionId, ws)
    }

    const msg: ServerMessage = { type: 'connected', sessionId }
    sendMessageImmediately(ws, msg)
    if (usesConnectionSnapshotBarrier) {
      void hydrateConnectionSnapshot(ws, sessionId)
    } else {
      const pendingRequests = conversationService.getPendingPermissionRequests(sessionId)
      const computerUseRequests = computerUseApprovalService.getPendingRequests(sessionId)
      replayPendingPermissionRequests(ws, pendingRequests, true)
      replayPendingComputerUsePermissionRequests(ws, computerUseRequests, true)
      sendMessageImmediately(ws, {
        type: 'permission_requests_snapshot',
        toolRequestIds: pendingRequests.map(request => request.requestId),
        computerUseRequestIds: computerUseRequests.map(request => request.requestId),
        turnActive: hasLiveUserTurnForClient(sessionId),
      })
      replayAgentStopFailures(ws, sessionId)
    }
  },

  message(ws: ServerWebSocket<WebSocketData>, rawMessage: string | Buffer) {
    if (ws.data.channel === 'sdk') {
      const { sessionId, sdkToken } = ws.data
      if (!conversationService.authorizeSdkConnection(sessionId, sdkToken)) {
        console.warn(`[WS] Rejected stale SDK message for session: ${sessionId}`)
        ws.close(1008, 'Stale SDK token')
        return
      }
      const payload = typeof rawMessage === 'string' ? rawMessage : rawMessage.toString()
      conversationService.handleSdkPayload(sessionId, payload, {
        canAcceptPermissionRequest: (message) =>
          canAcceptPermissionRequestDuringStop(sessionId, message),
      })
      return
    }

    try {
      const message = JSON.parse(
        typeof rawMessage === 'string' ? rawMessage : rawMessage.toString()
      ) as ClientMessage

      if (ws.data.clientKind === 'pet' && !isPetClientMessageAllowed(message)) {
        sendError(
          ws,
          `Message type ${(message as { type?: unknown }).type ?? 'unknown'} is not available to the pet window`,
          'PET_CAPABILITY_DENIED',
        )
        return
      }

      switch (message.type) {
        case 'computer_use_plan_request': {
          void handleComputerUsePlanRequest(ws, message)
          break
        }

        case 'computer_use_plan_cancel': {
          handleComputerUsePlanCancel(ws, message)
          break
        }

        case 'user_message': {
          const activeTurn: ActiveUserTurnState = { messageSent: false }
          handleUserMessage(ws, message, activeTurn).catch((err) => {
            const sessionId = ws.data.sessionId
            void diagnosticsService.recordEvent({
              type: 'ws_user_message_failed',
              severity: 'error',
              sessionId,
              summary: err instanceof Error ? err.message : String(err),
              details: err,
            })
            console.error(`[WS] Unhandled error in handleUserMessage:`, err)
            // A queued/newer turn may have replaced this handler while an
            // earlier await was pending. Only the handler that still owns the
            // active-turn token may terminate the desktop state.
            if (
              activeUserTurns.get(sessionId) === activeTurn &&
              !activeTurn.cancelled
            ) {
              failSessionChatActivity(sessionId)
              clearActiveUserTurn(sessionId, activeTurn)
              const titleState = sessionTitleState.get(sessionId)
              if (titleState) titleState.activeTurn = undefined
              sendMessage(ws, {
                type: 'error',
                message: 'The request could not be started. Please retry.',
                code: 'USER_TURN_FAILED',
                retryable: true,
              })
              sendMessage(ws, { type: 'status', state: 'idle' })
            }
          })
          break
        }

        case 'permission_response':
          handlePermissionResponse(ws, message)
          break

        case 'user_decision_response':
          void handleUserDecisionResponse(ws, message).catch((error) => {
            console.error('[WS] User decision response failed:', error)
            sendUserDecisionFailureResult(ws, {
              decisionId: typeof message.decisionId === 'string' ? message.decisionId : '',
              attemptId: typeof message.attemptId === 'string' ? message.attemptId : '',
            }, 'USER_DECISION_RESPONSE_FAILED',
            'User decision response could not be processed.')
          })
          break

        case 'computer_use_permission_response':
          handleComputerUsePermissionResponse(ws, message)
          break

        case 'set_permission_mode':
          void handleSetPermissionMode(ws, message)
          break

        case 'set_runtime_config':
          void handleSetRuntimeConfig(ws, message)
          break

        case 'prewarm_session':
          void handlePrewarmSession(ws)
          break

        case 'sync_state':
          sendMessage(ws, {
            type: 'session_state',
            turnState: hasLiveUserTurnForClient(ws.data.sessionId)
              ? 'running'
              : 'idle',
          })
          break

        case 'stop_generation':
          handleStopGeneration(ws)
          break

        case 'stop_background_task':
          void handleStopBackgroundTask(ws, message)
          break

        case 'ping':
          sendMessage(ws, { type: 'pong' })
          break

        default:
          sendError(ws, `Unknown message type: ${(message as any).type}`, 'UNKNOWN_TYPE')
      }
    } catch (error) {
      sendError(ws, `Invalid message format: ${error}`, 'PARSE_ERROR')
    }
  },

  close(ws: ServerWebSocket<WebSocketData>, code: number, reason: string) {
    const { sessionId, channel } = ws.data

    if (channel === 'sdk') {
      console.log(`[WS] SDK disconnected from session: ${sessionId} (${code}: ${reason})`)
      conversationService.detachSdkConnection(sessionId, ws)
      return
    }

    if (activePetClient === ws) activePetClient = null
    connectionSnapshotBarriers.delete(ws)

    console.log(`[WS] Client disconnected from session: ${sessionId} (${code}: ${reason})`)
    if (!removeActiveClient(sessionId, ws)) {
      console.log(`[WS] Ignoring stale client disconnect for session: ${sessionId}`)
      return
    }
    removeClientOutputCallback(ws)

    if (hasActiveClients(sessionId)) {
      return
    }

    cancelPendingComputerUsePlan(sessionId, 'cancelled')

    // No clients left. A foreground turn or background task that is still
    // running must finish (issue #764) — never kill it just because a renderer
    // closed. Defer cleanup until all active work completes, then apply the
    // idle grace period. Sessions that are already idle go straight to the timer.
    if (hasActiveSessionWork(sessionId)) {
      // A turn blocked on permission cannot finish without user input. Keep the
      // completion watcher for early cleanup, but also enforce the existing
      // pending-permission maximum so an abandoned prompt cannot pin the CLI.
      if (conversationService.getPendingPermissionRequests(sessionId).length > 0) {
        scheduleDisconnectCleanup(sessionId)
      }
      console.log(`[WS] Session ${sessionId} still running after disconnect; keeping CLI alive until active work finishes`)
      watchTurnCompletionForCleanup(sessionId)
      return
    }

    scheduleDisconnectCleanup(sessionId)
    watchTurnCompletionForCleanup(sessionId)
  },

  drain(ws: ServerWebSocket<WebSocketData>) {
    // Backpressure handling - called when the socket is ready to receive more data
  },
}

// ============================================================================
// Message handlers
// ============================================================================

async function handleComputerUsePlanRequest(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'computer_use_plan_request' }>,
): Promise<void> {
  const sessionId = ws.data.sessionId
  if (activeUserTurns.has(sessionId)) {
    sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'terminal', reason: 'user_took_over' })
    return
  }
  if (!conversationService.hasSession(sessionId)) {
    sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'terminal', reason: 'session_not_running' })
    return
  }
  const { type: _type, ...request } = message
  const queued = computerUsePlanQueue.enqueue(request, sessionId)
  if (!queued.ok) {
    sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'terminal', reason: queued.reason })
    return
  }
  sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'queued' })
  const safe = computerUsePlanQueue.getEnvelope(sessionId, message.requestId)
  if (!safe) {
    computerUsePlanQueue.finish(sessionId, message.requestId, 'not_sent')
    sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'terminal', reason: 'not_sent' })
    return
  }
  const envelope = { schema_version: 'computer-use-plan/v1', ...safe }
  const turnNonce = crypto.randomUUID()
  try {
    const sent = await conversationService.sendComputerUsePlanMessage(sessionId, envelope, {
      messageUuid: turnNonce,
      canSend: () => conversationService.hasSession(sessionId) && !activeUserTurns.has(sessionId) && computerUsePlanQueue.get(sessionId, message.requestId) !== undefined,
      onCommitted: () => {
        const delivered = computerUsePlanQueue.deliver(sessionId, message.requestId)
        if (!delivered.ok) return
        const key = `${sessionId}\0${message.requestId}`
        const bridge = createPlanExecutionBridge({ sessionId, turnNonce })
        planExecutionBridges.set(key, { bridge, turnNonce })
        bridge.registerDelivered({ requestId: message.requestId, sessionId, turnNonce, recipe: safe.recipe, inputs: safe.inputs, allowedTargets: safe.allowed_targets }, notice => handlePlanExecutionNotice(sessionId, message.requestId, notice))
        sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'delivered' })
      },
    })
    if (!sent) {
      const finished = computerUsePlanQueue.finish(sessionId, message.requestId, 'not_sent')
      if (finished.ok) sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'terminal', reason: 'not_sent' })
    }
  } catch (error) {
    const finished = computerUsePlanQueue.finish(sessionId, message.requestId, 'unknown')
    if (finished.ok) sendMessage(ws, { type: 'computer_use_plan_status', requestId: message.requestId, state: 'terminal', reason: 'unknown' })
    console.warn(`[WS] Computer Use plan delivery failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function cancelPendingComputerUsePlan(
  sessionId: string,
  reason: 'cancelled' | 'user_took_over' = 'cancelled',
): void {
  const active = [...planExecutionBridges.entries()].find(([key]) => key.startsWith(`${sessionId}\0`))
  if (active) {
    active[1].bridge.cancel(sessionId, active[0].slice(sessionId.length + 1))
    planExecutionBridges.delete(active[0])
    return
  }
  const result = computerUsePlanQueue.cancelSession(sessionId, reason)
  if (result?.ok) {
    sendToSession(sessionId, { type: 'computer_use_plan_status', requestId: result.requestId, state: 'terminal', reason })
  }
}

function handlePlanExecutionNotice(sessionId: string, requestId: string, notice: { status: string; reason: string }): void {
  if (notice.status === 'delivered') return
  const key = `${sessionId}\0${requestId}`
  const result = notice.status === 'executing'
    ? computerUsePlanQueue.begin(sessionId, requestId)
    : notice.status === 'verified'
      ? computerUsePlanQueue.finish(sessionId, requestId, 'verified')
      : notice.status === 'cancelled'
        ? computerUsePlanQueue.cancel(sessionId, requestId, 'cancelled')
        : computerUsePlanQueue.finish(sessionId, requestId, 'unknown')
  if (result.ok) {
    sendToSession(sessionId, { type: 'computer_use_plan_status', requestId, state: notice.status === 'executing' ? 'executing' : 'terminal', reason: notice.reason })
  }
  if (notice.status === 'verified' || notice.status === 'unknown' || notice.status === 'cancelled') planExecutionBridges.delete(key)
}

function ingestPlanExecutionCliMessage(sessionId: string, cliMsg: any): void {
  if (!cliMsg || typeof cliMsg !== 'object' || planExecutionProcessedMessages.has(cliMsg)) return
  planExecutionProcessedMessages.add(cliMsg)
  const active = [...planExecutionBridges.entries()].find(([key]) => key.startsWith(`${sessionId}\0`))
  if (!active) return
  const [key, entry] = active
  if (cliMsg.type === 'user' && cliMsg.uuid === entry.turnNonce) entry.bridge.activate()
  if (cliMsg.type === 'result' && entry.bridge.isActive()) entry.bridge.timeout(sessionId, key.slice(sessionId.length + 1))
  if (entry.bridge.isActive()) entry.bridge.ingest(cliMsg, cliParentToolUseId(cliMsg))
}

function handleComputerUsePlanCancel(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'computer_use_plan_cancel' }>,
): void {
  const result = computerUsePlanQueue.cancelWithToken(
    ws.data.sessionId,
    message.requestId,
    message.cancelId,
  )
  sendMessage(ws, {
    type: 'computer_use_plan_status',
    requestId: message.requestId,
    state: 'terminal',
    reason: result.ok ? 'cancelled' : result.reason,
  })
}
async function handleUserMessage(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'user_message' }>,
  activeTurn: ActiveUserTurnState,
) {
  const { sessionId } = ws.data
  cancelPendingComputerUsePlan(sessionId, 'user_took_over')

  const desktopSlashCommand = getDesktopSlashCommand(message.content)
  if (desktopSlashCommand?.commandName === 'clear' && desktopSlashCommand.args.trim()) {
    sendMessage(ws, {
      type: 'error',
      message: 'The /clear command does not accept arguments.',
      code: 'INVALID_SLASH_COMMAND_ARGS',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    return
  }

  if (desktopSlashCommand?.commandName === 'clear') {
    await handleDesktopClearCommand(ws)
    return
  }

  // Keep a stopped-turn fence until the replacement replay proves that later
  // output belongs to this turn, while allowing validated input to start its
  // own activity lifecycle.
  beginSessionChatActivity(sessionId)
  clearPrewarmState(sessionId)

  // Send thinking status
  sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Thinking' })

  activeTurn.expectedReplayUuid =
    typeof message.messageUuid === 'string' && message.messageUuid.trim()
      ? message.messageUuid
      : crypto.randomUUID()
  activeTurn.expectedLocalCommand = desktopSlashCommand ?? undefined
  activeTurn.replacementAfterStop =
    sessionStopRequested.has(sessionId) || agentStopRequestedSessions.has(sessionId)
  const precedingTurn = activeUserTurns.get(sessionId)
  // A socket write can queue input behind the current CLI query. Its result
  // cannot complete this follow-up until the SDK acknowledges consumption.
  activeTurn.awaitingConsumptionReplay = precedingTurn?.messageSent === true && !precedingTurn.cancelled
  activeUserTurns.set(sessionId, activeTurn)

  // The renderer intentionally becomes editable as soon as Stop is clicked.
  // If the SDK does not honour its interrupt control message, sending that
  // replacement to the same process merely queues it behind the stuck upstream
  // request. Start the replacement on a clean runtime instead, so retry is
  // bounded by a short process restart rather than the upstream timeout.
  if (activeTurn.replacementAfterStop && conversationService.hasSession(sessionId)) {
    await enqueueRuntimeTransition(sessionId, async () => {
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
      if (!conversationService.hasSession(sessionId)) return
      console.log(`[WS] Restarting stopped CLI runtime before replacement turn: ${sessionId}`)
      pendingInterruptedTurnResults.delete(sessionId)
      runtimeExitStoppedSessions.add(sessionId)
      await conversationService.stopSessionAndWait(
        sessionId,
        STOPPED_TURN_RESTART_SHUTDOWN_TIMEOUT_MS,
      )
    })
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
  }

  const initialRuntimeTransition = await waitForRuntimeTransitionBeforeUserTurn(ws, sessionId)
  if (
    !initialRuntimeTransition.ok ||
    activeUserTurns.get(sessionId) !== activeTurn ||
    activeTurn.cancelled
  ) {
    clearActiveUserTurn(sessionId, activeTurn)
    return
  }
  if (initialRuntimeTransition.waited) {
    sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Thinking' })
  }

  // Track and emit the first placeholder title before CLI startup/streaming.
  let titleState = sessionTitleState.get(sessionId)
  if (!titleState) {
    const hasCustomTitle = !!(await sessionService.getCustomTitle(sessionId))
    const launchInfo = hasCustomTitle
      ? null
      : await sessionService.getSessionLaunchInfo(sessionId)
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
    titleState = {
      userMessageCount: 0,
      hasCustomTitle,
      hasExistingTranscript: (launchInfo?.transcriptMessageCount ?? 0) > 0,
      firstUserMessage: '',
      completedTurns: [],
      startedGenerationKeys: new Set<string>(),
      generationSeq: 0,
    }
    sessionTitleState.set(sessionId, titleState)
  }
  const rawTitleInput = getTitleInputForUserMessage(message.content, desktopSlashCommand)
  const titleInput = rawTitleInput
    ? extractSessionTitleIntent(rawTitleInput)
    : ''
  let titleTurnNumber: number | null = null
  if (titleInput) {
    titleState.userMessageCount++
    titleTurnNumber = titleState.userMessageCount
    titleState.activeTurn = {
      count: titleTurnNumber,
      userText: titleInput,
      assistantText: '',
    }
    if (titleState.userMessageCount === 1) {
      titleState.firstUserMessage = titleInput
    }
    triggerTitleGeneration(ws, sessionId, 'user-message')
  }

  // 启动 CLI 子进程（如果还没有）
  try {
    await ensureCliSessionStarted(ws, sessionId, 'user_message')
  } catch (err) {
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
    const errMsg = err instanceof Error ? err.message : String(err)
    const code =
      err instanceof ConversationStartupError ? err.code : 'CLI_START_FAILED'
    console.error(`[WS] CLI start failed for ${sessionId}: ${errMsg}`)
    const diagnosticMessage = await buildSessionStartupDiagnosticMessage(sessionId, errMsg)
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
    sendMessage(ws, {
      type: 'error',
      message: diagnosticMessage,
      code,
      retryable:
        err instanceof ConversationStartupError ? err.retryable : false,
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    failSessionChatActivity(sessionId)
    clearActiveUserTurn(sessionId, activeTurn)
    return
  }

  if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) {
    stopRuntimeStartedByCancelledAdmission(sessionId, activeTurn)
    return
  }

  const startupRuntimeTransition = await waitForRuntimeTransitionBeforeUserTurn(ws, sessionId)
  if (
    startupRuntimeTransition.ok &&
    activeUserTurns.get(sessionId) === activeTurn &&
    !activeTurn.cancelled
  ) {
    if (startupRuntimeTransition.waited) {
      sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Thinking' })
    }
  } else {
    clearActiveUserTurn(sessionId, activeTurn)
    return
  }

  // Register the callback before sending the turn so startup errors are not lost.
  // Keep output muted until the current user turn is enqueued to avoid forwarding
  // any pre-turn SDK chatter as fresh chat history.
  let userMessageSent = false
  const shouldForwardCurrentTurnLocalCommand =
    createCurrentTurnLocalCommandForwarder(desktopSlashCommand)
  let removeTitleOutputCallback: (() => void) | null = null
  let removeActiveTurnOutputCallback = () => {}
  const sent = await enqueueRuntimeTransition(sessionId, async () => {
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return false

    try {
      removeTitleOutputCallback = titleTurnNumber === null
        ? null
        : bindTitleSessionOutput(ws, sessionId, activeTurn, () => userMessageSent)

      bindAllClientSessionOutputs(sessionId, {
        shouldForward: (cliMsg) => {
          if (userMessageSent || (cliMsg.type === 'result' && cliMsg.is_error)) {
            return true
          }
          return shouldForwardCurrentTurnLocalCommand(cliMsg)
        },
      })
      removeActiveTurnOutputCallback = bindActiveUserTurnCompletion(ws, sessionId, activeTurn)

      // The renderer may have left while the CLI was still starting, before this
      // turn could flip messageSent=true. The disconnect handler cannot attach an
      // effective output watcher until the ConversationService session exists, so
      // refresh it here, immediately before sending the turn, to observe a
      // permission request that arrives after the disconnect.
      refreshDisconnectedTurnCleanupWatcher(sessionId)

      activeTurn.sendStarted = true
      return await conversationService.sendMessage(
        sessionId,
        message.content,
        message.attachments,
        {
          canSend: () =>
            activeUserTurns.get(sessionId) === activeTurn && !activeTurn.cancelled,
          messageUuid: activeTurn.expectedReplayUuid,
          onCommitted: () => {
            activeTurn.messageSent = true
          },
        },
      )
    } catch (error) {
      removeActiveTurnOutputCallback()
      removeTitleOutputCallback?.()
      discardActiveTitleTurn(sessionId, titleTurnNumber)
      throw error
    }
  })
  if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) {
    // Once onCommitted has run the SDK owns this turn and will still emit its
    // terminal result. Keep the completion callback long enough to consume
    // that boundary; only an admission revoked before the socket write is safe
    // to detach immediately.
    if (!activeTurn.messageSent) removeActiveTurnOutputCallback()
    removeTitleOutputCallback?.()
    discardActiveTitleTurn(sessionId, titleTurnNumber)
    if (!activeTurn.messageSent) {
      stopRuntimeStartedByCancelledAdmission(sessionId, activeTurn)
    }
    return
  }
  if (!sent) {
    removeActiveTurnOutputCallback()
    clearActiveUserTurn(sessionId, activeTurn)
    removeTitleOutputCallback?.()
    discardActiveTitleTurn(sessionId, titleTurnNumber)
    sendMessage(ws, {
      type: 'error',
      message: 'CLI process is not running. The session may have ended or the process crashed.',
      code: 'CLI_NOT_RUNNING',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    failSessionChatActivity(sessionId)
    return
  }

  userMessageSent = true
  activeTurn.messageSent = true
}

function clearActiveUserTurn(sessionId: string, activeTurn: ActiveUserTurnState): void {
  if (activeUserTurns.get(sessionId) === activeTurn) {
    activeUserTurns.delete(sessionId)
  }
}

function matchesActiveTurnReplay(activeTurn: ActiveUserTurnState, cliMsg: any): boolean {
  return cliMsg?.type === 'user' &&
    cliMsg.isReplay === true &&
    typeof cliMsg.uuid === 'string' &&
    cliMsg.uuid === activeTurn.expectedReplayUuid
}

function matchesActiveTurnLocalCommand(
  activeTurn: ActiveUserTurnState,
  cliMsg: any,
): boolean {
  return Boolean(
    activeTurn.expectedLocalCommand &&
    isMatchingCurrentTurnLocalCommand(cliMsg, activeTurn.expectedLocalCommand),
  )
}

function addPendingInterruptedTurnResult(sessionId: string): void {
  pendingInterruptedTurnResults.set(
    sessionId,
    (pendingInterruptedTurnResults.get(sessionId) ?? 0) + 1,
  )
}

function removePendingInterruptedTurnResult(sessionId: string): void {
  const count = pendingInterruptedTurnResults.get(sessionId) ?? 0
  if (count <= 1) {
    pendingInterruptedTurnResults.delete(sessionId)
    return
  }
  pendingInterruptedTurnResults.set(sessionId, count - 1)
}

function forceStopSharedRuntimeForAgentCancellation(
  sessionId: string,
  ws?: ServerWebSocket<WebSocketData>,
): void {
  // A killed runtime cannot emit the foreground turn's interrupted result.
  // Remove that boundary before admitting a replacement (including a local
  // slash command), otherwise its result can be consumed as the dead turn's.
  pendingInterruptedTurnResults.delete(sessionId)
  runtimeExitStoppedSessions.add(sessionId)
  conversationService.stopSession(sessionId)
  const stoppedTurn = activeUserTurns.get(sessionId)
  if (
    stoppedTurn?.cancelled &&
    stoppedTurn.replacementAfterStop !== true
  ) {
    clearActiveUserTurn(sessionId, stoppedTurn)
    const client = ws ?? activeSessions.get(sessionId)?.values().next().value
    if (client) applyDeferredRuntimeRestartAfterActiveTurn(client, sessionId)
  }
  void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
}

function consumeInterruptedTurnResult(sessionId: string, cliMsg: any): boolean {
  if (!cliMsg || typeof cliMsg !== 'object' || cliMsg.type !== 'result') return false
  if (interruptedTurnResultMessages.get(cliMsg) === sessionId) return true
  if (!pendingInterruptedTurnResults.has(sessionId)) return false
  removePendingInterruptedTurnResult(sessionId)
  interruptedTurnResultMessages.set(cliMsg, sessionId)
  return true
}

function acknowledgeActiveTurnReplay(sessionId: string, cliMsg: any): boolean {
  const activeTurn = activeUserTurns.get(sessionId)
  const replayMatches = activeTurn
    ? matchesActiveTurnReplay(activeTurn, cliMsg)
    : false
  const localCommandMatches = activeTurn && !pendingInterruptedTurnResults.has(sessionId)
    ? matchesActiveTurnLocalCommand(activeTurn, cliMsg)
    : false
  if (
    !activeTurn ||
    activeTurn.cancelled ||
    activeTurn.replacementAfterStop !== true ||
    activeTurn.sendStarted !== true ||
    (!replayMatches && !localCommandMatches)
  ) {
    return false
  }

  // The SDK preserves the outbound user-message UUID on normal replays. Pure
  // local slash commands instead expose their parsed command marker after the
  // interrupted result boundary. Either signal proves output now belongs to
  // this replacement turn.
  activeTurn.replacementAfterStop = false
  activeTurn.messageSent = true
  pendingInterruptedTurnResults.delete(sessionId)
  sessionStopRequested.delete(sessionId)
  agentStopRequestedSessions.delete(sessionId)
  runtimeExitStoppedSessions.delete(sessionId)
  return true
}

function stopRuntimeStartedByCancelledAdmission(
  sessionId: string,
  activeTurn: ActiveUserTurnState,
): void {
  if (
    activeTurn.cancelled &&
    !activeUserTurns.has(sessionId) &&
    conversationService.hasSession(sessionId)
  ) {
    conversationService.stopSession(sessionId)
  }
}

function bindActiveUserTurnCompletion(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  activeTurn: ActiveUserTurnState,
): () => void {
  const callback = (cliMsg: any) => {
    const interruptedResult = consumeInterruptedTurnResult(sessionId, cliMsg)
    if (activeTurn.cancelled) {
      if (cliMsg?.type === 'result') {
        const stillOwnsTurn = activeUserTurns.get(sessionId) === activeTurn
        if (
          stillOwnsTurn &&
          interruptedResult &&
          pendingInterruptedTurnResults.has(sessionId)
        ) {
          return
        }
        conversationService.removeOutputCallback(sessionId, callback)
        if (stillOwnsTurn) {
          settleSessionChatActivity(sessionId, cliMsg)
          clearActiveUserTurn(sessionId, activeTurn)
          applyDeferredPermissionModeAfterActiveTurn(ws, sessionId)
          applyDeferredRuntimeRestartAfterActiveTurn(ws, sessionId)
        }
      }
      return
    }

    if (
      activeTurn.awaitingConsumptionReplay &&
      (matchesActiveTurnReplay(activeTurn, cliMsg) || matchesActiveTurnLocalCommand(activeTurn, cliMsg))
    ) activeTurn.awaitingConsumptionReplay = false
    acknowledgeActiveTurnReplay(sessionId, cliMsg)
    if (activeTurn.replacementAfterStop || interruptedResult || activeTurn.awaitingConsumptionReplay) return
    if (
      cliMsg?.type !== 'result' ||
      (!activeTurn.messageSent && !cliMsg.is_error)
    ) return

    settleSessionChatActivity(sessionId, cliMsg)
    conversationService.removeOutputCallback(sessionId, callback)
    clearActiveUserTurn(sessionId, activeTurn)
    // Structurally disarm any prewarm idle timer that a concurrent
    // prewarm_session/user_message flush may have armed on this session: once a
    // turn completes the session is firmly user-owned, so no prewarm reaper
    // should survive — regardless of the order in which the two raced.
    clearPrewarmState(sessionId)
    applyDeferredPermissionModeAfterActiveTurn(ws, sessionId)
    applyDeferredRuntimeRestartAfterActiveTurn(ws, sessionId)
  }

  conversationService.onOutput(sessionId, callback)
  return () => conversationService.removeOutputCallback(sessionId, callback)
}

function shouldDeferRuntimeRestartForActiveTurn(sessionId: string): boolean {
  return activeUserTurns.get(sessionId)?.messageSent === true
}

function applyDeferredPermissionModeAfterActiveTurn(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
): void {
  const deferredMode = deferredPermissionModes.get(sessionId)
  if (!deferredMode) return

  deferredPermissionModes.delete(sessionId)
  void enqueueRuntimeTransition(sessionId, async () => {
    if (!conversationService.hasSession(sessionId)) return
    await applyPermissionModeToActiveSession(ws, sessionId, deferredMode)
  })
}

function applyDeferredRuntimeRestartAfterActiveTurn(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
): void {
  const deferred = deferredRuntimeRestarts.get(sessionId)
  if (!deferred) return

  deferredRuntimeRestarts.delete(sessionId)
  void enqueueRuntimeTransition(sessionId, async () => {
    const currentOverride = runtimeOverrides.get(sessionId)
    if (
      !currentOverride ||
      currentOverride.providerId !== deferred.providerId ||
      currentOverride.modelId !== deferred.modelId ||
      currentOverride.effort !== deferred.effort
    ) {
      return
    }
    // A forced stop has no surviving CLI, but still completes the old turn.
    // Keep the selection deferred if a newer turn won this coordinator slot.
    if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) {
      deferredRuntimeRestarts.set(sessionId, currentOverride)
      return
    }
    await restartSessionWithRuntimeConfig(ws, sessionId, true)
  })
}

async function handleDesktopClearCommand(
  ws: ServerWebSocket<WebSocketData>,
) {
  const turnToCancel = activeUserTurns.get(ws.data.sessionId)
  if (turnToCancel) turnToCancel.cancelled = true
  await enqueueRuntimeTransition(ws.data.sessionId, () =>
    performDesktopClearCommand(ws, turnToCancel),
  )
}

async function performDesktopClearCommand(
  ws: ServerWebSocket<WebSocketData>,
  turnToCancel: ActiveUserTurnState | undefined,
) {
  const { sessionId } = ws.data

  const workDir = conversationService.getSessionWorkDir(sessionId)
  const permissionMode = conversationService.hasSession(sessionId)
    ? conversationService.getSessionPermissionMode(sessionId)
    : undefined
  const agentTasks = [...(activeAgentTasks.get(sessionId)?.values() ?? [])]
  markActiveAgentsStopping(sessionId)
  sessionClearInProgress.add(sessionId)
  if (turnToCancel) clearActiveUserTurn(sessionId, turnToCancel)
  const activeTitleState = sessionTitleState.get(sessionId)
  if (activeTitleState) activeTitleState.activeTurn = undefined
  conversationService.stopSession(sessionId)
  pendingInterruptedTurnResults.delete(sessionId)
  // Clearing replaces the transcript, so do not enqueue terminal bookends that
  // could finish after the replacement write and repopulate the cleared file.
  // Detach callbacks before clearing, then archive the captured remote handles
  // on an independent bounded retry path after the transcript replacement.
  conversationService.clearOutputCallbacks(sessionId)
  clearPrewarmState(sessionId)

  try {
    await sessionService.clearSessionTranscript(sessionId, workDir || undefined, permissionMode)
  } catch (err) {
    sessionClearInProgress.delete(sessionId)
    resumeAgentFinalizationAfterFailedClear(sessionId, agentTasks)
    runtimeExitStoppedSessions.add(sessionId)
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
    const errMsg = err instanceof Error ? err.message : String(err)
    sendToSession(sessionId, {
      type: 'error',
      message: errMsg,
      code: 'SESSION_CLEAR_FAILED',
    })
    sendToSession(sessionId, { type: 'status', state: 'idle' })
    return
  }

  userDecisionDeliveryCoordinator.clearPermanentlyDeletedSession(sessionId)

  sessionTranscriptEpochs.set(
    sessionId,
    (sessionTranscriptEpochs.get(sessionId) ?? 0) + 1,
  )

  clearAgentRuntimeState(sessionId)
  taskNotificationPersistence.delete(sessionId)
  sessionSlashCommands.delete(sessionId)
  sessionTitleState.delete(sessionId)
  cleanupStreamState(sessionId)
  sessionClearInProgress.delete(sessionId)

  sendToSession(sessionId, {
    type: 'system_notification',
    subtype: 'session_cleared',
    message: 'Conversation cleared',
  })
  sendToSession(sessionId, {
    type: 'message_complete',
    usage: { input_tokens: 0, output_tokens: 0 },
  })
  void stopAgentsForSessionClear(sessionId, agentTasks).then((agentStopResults) => {
    agentStopResults.forEach((stopped, index) => {
      if (stopped) return
      const task = agentTasks[index]
      if (!task) return
      sendToSession(sessionId, {
        type: 'background_task_stop_failed',
        taskId: task.taskId,
        message: 'Conversation cleared, but one or more background Agents could not be fully stopped.',
      })
    })
  })
}

async function handlePrewarmSession(ws: ServerWebSocket<WebSocketData>) {
  const { sessionId } = ws.data
  if (conversationService.hasSession(sessionId) || sessionStartupPromises.has(sessionId)) {
    return
  }

  const launchInfo = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)

  // Re-check after async gap: a user_message may have arrived during the await
  // and already started (or is starting) the CLI session. If so, skip prewarm
  // entirely — the user turn owns this session now, and calling markPrewarmed()
  // would arm an idle timer that later kills the active conversation.
  if (conversationService.hasSession(sessionId) || sessionStartupPromises.has(sessionId)) {
    return
  }

  if (launchInfo?.repository) {
    console.log(`[WS] Skipping prewarm for pending repository launch session ${sessionId}`)
    return
  }

  prewarmPendingSessions.add(sessionId)
  void ensureCliSessionStarted(ws, sessionId, 'prewarm_session')
    .then(() => {
      const stillPending = prewarmPendingSessions.delete(sessionId)
      if (!stillPending) return
      // Safety: if a user message arrived and claimed this session while we
      // were waiting for startup, do NOT arm the prewarm idle timer — the
      // session is now owned by the user conversation, not prewarm. Use the
      // turn-registered check (not messageSent) so the CLI-startup window is
      // covered: in the concurrent race the turn is registered but messageSent
      // is still false when this .then runs, which made the old guard dead code.
      if (hasPendingOrActiveUserTurn(sessionId)) {
        return
      }
      bindPrewarmMetadataCapture(sessionId)
      markPrewarmed(sessionId)
    })
    .catch((err) => {
      prewarmPendingSessions.delete(sessionId)
      console.warn(
        `[WS] Prewarm failed for ${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    })
}

function handlePermissionResponse(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'permission_response' }>
) {
  const { sessionId } = ws.data
  const result = conversationService.respondToTrackedPermission(
    sessionId,
    message.requestId,
    message.allowed,
    message.rule,
    message.updatedInput,
    message.denyMessage,
    message.permissionUpdates,
  )
  if (result.status === 'accepted') {
    sendToSession(sessionId, {
      type: 'permission_resolved',
      requestId: message.requestId,
      permissionType: 'tool',
      allowed: message.allowed,
    })
    console.log(`[WS] Permission response for ${message.requestId}: ${message.allowed}`)
    return
  }

  if (result.status === 'delivery_failed') {
    console.warn(
      `[WS] Permission response transport failed for ${message.requestId} in ${sessionId}: ${result.error}`,
    )
    sendMessage(ws, {
      type: 'permission_response_failed',
      requestId: message.requestId,
      permissionType: 'tool',
      code: 'PERMISSION_DELIVERY_FAILED',
      retryable: true,
      message: 'Permission response could not be sent.',
    })
    return
  }

  const requestMissing = result.reason === 'unknown_request'
  sendMessage(ws, {
    type: 'permission_response_failed',
    requestId: message.requestId,
    permissionType: 'tool',
    code: requestMissing
      ? 'PERMISSION_REQUEST_NOT_FOUND'
      : 'PERMISSION_SESSION_UNAVAILABLE',
    retryable: false,
    message: requestMissing
      ? 'Permission request was not found.'
      : 'Permission session is unavailable.',
  })
}

async function handleUserDecisionResponse(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'user_decision_response' }>,
): Promise<void> {
  const validated = validateUserDecisionResponse(message)
  if (!validated.ok) {
    sendUserDecisionFailureResult(ws, {
      decisionId: validated.decisionId,
      attemptId: validated.attemptId,
    }, validated.code, validated.message)
    return
  }

  const { sessionId } = ws.data
  await enqueueRuntimeTransition(sessionId, async () => {
    const freshSnapshot = await readFreshPermissionRequestsSnapshot(sessionId)
    const snapshot = freshSnapshot.userDecisions
    const capability = selectUserDecisionDeliveryCapability(
      snapshot,
      validated.decisionId,
    )
    if (capability.status === 'already_resolved') {
      userDecisionDeliveryCoordinator.reconcileTerminal(
        sessionId,
        validated.decisionId,
        capability.semanticState,
      )
      sendUserDecisionResponseResult(ws, {
        type: 'user_decision_response_result',
        decisionId: validated.decisionId,
        attemptId: validated.attemptId,
        state: 'already_resolved',
      })
      sendMessage(ws, buildPermissionRequestsSnapshotMessage(freshSnapshot))
      return
    }
    if (capability.status === 'unavailable') {
      sendUnavailableUserDecisionResult(ws, validated, capability.code)
      return
    }

    const entry = snapshot.decisions.find(
      ({ decision }) => decision.decisionId === validated.decisionId,
    )!
    if (!isResponseCompleteForDecision(validated.response, entry.input)) {
      sendUserDecisionFailureResult(
        ws,
        validated,
        'DECISION_RESPONSE_MISMATCH',
        'The response does not match the current decision questions.',
      )
      return
    }

    const claim = userDecisionDeliveryCoordinator.claim({
      sessionId,
      decisionId: validated.decisionId,
      attemptId: validated.attemptId,
      response: validated.response,
      runtimeBinding: capability.status === 'runtime_callback'
        ? { status: 'attached', requestId: capability.requestId }
        : { status: 'detached' },
    })
    if (claim.status === 'replayed') {
      sendReplayedUserDecisionResult(ws, validated, claim.delivery)
      return
    }
    if (claim.status === 'busy') {
      sendUserDecisionFailureResult(
        ws,
        validated,
        'USER_DECISION_DELIVERY_BUSY',
        'Another delivery attempt is already active.',
      )
      return
    }
    if (claim.status === 'rejected') {
      sendUserDecisionFailureResult(
        ws,
        validated,
        claim.code,
        'The delivery attempt was rejected.',
      )
      return
    }

    if (capability.status === 'runtime_callback') {
      deliverAttachedUserDecision(
        ws,
        snapshot,
        validated,
        capability.requestId,
        claim.lease,
      )
      return
    }
    await deliverDetachedUserDecision(ws, validated, claim.lease)
  })
}

type ValidatedUserDecisionResponse = {
  decisionId: string
  attemptId: string
  response: UserDecisionResponse
}

function validateUserDecisionResponse(
  message: Extract<ClientMessage, { type: 'user_decision_response' }>,
):
  | ({ ok: true } & ValidatedUserDecisionResponse)
  | {
      ok: false
      decisionId: string
      attemptId: string
      code:
        | 'INVALID_USER_DECISION_IDENTIFIERS'
        | 'INVALID_USER_DECISION_RESPONSE'
        | 'USER_DECISION_RESPONSE_TOO_LARGE'
      message: string
    } {
  const decisionId = typeof message.decisionId === 'string' ? message.decisionId : ''
  const attemptId = typeof message.attemptId === 'string' ? message.attemptId : ''
  const invalidId = (
    value: string,
    maxBytes: number,
  ) => !value || value !== value.trim() || Buffer.byteLength(value, 'utf8') > maxBytes
  if (
    invalidId(decisionId, MAX_USER_DECISION_ID_BYTES) ||
    invalidId(attemptId, MAX_USER_DECISION_ATTEMPT_ID_BYTES)
  ) {
    return {
      ok: false,
      decisionId,
      attemptId,
      code: 'INVALID_USER_DECISION_IDENTIFIERS',
      message: 'Decision and attempt identifiers are invalid.',
    }
  }

  const response = message.response
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return {
      ok: false,
      decisionId,
      attemptId,
      code: 'INVALID_USER_DECISION_RESPONSE',
      message: 'Decision response is invalid.',
    }
  }
  let normalized: UserDecisionResponse
  if (response.kind === 'answer') {
    if (
      !response.answers ||
      typeof response.answers !== 'object' ||
      Array.isArray(response.answers) ||
      !Object.entries(response.answers).every(
        ([question, answer]) => question.trim() && typeof answer === 'string',
      )
    ) {
      return {
        ok: false,
        decisionId,
        attemptId,
        code: 'INVALID_USER_DECISION_RESPONSE',
        message: 'Decision answers are invalid.',
      }
    }
    normalized = { kind: 'answer', answers: { ...response.answers } }
  } else if (
    response.kind === 'clarify' &&
    typeof response.message === 'string' &&
    response.message.trim()
  ) {
    normalized = { kind: 'clarify', message: response.message }
  } else {
    return {
      ok: false,
      decisionId,
      attemptId,
      code: 'INVALID_USER_DECISION_RESPONSE',
      message: 'Decision response is invalid.',
    }
  }
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > 64 * 1_024) {
    return {
      ok: false,
      decisionId,
      attemptId,
      code: 'USER_DECISION_RESPONSE_TOO_LARGE',
      message: 'Decision response is too large.',
    }
  }
  return { ok: true, decisionId, attemptId, response: normalized }
}

function isResponseCompleteForDecision(
  response: UserDecisionResponse,
  input: Record<string, unknown>,
): boolean {
  if (response.kind === 'clarify') return true
  if (!Array.isArray(input.questions) || input.questions.length === 0) return false
  const questions = input.questions.map((question) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return null
    const text = (question as Record<string, unknown>).question
    return typeof text === 'string' && text.trim() ? text : null
  })
  if (questions.some((question) => question === null)) return false
  const expected = new Set(questions as string[])
  const answers = Object.entries(response.answers)
  return expected.size === questions.length &&
    answers.length === expected.size &&
    answers.every(([question, answer]) => expected.has(question) && answer.trim().length > 0)
}

type FreshPermissionRequestsSnapshot = Readonly<{
  pendingRequests: ReturnType<typeof conversationService.getPendingPermissionRequests>
  computerUseRequests: ReturnType<typeof computerUseApprovalService.getPendingRequests>
  turnActive: boolean
  userDecisions: SessionUserDecisionSnapshot
}>

async function readFreshPermissionRequestsSnapshot(
  sessionId: string,
): Promise<FreshPermissionRequestsSnapshot> {
  const transcript = await sessionService.getSessionMessagesWithEvidence(sessionId)
  return sampleFreshPermissionRequestsSnapshot(
    sessionId,
    transcript.messages,
    transcript.transcriptEvidenceComplete,
  )
}

function sampleFreshPermissionRequestsSnapshot(
  sessionId: string,
  messages: Awaited<ReturnType<typeof sessionService.getSessionMessagesWithEvidence>>['messages'],
  transcriptEvidenceComplete: boolean,
): FreshPermissionRequestsSnapshot {
  // Capture all mutable runtime projections without an await so the request ID
  // lists and UserDecision bindings describe one authoritative boundary.
  const pendingRequests = conversationService.getPendingPermissionRequests(sessionId)
  const computerUseRequests = computerUseApprovalService.getPendingRequests(sessionId)
  const turnActive = hasLiveUserTurnForClient(sessionId)
  const userDecisions = projectUserDecisions({
    sessionId,
    messages,
    pendingRequests,
    transcriptEvidenceComplete,
  })
  reconcileTerminalUserDecisionDeliveries(userDecisions)
  return {
    pendingRequests,
    computerUseRequests,
    turnActive,
    userDecisions,
  }
}

function buildPermissionRequestsSnapshotMessage(
  snapshot: FreshPermissionRequestsSnapshot,
): Extract<ServerMessage, { type: 'permission_requests_snapshot' }> {
  return {
    type: 'permission_requests_snapshot',
    toolRequestIds: snapshot.pendingRequests.map(request => request.requestId),
    computerUseRequestIds: snapshot.computerUseRequests.map(request => request.requestId),
    turnActive: snapshot.turnActive,
    userDecisions: toUserDecisionSnapshot(snapshot.userDecisions),
  }
}

function reconcileTerminalUserDecisionDeliveries(
  snapshot: SessionUserDecisionSnapshot,
): void {
  for (const { decision, hasToolResultEvidence } of snapshot.decisions) {
    if (hasToolResultEvidence) {
      userDecisionDeliveryCoordinator.reconcileTerminal(
        snapshot.sessionId,
        decision.decisionId,
        decision.semanticState.status === 'open'
          ? { status: 'cancelled', reason: 'tool_result_observed' }
          : decision.semanticState,
      )
      continue
    }
    if (decision.semanticState.status === 'open') continue
    userDecisionDeliveryCoordinator.reconcileTerminal(
      snapshot.sessionId,
      decision.decisionId,
      decision.semanticState,
    )
  }
}

function sendUnavailableUserDecisionResult(
  ws: ServerWebSocket<WebSocketData>,
  request: ValidatedUserDecisionResponse,
  code: UserDecisionUnavailableCode,
): void {
  sendUserDecisionFailureResult(
    ws,
    request,
    code,
    code === 'EVIDENCE_INCOMPLETE'
      ? 'Decision evidence is incomplete. Synchronize before responding.'
      : 'This decision cannot be delivered from the current evidence.',
  )
}

function sendReplayedUserDecisionResult(
  ws: ServerWebSocket<WebSocketData>,
  request: ValidatedUserDecisionResponse,
  delivery: UserDecisionDeliverySnapshot,
): void {
  const attempt = delivery.deliveryAttempt
  if (attempt.status === 'accepted') {
    sendUserDecisionResponseResult(ws, {
      type: 'user_decision_response_result',
      decisionId: request.decisionId,
      attemptId: request.attemptId,
      state: 'accepted',
      route: attempt.route.status === 'runtime_callback'
        ? 'runtime_callback'
        : 'orphaned_recovery',
    })
    return
  }
  if (attempt.status === 'retryable_failed') {
    emitUserDecisionFailureResult(
      ws,
      request,
      { state: 'retryable_failed', nextAction: 'retry_new_attempt' },
      attempt.error,
    )
    return
  }
  if (attempt.status === 'indeterminate') {
    const attached = attempt.route.status === 'runtime_callback'
    sendUserDecisionFailureResult(
      ws,
      request,
      attached
        ? 'PERMISSION_DELIVERY_INDETERMINATE'
        : 'ORPHANED_DELIVERY_INDETERMINATE',
      attached
        ? 'The live delivery outcome could not be confirmed.'
        : 'The recovery delivery outcome could not be confirmed.',
    )
    return
  }
  sendUserDecisionFailureResult(
    ws,
    request,
    'USER_DECISION_DELIVERY_IN_PROGRESS',
    'The delivery outcome is not yet known.',
  )
}

function deliverAttachedUserDecision(
  ws: ServerWebSocket<WebSocketData>,
  snapshot: SessionUserDecisionSnapshot,
  request: ValidatedUserDecisionResponse,
  requestId: string,
  lease: UserDecisionDeliveryLease,
): void {
  const entry = snapshot.decisions.find(
    ({ decision }) => decision.decisionId === request.decisionId,
  )!
  let result: ReturnType<typeof conversationService.respondToTrackedPermission>
  try {
    result = conversationService.respondToTrackedPermission(
      snapshot.sessionId,
      requestId,
      request.response.kind === 'answer',
      undefined,
      request.response.kind === 'answer'
        ? { ...entry.input, answers: request.response.answers }
        : undefined,
      request.response.kind === 'clarify' ? request.response.message : undefined,
    )
  } catch (error) {
    console.error('[WS] Live user decision delivery outcome is unknown:', error)
    userDecisionDeliveryCoordinator.markIndeterminate(lease)
    sendUserDecisionFailureResult(
      ws,
      request,
      'PERMISSION_DELIVERY_INDETERMINATE',
      'The live delivery outcome could not be confirmed.',
    )
    return
  }
  if (result.status === 'accepted') {
    userDecisionDeliveryCoordinator.accept(lease)
    sendToSession(snapshot.sessionId, {
      type: 'permission_resolved',
      requestId,
      permissionType: 'tool',
      allowed: request.response.kind === 'answer',
    })
    sendUserDecisionResponseResult(ws, {
      type: 'user_decision_response_result',
      decisionId: request.decisionId,
      attemptId: request.attemptId,
      state: 'accepted',
      route: 'runtime_callback',
    })
    return
  }
  if (result.status === 'delivery_failed') {
    console.error('[WS] Live user decision delivery outcome is unknown:', result.error)
    userDecisionDeliveryCoordinator.markIndeterminate(lease)
    sendUserDecisionFailureResult(
      ws,
      request,
      'PERMISSION_DELIVERY_INDETERMINATE',
      'The live delivery outcome could not be confirmed.',
    )
    return
  }
  userDecisionDeliveryCoordinator.failRetryable(lease, {
    code: 'RUNTIME_CALLBACK_UNAVAILABLE',
    message: 'The live permission callback is no longer available.',
  })
  sendUserDecisionFailureResult(
    ws,
    request,
    'RUNTIME_CALLBACK_UNAVAILABLE',
    'The live permission callback is no longer available.',
  )
}

async function deliverDetachedUserDecision(
  ws: ServerWebSocket<WebSocketData>,
  request: ValidatedUserDecisionResponse,
  lease: UserDecisionDeliveryLease,
): Promise<void> {
  const { sessionId } = ws.data

  if (hasActiveSessionWork(sessionId)) {
    failDetachedUserDecision(ws, request, lease, {
      code: 'SESSION_RUNTIME_BUSY',
      message: 'The session has newer active work. Retry after it finishes.',
    })
    return
  }

  let prepared: {
    workDir: string
    runtimeSettings: Awaited<ReturnType<typeof getRuntimeSettings>>
    sdkUrl: string
  }
  try {
    const workDir = await resolveSessionWorkDir(sessionId)
    prepared = {
      workDir,
      runtimeSettings: await getRuntimeSettings(sessionId),
      sdkUrl: buildSdkWebSocketUrl(ws, sessionId),
    }
  } catch (error) {
    console.error('[WS] Could not prepare user decision recovery:', error)
    failDetachedUserDecision(ws, request, lease, {
      code: 'CLI_RECOVERY_PREPARE_FAILED',
      message: 'The recovery runtime could not be prepared.',
    })
    return
  }

  // Preparing runtime inputs crosses async persistence/settings boundaries.
  // Re-check the shared-work authority immediately before the synchronous stop
  // call so work that appeared in that window is never killed for recovery.
  if (hasActiveSessionWork(sessionId)) {
    failDetachedUserDecision(ws, request, lease, {
      code: 'SESSION_RUNTIME_BUSY',
      message: 'The session has newer active work. Retry after it finishes.',
    })
    return
  }

  runtimeExitStoppedSessions.add(sessionId)
  let stopped: Awaited<ReturnType<typeof conversationService.stopSessionForReplacementAndConfirm>>
  try {
    stopped = await conversationService.stopSessionForReplacementAndConfirm(sessionId)
  } catch (error) {
    console.error('[WS] Could not stop runtime for user decision recovery:', error)
    failDetachedUserDecision(ws, request, lease, {
      code: 'CLI_SHUTDOWN_FAILED',
      message: 'The previous runtime could not be stopped.',
    })
    return
  }
  if (stopped === 'unconfirmed') {
    failDetachedUserDecision(ws, request, lease, {
      code: 'CLI_SHUTDOWN_UNCONFIRMED',
      message: 'The previous runtime did not confirm shutdown.',
    })
    return
  }

  let freshSnapshot: FreshPermissionRequestsSnapshot
  try {
    freshSnapshot = await readFreshPermissionRequestsSnapshot(sessionId)
  } catch (error) {
    console.error('[WS] Could not read decision evidence after runtime shutdown:', error)
    failDetachedUserDecision(ws, request, lease, {
      code: 'DECISION_EVIDENCE_READ_FAILED',
      message: 'Decision evidence could not be read after runtime shutdown.',
    })
    return
  }
  const snapshot = freshSnapshot.userDecisions
  const capability = selectUserDecisionDeliveryCapability(snapshot, request.decisionId)
  if (capability.status === 'already_resolved') {
    userDecisionDeliveryCoordinator.reconcileTerminal(
      sessionId,
      request.decisionId,
      capability.semanticState,
    )
    sendUserDecisionResponseResult(ws, {
      type: 'user_decision_response_result',
      decisionId: request.decisionId,
      attemptId: request.attemptId,
      state: 'already_resolved',
    })
    sendMessage(ws, buildPermissionRequestsSnapshotMessage(freshSnapshot))
    return
  }
  if (capability.status !== 'orphaned_recovery') {
    const code = capability.status === 'unavailable'
      ? capability.code
      : 'USER_DECISION_ROUTE_CHANGED'
    const message = 'Detached recovery is no longer authoritative.'
    userDecisionDeliveryCoordinator.failRetryable(lease, { code, message })
    sendUserDecisionFailureResult(ws, request, code, message)
    return
  }

  try {
    lastResolvedStartupWorkDirs.set(sessionId, prepared.workDir)
    await conversationService.startSession(
      sessionId,
      prepared.workDir,
      prepared.sdkUrl,
      {
        ...prepared.runtimeSettings,
        resumeInterruptedTurn: false,
        transcriptStartupPolicy: 'preserve_existing',
      },
    )
    runtimeExitStoppedSessions.delete(sessionId)
    bindAllClientSessionOutputs(sessionId)
  } catch (error) {
    console.error('[WS] Could not start user decision recovery runtime:', error)
    failDetachedUserDecision(ws, request, lease, {
      code: 'CLI_RECOVERY_START_FAILED',
      message: 'The recovery runtime could not be started.',
    })
    return
  }

  const entry = snapshot.decisions.find(
    ({ decision }) => decision.decisionId === request.decisionId,
  )!
  let result: ReturnType<typeof conversationService.respondToOrphanedPermission>
  try {
    result = conversationService.respondToOrphanedPermission(
      sessionId,
      capability.toolUseId,
      request.response.kind === 'answer',
      request.response.kind === 'answer'
        ? { ...entry.input, answers: request.response.answers }
        : undefined,
      request.response.kind === 'clarify' ? request.response.message : undefined,
    )
  } catch (error) {
    console.error('[WS] Orphaned user decision delivery outcome is unknown:', error)
    userDecisionDeliveryCoordinator.markIndeterminate(lease)
    sendUserDecisionFailureResult(
      ws,
      request,
      'ORPHANED_DELIVERY_INDETERMINATE',
      'The recovery delivery outcome could not be confirmed.',
    )
    return
  }
  if (result.status === 'accepted') {
    userDecisionDeliveryCoordinator.accept(lease)
    sendUserDecisionResponseResult(ws, {
      type: 'user_decision_response_result',
      decisionId: request.decisionId,
      attemptId: request.attemptId,
      state: 'accepted',
      route: 'orphaned_recovery',
    })
    return
  }
  if (result.status === 'delivery_failed') {
    console.error('[WS] Orphaned user decision delivery outcome is unknown:', result.error)
    userDecisionDeliveryCoordinator.markIndeterminate(lease)
    sendUserDecisionFailureResult(
      ws,
      request,
      'ORPHANED_DELIVERY_INDETERMINATE',
      'The recovery delivery outcome could not be confirmed.',
    )
    return
  }
  failDetachedUserDecision(ws, request, lease, {
    code: 'RECOVERY_SESSION_UNAVAILABLE',
    message: 'The recovery runtime is unavailable.',
  })
}

function failDetachedUserDecision(
  ws: ServerWebSocket<WebSocketData>,
  request: ValidatedUserDecisionResponse,
  lease: UserDecisionDeliveryLease,
  error: { code: UserDecisionHandlerFailureCode; message: string },
): void {
  userDecisionDeliveryCoordinator.failRetryable(lease, error)
  sendUserDecisionFailureResult(ws, request, error.code, error.message)
}

function sendUserDecisionFailureResult(
  ws: ServerWebSocket<WebSocketData>,
  request: Pick<ValidatedUserDecisionResponse, 'decisionId' | 'attemptId'>,
  code: UserDecisionHandlerFailureCode,
  message: string,
): void {
  const classification = classifyUserDecisionFailure(code)
  emitUserDecisionFailureResult(ws, request, classification, { code, message })
}

function emitUserDecisionFailureResult(
  ws: ServerWebSocket<WebSocketData>,
  request: Pick<ValidatedUserDecisionResponse, 'decisionId' | 'attemptId'>,
  classification: UserDecisionFailureClassification,
  error: { code: string; message: string },
): void {
  if (classification.state === 'retryable_failed') {
    sendUserDecisionResponseResult(ws, {
      type: 'user_decision_response_result',
      decisionId: request.decisionId,
      attemptId: request.attemptId,
      ...classification,
      error,
    })
    return
  }
  if (classification.state === 'indeterminate') {
    sendUserDecisionResponseResult(ws, {
      type: 'user_decision_response_result',
      decisionId: request.decisionId,
      attemptId: request.attemptId,
      ...classification,
      error,
    })
    return
  }
  sendUserDecisionResponseResult(ws, {
    type: 'user_decision_response_result',
    decisionId: request.decisionId,
    attemptId: request.attemptId,
    ...classification,
    error,
  })
}

type UserDecisionFailureClassification =
  | { state: 'retryable_failed'; nextAction: 'retry_new_attempt' }
  | { state: 'indeterminate'; nextAction: 'verify_same_attempt' }
  | { state: 'rejected'; nextAction: 'edit_response' | 'resync' | 'blocked' }

function classifyUserDecisionFailure(
  code: UserDecisionHandlerFailureCode,
): UserDecisionFailureClassification {
  const nextAction = USER_DECISION_FAILURE_ACTIONS[code]
  if (nextAction === 'retry_new_attempt') {
    return { state: 'retryable_failed', nextAction }
  }
  if (nextAction === 'verify_same_attempt') {
    return { state: 'indeterminate', nextAction }
  }
  return { state: 'rejected', nextAction }
}

function sendUserDecisionResponseResult(
  ws: ServerWebSocket<WebSocketData>,
  result: UserDecisionResponseResult,
): void {
  if ('error' in result && Buffer.byteLength(result.error.message, 'utf8') > 2_048) {
    sendMessage(ws, {
      ...result,
      error: { code: result.error.code, message: 'User decision delivery failed.' },
    })
    return
  }
  sendMessage(ws, result)
}

function handleComputerUsePermissionResponse(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'computer_use_permission_response' }>
) {
  const { sessionId } = ws.data
  const ok = computerUseApprovalService.resolveApproval(
    message.requestId,
    message.response,
  )
  if (!ok) {
    console.warn(
      `[WS] Ignored Computer Use permission response for unknown request ${message.requestId} from ${sessionId}`
    )
    return
  }
  sendToSession(sessionId, {
    type: 'permission_resolved',
    requestId: message.requestId,
    permissionType: 'computer_use',
    allowed: message.response.userConsented !== false,
  })
}

async function handleSetPermissionMode(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'set_permission_mode' }>
): Promise<void> {
  const { sessionId } = ws.data
  if (!isPermissionMode(message.mode)) {
    sendMessage(ws, {
      type: 'error',
      message: 'Permission mode is invalid.',
      code: 'PERMISSION_MODE_INVALID',
    })
    return
  }
  const pendingStartup = sessionStartupPromises.get(sessionId)

  if (pendingStartup) {
    await enqueueRuntimeTransition(sessionId, async () => {
      await pendingStartup.catch(() => undefined)
      if (!conversationService.hasSession(sessionId)) return
      await applyPermissionModeToActiveSession(ws, sessionId, message.mode)
    })
    return
  }

  if (!conversationService.hasSession(sessionId)) {
    if (await persistSessionPermissionMode(sessionId, message.mode)) {
      sendMessage(ws, { type: 'permission_mode_changed', mode: message.mode })
    }
    return
  }

  await enqueueRuntimeTransition(sessionId, () =>
    applyPermissionModeToActiveSession(ws, sessionId, message.mode),
  )
}

const BYPASS_CAPABILITY_UNAVAILABLE =
  'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions'

/**
 * Sessions launched by this desktop build can switch into bypass in-process.
 * A session that was already running before an app update may lack that launch
 * capability, so retain the old restart path only for that exact CLI error.
 */
export function shouldFallbackToPermissionRestart(
  mode: PermissionMode,
  error: unknown,
): boolean {
  if (mode !== 'bypassPermissions') return false
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(BYPASS_CAPABILITY_UNAVAILABLE)
}

async function applyPermissionModeToActiveSession(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  mode: PermissionMode,
): Promise<void> {
  const currentMode = conversationService.getSessionPermissionMode(sessionId)
  if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) {
    deferredPermissionModes.set(sessionId, mode)
    return
  }

  if (currentMode === mode) {
    sendToSession(sessionId, { type: 'permission_mode_changed', mode })
    return
  }
  try {
    const ok = await conversationService.setPermissionMode(sessionId, mode)
    if (!ok) {
      console.warn(`[WS] Ignored permission mode update for inactive session ${sessionId}`)
      return
    }
    await commitConfirmedPermissionMode(sessionId, mode)
  } catch (err) {
    if (shouldFallbackToPermissionRestart(mode, err)) {
      await restartSessionWithPermissionMode(ws, sessionId, mode)
      return
    }
    const errMsg = err instanceof Error ? err.message : String(err)
    console.warn(`[WS] Failed to set permission mode for ${sessionId}: ${errMsg}`)
    sendMessage(ws, {
      type: 'error',
      message: `Failed to set permission mode: ${errMsg}`,
      code: 'PERMISSION_MODE_CHANGE_FAILED',
    })
  }
}

async function handleSetRuntimeConfig(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'set_runtime_config' }>
) {
  const { sessionId } = ws.data
  const requestedModelId = typeof message.modelId === 'string' ? message.modelId.trim() : ''
  const requestId = typeof message.requestId === 'string' && message.requestId.length <= 128
    ? message.requestId : undefined
  const requested: RuntimeOverride = { providerId: message.providerId ?? null, modelId: requestedModelId, ...(requestId ? { requestId } : {}) }
  let admitted: RuntimeOverride | undefined
  if (!requestedModelId || (message.requestId !== undefined && !requestId)) {
    sendRuntimeConfigFailure(ws, requested, 'RUNTIME_CONFIG_INVALID')
    sendMessage(ws, {
      type: 'error',
      message: 'Runtime model selection is invalid.',
      code: 'RUNTIME_CONFIG_INVALID',
    })
    return
  }
  const requestedEffort =
    typeof message.effortLevel === 'string' ? message.effortLevel.trim() : undefined

  // Register the transition before remote model-catalog or provider validation.
  // A user message arriving in that async admission window must wait for the
  // selected runtime instead of entering the previous provider's CLI process.
  await enqueueRuntimeTransition(sessionId, async () => {
    let modelId = requestedModelId
    if (isGrokOfficialProviderId(message.providerId)) {
      modelId = (await getGrokReasoningEfforts(modelId)).modelId
    }
    if (typeof message.providerId === 'string') {
      const provider = await providerService.getProvider(message.providerId).catch(() => null)
      if (!provider || !providerSupportsRuntimeModel(provider, modelId)) {
        sendRuntimeConfigFailure(ws, requested, 'RUNTIME_CONFIG_INVALID')
        sendMessage(ws, {
          type: 'error',
          message: 'The selected model is not configured for this provider.',
          code: 'RUNTIME_CONFIG_INVALID',
        })
        return
      }
    }
    const effortResolution = requestedEffort === undefined
      ? await resolveDefaultRuntimeEffort(message.providerId, modelId, await getUserDefaultEffort())
      : await resolveRuntimeEffort(message.providerId, modelId, requestedEffort)
    if (!effortResolution.valid) {
      sendRuntimeConfigFailure(ws, requested, 'RUNTIME_CONFIG_INVALID')
      sendMessage(ws, {
        type: 'error',
        message: 'Runtime effort selection is invalid.',
        code: 'RUNTIME_CONFIG_INVALID',
      })
      return
    }

    const nextOverride: RuntimeOverride = {
      providerId: message.providerId ?? null,
      modelId,
      ...(requestId ? { requestId } : {}),
      ...(effortResolution.effort ? { effort: effortResolution.effort } : {}),
    }
    const prevOverride = runtimeOverrides.get(sessionId)
    if (
      prevOverride &&
      prevOverride.providerId === nextOverride.providerId &&
      prevOverride.modelId === nextOverride.modelId &&
      prevOverride.effort === nextOverride.effort
    ) {
      // A repeated selection still needs its own acknowledgement. A pending
      // restart retains the first confirmed pair rather than confirming itself.
      if (!prevOverride.pending) {
        prevOverride.requestId = requestId
        broadcastAppliedRuntimeConfig(sessionId)
        return
      }
    }

    const previousSettings = prevOverride ? undefined : await getRuntimeSettings(sessionId)
    nextOverride.rollback = prevOverride ? (prevOverride.pending ? prevOverride.rollback : prevOverride) : (previousSettings?.model ? {
      providerId: previousSettings.providerId ?? null,
      modelId: previousSettings.model,
      ...(previousSettings.effort ? { effort: previousSettings.effort } : {}),
    } : undefined)
    nextOverride.pending = true
    admitted = nextOverride
    runtimeOverrides.set(sessionId, nextOverride)

    if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) {
      deferredRuntimeRestarts.set(sessionId, nextOverride)
      // Legacy clients without request IDs still receive the final applied/failed event.
      if (requestId) sendMessage(ws, {
        type: 'runtime_config_deferred',
        requestId,
        providerId: nextOverride.providerId,
        modelId: nextOverride.modelId,
      })
      return
    }

    if (conversationService.hasSession(sessionId)) {
      await restartSessionWithRuntimeConfig(ws, sessionId)
      return
    }

    const pendingStartup = sessionStartupPromises.get(sessionId)
    if (pendingStartup) {
      // Startup now owns a coordinator slot. If it is visible while this
      // transition owns the same session, it is queued behind us and will read
      // the override above when its slot starts; awaiting it here would self-lock.
      void pendingStartup.then(
        () => enqueueRuntimeTransition(sessionId, async () => {
          const currentOverride = runtimeOverrides.get(sessionId)
          if (currentOverride === nextOverride && conversationService.hasSession(sessionId)) {
            try { await persistSessionRuntimeConfig(sessionId, nextOverride) }
            catch {
              conversationService.stopSession(sessionId)
              await rollbackRuntimeConfig(ws, nextOverride)
              return
            }
            delete nextOverride.rollback
            delete nextOverride.pending
            broadcastAppliedRuntimeConfig(sessionId)
          }
        }),
        () => enqueueRuntimeTransition(sessionId, () => rollbackRuntimeConfig(ws, nextOverride)),
      ).catch(() => sendRuntimeConfigFailure(ws, nextOverride, 'CLI_RESTART_FAILED'))
      return
    }

    await persistSessionRuntimeConfig(sessionId, nextOverride)
    delete nextOverride.rollback
    delete nextOverride.pending
    broadcastAppliedRuntimeConfig(sessionId)
  }).catch(async () => {
    if (admitted) await rollbackRuntimeConfig(ws, admitted).catch(() => {})
    else sendRuntimeConfigFailure(ws, requested, 'CLI_RESTART_FAILED')
    sendMessage(ws, { type: 'error', code: 'CLI_RESTART_FAILED', message: 'Failed to switch provider/model.' })
  })
}

/** Read the authoritative maps, without synchronization/replay or business commands. */
// Timeline replacement uses the existing SDK task controls and token fencing.
// Keep runtime/provider/permission preferences intact when clearing old work.
const rewindProcesses = new RewindProcessGuard()
export async function stopForHistoryCut(sessionId: string, timeoutMs?: number): Promise<void> {
  if (sessionStartupPromises.has(sessionId) || sessionClearInProgress.has(sessionId)) {
    throw ApiError.conflict('会话正在启动或清空，请稍后再撤回。')
  }
  const pid = conversationService.getSessionRuntimePid(sessionId)
  await rewindProcesses.capture(sessionId, pid)
  let stopped = false
  try {
    if (pid !== conversationService.getSessionRuntimePid(sessionId)) throw ApiError.conflict('会话进程已变化，请刷新后重试。')
    const ids = [...(activeBackgroundTaskIds.get(sessionId) ?? [])]
    const stops = await Promise.allSettled(ids.map(async taskId => {
      const agent = activeAgentTasks.get(sessionId)?.get(taskId)
      if (agent?.taskType === 'remote_agent') {
        if (!await ensureRemoteAgentArchive(sessionId, agent)) {
          agent.remoteArchive = undefined
          throw ApiError.conflict('远端任务尚未确认停止，未执行撤回。')
        }
      }
      try {
        await conversationService.requestControl(sessionId, { subtype: 'stop_task', task_id: taskId }, 3000)
      } catch (error) {
        if (activeBackgroundTaskIds.get(sessionId)?.has(taskId)) throw error
      }
    }))
    if (stops.some(s => s.status === 'rejected') ||
        [...(activeBackgroundTaskIds.get(sessionId) ?? [])].some(id => !ids.includes(id))) {
      throw ApiError.conflict('后台任务尚未确认停止，未执行撤回。请先停止任务后再试。')
    }
    const turn = activeUserTurns.get(sessionId)
    if (turn) {
      turn.cancelled = true
      clearActiveUserTurn(sessionId, turn)
      conversationService.sendInterrupt(sessionId)
    }
    await conversationService.stopSessionAndWait(sessionId, timeoutMs)
    stopped = true
    await rewindProcesses.confirm(sessionId)
    await Promise.all(taskNotificationPersistence.get(sessionId)?.values() ?? [])
    if (conversationService.hasSession(sessionId) || sessionStartupPromises.has(sessionId)) {
      throw ApiError.conflict('撤回期间有新运行启动，未修改历史。')
    }
    conversationService.clearOutputCallbacks(sessionId)
    clearPrewarmState(sessionId)
    pendingInterruptedTurnResults.delete(sessionId)
    activeCliRuns.delete(sessionId)
    sessionStopRequested.delete(sessionId)
    clearLegacySessionChatState(sessionId)
    clearAgentRuntimeState(sessionId)
    cleanupStreamState(sessionId)
    computerUseApprovalService.cancelSession(sessionId)
    taskNotificationPersistence.delete(sessionId)
    sessionTranscriptEpochs.set(sessionId, (sessionTranscriptEpochs.get(sessionId) ?? 0) + 1)
  } finally {
    if (!stopped && conversationService.hasSession(sessionId)) rewindProcesses.forget(sessionId)
  }
}

export function getSessionRuntimeObservation(sessionId: string) {
  const turn = activeUserTurns.get(sessionId)
  return {
    activityState: getSessionChatActivityState(sessionId),
    connectedClients: activeSessions.get(sessionId)?.size ?? 0,
    activeCliRun: activeCliRuns.has(sessionId),
    userTurn: turn ? {
      sendStarted: turn.sendStarted === true,
      messageSent: turn.messageSent,
      cancelled: turn.cancelled === true,
      interruptBoundaryPending: turn.interruptBoundaryPending === true,
    } : null,
    runtimeRestartDeferred: deferredRuntimeRestarts.has(sessionId),
    permissionModeDeferred: deferredPermissionModes.has(sessionId),
    clearing: sessionClearInProgress.has(sessionId),
  }
}

function sendRuntimeConfigFailure(ws: ServerWebSocket<WebSocketData>, requested: RuntimeOverride,
  code: 'RUNTIME_CONFIG_INVALID' | 'CLI_RESTART_FAILED', restored?: RuntimeOverride): void {
  sendMessage(ws, { type: 'runtime_config_failed', providerId: requested.providerId,
    modelId: requested.modelId, code, ...(requested.requestId ? { requestId: requested.requestId } : {}),
    ...(restored ? { restored: { providerId: restored.providerId, modelId: restored.modelId,
      ...(restored.effort ? { effortLevel: restored.effort } : {}) } } : {}) })
}

async function rollbackRuntimeConfig(ws: ServerWebSocket<WebSocketData>, requested: RuntimeOverride): Promise<void> {
  const { sessionId } = ws.data
  if (runtimeOverrides.get(sessionId) !== requested) return
  const restored = requested.rollback
  if (restored) {
    runtimeOverrides.set(sessionId, restored)
    try { await persistSessionRuntimeConfig(sessionId, restored) }
    catch { console.error('[WS] Failed to persist restored runtime configuration') }
  } else runtimeOverrides.delete(sessionId)
  if (deferredRuntimeRestarts.get(sessionId) === requested) deferredRuntimeRestarts.delete(sessionId)
  sendRuntimeConfigFailure(ws, requested, 'CLI_RESTART_FAILED', restored)
}

async function restartSessionWithPermissionMode(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  mode: PermissionMode,
): Promise<void> {
  try {
    const workDir = conversationService.getSessionWorkDir(sessionId)
    markActiveAgentsStopping(sessionId)
    runtimeExitStoppedSessions.add(sessionId)
    conversationService.stopSession(sessionId)
    await emitAuthoritativeStoppedForActiveAgents(sessionId)
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)

    // Launch with the requested mode in-memory. Persist it only after startup
    // succeeds so a failed bypass restart cannot leave dangerous metadata.
    const runtimeSettings = {
      ...await getRuntimeSettings(sessionId),
      permissionMode: mode,
    }
    const sdkUrl = buildSdkWebSocketUrl(ws, sessionId)
    await conversationService.startSession(sessionId, workDir, sdkUrl, runtimeSettings)
    if (!agentStopRequestedSessions.has(sessionId)) {
      runtimeExitStoppedSessions.delete(sessionId)
    }

    await commitConfirmedPermissionMode(sessionId, mode, workDir)
    sendToSession(sessionId, { type: 'status', state: 'idle' })
    console.log(`[WS] Restarted CLI for ${sessionId} with permission mode: ${mode}`)
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    void diagnosticsService.recordEvent({
      type: 'permission_restart_failed',
      severity: 'error',
      sessionId,
      summary: errMsg,
      details: { mode, error: err },
    })
    console.error(`[WS] Failed to restart CLI for ${sessionId}: ${errMsg}`)
    sendMessage(ws, {
      type: 'error',
      message: await buildSessionStartupDiagnosticMessage(
        sessionId,
        `Failed to restart session with new permission mode: ${errMsg}`,
      ),
      code: 'CLI_RESTART_FAILED',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
  }
}

async function commitConfirmedPermissionMode(
  sessionId: string,
  mode: PermissionMode,
  knownWorkDir?: string | null,
): Promise<void> {
  const persisted = await persistSessionPermissionMode(sessionId, mode, knownWorkDir)
  if (!persisted) {
    throw new Error(`Unable to persist confirmed permission mode: ${mode}`)
  }
  conversationService.recordSessionPermissionMode(sessionId, mode)
  sendToSession(sessionId, { type: 'permission_mode_changed', mode })
}

async function persistSessionPermissionMode(
  sessionId: string,
  mode: string,
  knownWorkDir?: string | null,
): Promise<boolean> {
  const workDir =
    knownWorkDir ||
    conversationService.getSessionWorkDir(sessionId) ||
    await sessionService.getSessionWorkDir(sessionId).catch(() => null)

  if (!workDir) return false

  await sessionService.appendSessionMetadata(sessionId, {
    workDir,
    permissionMode: mode,
  })
  return true
}

async function persistSessionRuntimeConfig(
  sessionId: string,
  runtime: { providerId: string | null; modelId: string; effort?: string },
): Promise<void> {
  const workDir =
    conversationService.getSessionWorkDir(sessionId) ||
    await sessionService.getSessionWorkDir(sessionId).catch(() => null)

  if (!workDir) return

  await sessionService.appendSessionMetadata(sessionId, {
    workDir,
    runtimeProviderId: runtime.providerId,
    runtimeModelId: runtime.modelId,
    ...(runtime.effort ? { effortLevel: runtime.effort } : {}),
  })
}

function broadcastAppliedRuntimeConfig(sessionId: string): void {
  const runtime = runtimeOverrides.get(sessionId)
  if (!runtime) return
  sendToSession(sessionId, {
    type: RUNTIME_CONFIG_APPLIED_EVENT,
    providerId: runtime.providerId,
    modelId: runtime.modelId,
    ...(runtime.requestId ? { requestId: runtime.requestId } : {}),
    ...(runtime.effort ? { effortLevel: runtime.effort } : {}),
  })
}

async function resolveRuntimeRestartWorkDir(sessionId: string): Promise<string> {
  const activeWorkDir = conversationService.getSessionWorkDir(sessionId)
  if (activeWorkDir) return activeWorkDir

  const persistedWorkDir = await sessionService.getSessionWorkDir(sessionId).catch(() => null)
  if (persistedWorkDir) return persistedWorkDir

  throw new Error(`Unable to resolve working directory for session: ${sessionId}`)
}

async function restartSessionWithRuntimeConfig(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  deferred = false,
): Promise<void> {
  const requested = runtimeOverrides.get(sessionId)
  try {
    const workDir = await resolveRuntimeRestartWorkDir(sessionId)
    markActiveAgentsStopping(sessionId)
    runtimeExitStoppedSessions.add(sessionId)
    conversationService.stopSession(sessionId)
    await emitAuthoritativeStoppedForActiveAgents(sessionId)
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)

    const runtimeSettings = await getRuntimeSettings(sessionId)
    const sdkUrl = buildSdkWebSocketUrl(ws, sessionId)
    await conversationService.startSession(sessionId, workDir, sdkUrl, runtimeSettings)
    if (requested && runtimeOverrides.get(sessionId) === requested) {
      await persistSessionRuntimeConfig(sessionId, requested)
      delete requested.rollback
      delete requested.pending
    }
    runtimeExitStoppedSessions.delete(sessionId)

    broadcastAppliedRuntimeConfig(sessionId)
    sendMessage(ws, { type: 'status', state: 'idle' })
    console.log(`[WS] Restarted CLI for ${sessionId} with runtime override`)
  } catch {
    if (requested && runtimeOverrides.get(sessionId) === requested && conversationService.hasSession(sessionId)) {
      conversationService.stopSession(sessionId)
    }
    if (requested) await rollbackRuntimeConfig(ws, requested)
    void diagnosticsService.recordEvent({
      type: 'runtime_config_restart_failed',
      severity: 'error',
      sessionId,
      summary: 'Runtime configuration restart failed.',
      details: { providerId: requested?.providerId, modelId: requested?.modelId },
    })
    console.error(`[WS] Failed to restart CLI for ${sessionId} after runtime override`)
    sendMessage(ws, {
      type: 'error',
      message: deferred ? 'Provider/model deferred restart failed.' : 'Failed to switch provider/model.',
      code: 'CLI_RESTART_FAILED',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
  }
}

function handleStopGeneration(ws: ServerWebSocket<WebSocketData>) {
  const { sessionId } = ws.data
  cancelPendingComputerUsePlan(sessionId, 'cancelled')
  const stoppedTurn = activeUserTurns.get(sessionId)
  const agentTasks = [...(activeAgentTasks.get(sessionId)?.values() ?? [])]
  console.log(`[WS] Stop generation requested for session: ${sessionId}`)

  if (stoppedTurn) {
    sessionStopRequested.add(sessionId)
  }
  if (stoppedTurn || agentTasks.length > 0) {
    const computerUseRequestIds = computerUseApprovalService
      .getPendingRequests(sessionId)
      .map((request) => request.requestId)
    computerUseApprovalService.cancelSession(sessionId)
    for (const requestId of computerUseRequestIds) {
      sendToSession(sessionId, {
        type: 'permission_resolved',
        requestId,
        permissionType: 'computer_use',
        allowed: false,
      })
    }
  }
  agentStopRequestedSessions.add(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  terminalSessionChatStates.delete(sessionId)
  interruptedSessionChats.add(sessionId)

  // A turn can be registered while title metadata, CLI startup, or the send
  // acknowledgement is still pending. Revoke that admission token so the
  // suspended handler cannot resume after Stop and enqueue work (or clear the
  // Agent stop latch) behind the user's explicit cancellation.
  if (stoppedTurn && !stoppedTurn.messageSent) {
    stoppedTurn.cancelled = true
    stoppedTurn.replacementAfterStop = false
    clearActiveUserTurn(sessionId, stoppedTurn)
  } else if (stoppedTurn) {
    stoppedTurn.cancelled = true
    stoppedTurn.replacementAfterStop = false
  }

  void Promise.allSettled(
    agentTasks.map((task) => requestStopTrackedAgentTask(sessionId, task, ws)),
  )

  if (
    stoppedTurn &&
    conversationService.hasSession(sessionId) &&
    (!stoppedTurn.messageSent || !stoppedTurn.interruptBoundaryPending)
  ) {
    // First try graceful interrupt via SDK control message
    if (stoppedTurn.messageSent) addPendingInterruptedTurnResult(sessionId)
    const interruptSent = conversationService.sendInterrupt(sessionId)
    if (stoppedTurn.messageSent) {
      if (interruptSent) {
        stoppedTurn.interruptBoundaryPending = true
      } else {
        removePendingInterruptedTurnResult(sessionId)
      }
    }
  }

  if ((stoppedTurn || agentTasks.length > 0) && conversationService.hasSession(sessionId)) {
    // Force-kill if still running after 3 seconds
    setTimeout(() => {
      const stoppedForegroundStillCurrent = Boolean(
        stoppedTurn &&
        stoppedTurn.cancelled &&
        (
          activeUserTurns.get(sessionId) === stoppedTurn ||
          (
            stoppedTurn.sendStarted === true &&
            !stoppedTurn.messageSent &&
            !activeUserTurns.has(sessionId)
          )
        ),
      )
      const stoppedAgentsStillActive =
        agentStopRequestedSessions.has(sessionId) &&
        activeUserTurns.get(sessionId)?.replacementAfterStop !== true &&
        [...(activeAgentTasks.get(sessionId)?.values() ?? [])].some(
          (task) => !task.localStopConfirmed,
        )
      if (
        (stoppedForegroundStillCurrent || stoppedAgentsStillActive) &&
        conversationService.hasSession(sessionId)
      ) {
        console.log(`[WS] Force-killing CLI subprocess for session: ${sessionId}`)
        forceStopSharedRuntimeForAgentCancellation(sessionId, ws)
        void emitAuthoritativeStoppedForActiveAgents(sessionId)
      }
    }, 3_000)
  }

  sendToSession(sessionId, { type: 'status', state: 'idle' })
}

async function handleStopBackgroundTask(
  ws: ServerWebSocket<WebSocketData>,
  message: Extract<ClientMessage, { type: 'stop_background_task' }>,
): Promise<void> {
  const { sessionId } = ws.data
  const taskId = typeof message.taskId === 'string' ? message.taskId.trim() : ''

  if (!taskId) {
    sendMessage(ws, {
      type: 'background_task_stop_failed',
      taskId,
      message: 'Background task id is required',
    })
    return
  }

  await requestStopBackgroundTask(ws, taskId)
}

async function requestStopBackgroundTask(
  ws: ServerWebSocket<WebSocketData>,
  taskId: string,
): Promise<void> {
  const { sessionId } = ws.data
  const trackedAgent = activeAgentTasks.get(sessionId)?.get(taskId)
  if (trackedAgent) {
    await requestStopTrackedAgentTask(sessionId, trackedAgent, ws)
    return
  }

  try {
    await conversationService.requestControl(sessionId, {
      subtype: 'stop_task',
      task_id: taskId,
    })
  } catch (error) {
    reportBackgroundTaskStopFailure(sessionId, ws, taskId, error)
  }
}

const AGENT_STOP_CONTROL_TIMEOUT_MS = 3_000
const AUTHORITATIVE_STOP_PERSIST_ATTEMPTS = 3
const AUTHORITATIVE_STOP_PERSIST_TIMEOUT_MS = 1_000
const AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS = [250, 500] as const

async function requestStopTrackedAgentTask(
  sessionId: string,
  task: ActiveAgentTaskState,
  ws?: ServerWebSocket<WebSocketData>,
): Promise<void> {
  const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
  if (!current) return
  current.stopIntent = true
  if (current.stopRequested) {
    if (!conversationService.hasSession(sessionId)) {
      current.localStopConfirmed = true
      await emitAuthoritativeAgentStopped(sessionId, current, ws)
    }
    return
  }

  clearAgentStopFinalizationRetry(current)
  current.finalizationRetryCount = 0
  current.stopFailureMessage = undefined
  current.stopRequested = true
  if (current.localStopConfirmed) {
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  // Start strict remote cancellation immediately instead of waiting for the
  // CLI control channel. The CLI stop closes the local poller; the archive
  // result remains the authority for whether a remote Agent is terminal.
  const remoteArchiveAttempt = current.taskType === 'remote_agent'
    ? ensureRemoteAgentArchive(sessionId, current)
    : undefined

  if (!conversationService.hasSession(sessionId)) {
    current.localStopConfirmed = true
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  let controlError: unknown
  try {
    await conversationService.requestControl(sessionId, {
      subtype: 'stop_task',
      task_id: current.taskId,
    }, AGENT_STOP_CONTROL_TIMEOUT_MS)
  } catch (error) {
    controlError = error
  }

  const latest = activeAgentTasks.get(sessionId)?.get(current.taskId)
  if (latest !== current) return
  if (controlError === undefined || !conversationService.hasSession(sessionId)) {
    current.localStopConfirmed = true
  }

  if (current.taskType === 'remote_agent') {
    // A force-kill or a newer retry may have replaced this archive attempt.
    if (current.remoteArchive !== remoteArchiveAttempt) return
    const finalized = await emitAuthoritativeAgentStopped(sessionId, current, ws)
    if (
      !finalized &&
      !current.localStopConfirmed &&
      shouldForceStopLatchedAgent(sessionId) &&
      activeAgentTasks.get(sessionId)?.get(current.taskId) === current &&
      conversationService.hasSession(sessionId)
    ) {
      forceStopSharedRuntimeForAgentCancellation(sessionId, ws)
      current.localStopConfirmed = true
    }
    return
  }

  if (current.localStopConfirmed) {
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  if (
    shouldForceStopLatchedAgent(sessionId) &&
    conversationService.hasSession(sessionId)
  ) {
    forceStopSharedRuntimeForAgentCancellation(sessionId, ws)
    current.localStopConfirmed = true
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  current.stopRequested = false
  reportAgentStopFailure(sessionId, ws, current, controlError)
}

function shouldForceStopLatchedAgent(sessionId: string): boolean {
  return agentStopRequestedSessions.has(sessionId) &&
    activeUserTurns.get(sessionId)?.replacementAfterStop !== true
}

function ensureRemoteAgentArchive(
  sessionId: string,
  task: ActiveAgentTaskState,
): Promise<boolean> {
  if (task.taskType !== 'remote_agent') return Promise.resolve(true)
  if (task.remoteArchive) return task.remoteArchive
  if (!task.remoteSessionId) {
    task.remoteArchiveError = 'Remote session id is missing'
    console.warn(`[WS] Cannot archive remote Agent ${task.taskId} for ${sessionId}: ${task.remoteArchiveError}`)
    task.remoteArchive = Promise.resolve(false)
    return task.remoteArchive
  }

  task.remoteArchiveError = undefined
  task.remoteArchive = archiveRemoteSession(task.remoteSessionId, { timeoutMs: 1_500 })
    .then(() => true)
    .catch((error) => {
      task.remoteArchiveError = error instanceof Error ? error.message : String(error)
      console.warn(
        `[WS] Failed to archive remote Agent ${task.taskId} for ${sessionId}: ${task.remoteArchiveError}`,
      )
      return false
    })
  return task.remoteArchive
}

function reportBackgroundTaskStopFailure(
  sessionId: string,
  ws: ServerWebSocket<WebSocketData> | undefined,
  taskId: string,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error)
  console.warn(
    `[WS] Failed to stop background task ${taskId} for ${sessionId}: ${message}`,
  )
  const payload: ServerMessage = {
    type: 'background_task_stop_failed',
    taskId,
    message,
  }
  if (ws && activeSessions.get(sessionId)?.has(ws)) {
    sendMessage(ws, payload)
    return
  }
  for (const client of activeSessions.get(sessionId) ?? []) {
    sendMessage(client, payload)
  }
}

function reportAgentStopFailure(
  sessionId: string,
  _ws: ServerWebSocket<WebSocketData> | undefined,
  task: ActiveAgentTaskState,
  error: unknown,
): void {
  task.stopFailureMessage = error instanceof Error ? error.message : String(error)
  // Every renderer that issued a concurrent Stop has optimistic local state.
  // Broadcast Agent failures session-wide so no secondary view remains stuck
  // in Stopping while the first request owns the shared finalization attempt.
  reportBackgroundTaskStopFailure(sessionId, undefined, task.taskId, error)
}

function replayAgentStopFailures(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
): void {
  for (const task of activeAgentTasks.get(sessionId)?.values() ?? []) {
    if (!task.stopFailureMessage) continue
    sendMessage(ws, {
      type: 'background_task_stop_failed',
      taskId: task.taskId,
      message: task.stopFailureMessage,
    })
  }
}


function scheduleAgentStopFinalizationRetry(
  sessionId: string,
  task: ActiveAgentTaskState,
): void {
  if (!task.localStopConfirmed || task.finalizationRetryTimer !== undefined) return
  const delayMs = AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS[task.finalizationRetryCount]
  if (delayMs !== undefined) {
    task.finalizationRetryCount += 1
    task.finalizationRetryTimer = setTimeout(() => {
      task.finalizationRetryTimer = undefined
      const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
      if (
        current !== task ||
        !current.stopIntent ||
        !current.localStopConfirmed ||
        current.bookendPending
      ) {
        return
      }
      current.stopFailureMessage = undefined
      void emitAuthoritativeAgentStopped(sessionId, current)
    }, delayMs)
    if (typeof task.finalizationRetryTimer === 'object') {
      task.finalizationRetryTimer.unref?.()
    }
  }
  scheduleDisconnectedSessionCleanupIfIdle(sessionId)
}

function stopLateAgentTaskIfRequested(
  sessionId: string,
  lifecycle: CliBackgroundTaskLifecycle | null,
): void {
  if (
    !lifecycle?.running ||
    !isAgentTaskType(lifecycle.taskType) ||
    !agentStopRequestedSessions.has(sessionId)
  ) {
    return
  }
  const task = activeAgentTasks.get(sessionId)?.get(lifecycle.taskId)
  // The output callback that observes a late task is not necessarily the
  // client that clicked Stop. Omit a socket so failures broadcast to every
  // connected view and each renderer can clear its optimistic Stopping state.
  if (task) void requestStopTrackedAgentTask(sessionId, task)
}

function closeLateNonAgentTaskAfterRuntimeExit(
  sessionId: string,
  lifecycle: CliBackgroundTaskLifecycle | null,
): void {
  if (
    !lifecycle?.running ||
    isAgentTaskType(lifecycle.taskType) ||
    !runtimeExitStoppedSessions.has(sessionId)
  ) {
    return
  }
  void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
}

function emitAuthoritativeAgentStopped(
  sessionId: string,
  task: ActiveAgentTaskState,
  ws?: ServerWebSocket<WebSocketData>,
): Promise<boolean> {
  const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
  if (!current) return Promise.resolve(false)
  if (sessionClearInProgress.has(sessionId)) return Promise.resolve(false)
  if (current.finalization) return current.finalization
  if (current.bookendPending) return Promise.resolve(false)
  current.bookendPending = true

  const finalization = (async (): Promise<boolean> => {
    const remoteArchiveAttempt = current.taskType === 'remote_agent'
      ? ensureRemoteAgentArchive(sessionId, current)
      : undefined
    const stopConfirmed = remoteArchiveAttempt
      ? await remoteArchiveAttempt
      : true

    if (activeAgentTasks.get(sessionId)?.get(current.taskId) !== current) return false
    if (
      remoteArchiveAttempt &&
      current.remoteArchive !== remoteArchiveAttempt
    ) {
      current.bookendPending = false
      return false
    }

    if (!stopConfirmed) {
      current.bookendPending = false
      current.stopRequested = false
      current.remoteArchive = undefined
      reportAgentStopFailure(
        sessionId,
        ws,
        current,
        new Error(current.remoteArchiveError ?? 'Remote Agent stop could not be confirmed'),
      )
      scheduleAgentStopFinalizationRetry(sessionId, current)
      return false
    }

    if (current.taskType === 'remote_agent') {
      current.localStopConfirmed = true
    }

    const cliMsg = {
      type: 'system',
      subtype: 'task_notification',
      task_id: current.taskId,
      tool_use_id: current.toolUseId,
      task_type: current.taskType,
      ...(current.description ? { description: current.description } : {}),
      status: 'stopped',
      summary: current.description
        ? `${current.description} stopped`
        : 'Background Agent stopped',
      timestamp: new Date().toISOString(),
    }

    let persisted = false
    for (let attempt = 0; attempt < AUTHORITATIVE_STOP_PERSIST_ATTEMPTS; attempt++) {
      if (
        sessionClearInProgress.has(sessionId) ||
        activeAgentTasks.get(sessionId)?.get(current.taskId) !== current
      ) {
        current.bookendPending = false
        return false
      }
      const persistence = persistCliTaskNotification(sessionId, cliMsg, {
        propagateFailure: true,
        timeoutMs: AUTHORITATIVE_STOP_PERSIST_TIMEOUT_MS,
      })
      if (!persistence) {
        persisted = true
        break
      }
      try {
        await persistence
        persisted = true
        break
      } catch {
        // The persistence cache drops rejected writes, so the next bounded
        // attempt performs a real retry rather than awaiting the same promise.
      }
    }

    if (activeAgentTasks.get(sessionId)?.get(current.taskId) !== current) return false
    if (!persisted) {
      current.bookendPending = false
      current.stopRequested = false
      reportAgentStopFailure(
        sessionId,
        ws,
        current,
        new Error('Agent stopped, but its terminal state could not be saved'),
      )
      scheduleAgentStopFinalizationRetry(sessionId, current)
      return false
    }

    current.stopFailureMessage = undefined
    markTaskAuthoritativelyStopped(sessionId, current.taskId)
    untrackCliBackgroundTask(sessionId, current.taskId)
    forwardCliMessageToSessionClients(sessionId, cliMsg)
    scheduleDisconnectedSessionCleanupIfIdle(sessionId)
    return true
  })().catch((error): boolean => {
    if (activeAgentTasks.get(sessionId)?.get(current.taskId) !== current) return false
    current.bookendPending = false
    current.stopRequested = false
    reportAgentStopFailure(sessionId, ws, current, error)
    scheduleAgentStopFinalizationRetry(sessionId, current)
    return false
  })

  current.finalization = finalization
  void finalization.then(() => {
    if (current.finalization === finalization) current.finalization = undefined
  })
  return finalization
}

function resumeAgentFinalizationAfterFailedClear(
  sessionId: string,
  tasks: ActiveAgentTaskState[],
): void {
  const pendingFinalizations = tasks.flatMap((task) =>
    task.finalization ? [task.finalization] : [])
  void Promise.allSettled(pendingFinalizations).then(() => {
    for (const task of tasks) {
      const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
      if (current !== task) continue
      clearAgentStopFinalizationRetry(current)
      current.stopIntent = true
      current.stopRequested = true
      current.localStopConfirmed = true
      current.bookendPending = false
      current.stopFailureMessage = undefined
      void emitAuthoritativeAgentStopped(sessionId, current)
    }
  })
}

function emitAuthoritativeStoppedForActiveAgents(sessionId: string): Promise<boolean[]> {
  const tasks = [...(activeAgentTasks.get(sessionId)?.values() ?? [])]
  return Promise.all(tasks.map((task) => {
    task.stopIntent = true
    task.stopRequested = true
    task.localStopConfirmed = true
    return emitAuthoritativeAgentStopped(sessionId, task)
  }))
}

function emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId: string): Promise<void[]> {
  const tasks = [...(activeNonAgentTasks.get(sessionId)?.values() ?? [])]
  return Promise.all(tasks.map(async (task) => {
    if (activeNonAgentTasks.get(sessionId)?.get(task.taskId) !== task) return
    // Killing the shared CLI also terminates Bash/Dream/workflow work. Claim
    // each task before awaiting persistence so concurrent force-stop paths
    // cannot publish duplicate terminal bookends.
    markTaskAuthoritativelyStopped(sessionId, task.taskId)
    untrackCliBackgroundTask(sessionId, task.taskId)
    const cliMsg = {
      type: 'system',
      subtype: 'task_notification',
      task_id: task.taskId,
      tool_use_id: task.toolUseId,
      ...(task.taskType ? { task_type: task.taskType } : {}),
      ...(task.description ? { description: task.description } : {}),
      status: 'stopped',
      summary: `${task.description ?? task.taskId} stopped because the runtime exited`,
      timestamp: new Date().toISOString(),
    }
    await (persistCliTaskNotification(sessionId, cliMsg) ?? Promise.resolve())
    forwardCliMessageToSessionClients(sessionId, cliMsg)
  }))
}

async function stopAgentsForSessionClear(
  sessionId: string,
  tasks: ActiveAgentTaskState[],
): Promise<boolean[]> {
  return Promise.all(tasks.map(async (task) => {
    if (task.taskType === 'local_agent') return true
    if (!task.remoteSessionId) {
      console.warn(
        `[WS] Cannot archive remote Agent ${task.taskId} for ${sessionId}: Remote session id is missing`,
      )
      return false
    }

    for (let attempt = 0; attempt <= AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS.length; attempt++) {
      const archived = await ensureRemoteAgentArchive(sessionId, task)
      if (archived) return true

      task.remoteArchive = undefined
      const retryDelayMs = AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS[attempt]
      if (retryDelayMs === undefined) break
      await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs))
    }
    return false
  }))
}


function closeStoppedAgentsAfterRuntimeExit(sessionId: string, cliMsg: any): void {
  if (
    cliMsg?.type === 'result' &&
    cliMsg.is_error &&
    agentStopRequestedSessions.has(sessionId) &&
    !conversationService.hasSession(sessionId)
  ) {
    runtimeExitStoppedSessions.add(sessionId)
    void emitAuthoritativeStoppedForActiveAgents(sessionId)
    void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
  }
}

// ============================================================================
// Title generation
// ============================================================================

type TitleGenerationPhase = 'user-message' | 'turn-complete'

function triggerTitleGeneration(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  phase: TitleGenerationPhase,
  completedTurnCount?: number,
): void {
  const state = sessionTitleState.get(sessionId)
  if (!state || state.hasCustomTitle || state.hasExistingTranscript) return

  const count = phase === 'turn-complete'
    ? completedTurnCount ?? state.userMessageCount
    : state.userMessageCount

  if (phase === 'user-message') {
    if (count !== 1) return
    const key = 'placeholder:1'
    if (state.startedGenerationKeys.has(key)) return
    state.startedGenerationKeys.add(key)

    const runtimeProviderId = runtimeOverrides.get(sessionId)?.providerId
    const generationSeq = ++state.generationSeq

    void (async () => {
      try {
        const text = state.firstUserMessage
        const placeholder = deriveTitle(text)
        if (placeholder) {
          const saved = await saveAiTitle(sessionId, placeholder)
          if (!saved) {
            state.hasCustomTitle = true
            return
          }
          sendSessionTitleUpdated(ws, sessionId, placeholder)
        }

        const responseLanguage = await getResponseLanguageSetting()
        const titleLanguagePreference = resolveTitleLanguagePreference(
          state.firstUserMessage,
          responseLanguage,
        )
        const aiTitle = await generateTitle(
          text,
          runtimeProviderId,
          titleLanguagePreference,
        )
        if (generationSeq !== state.generationSeq) return
        if (aiTitle) {
          const saved = await saveAiTitle(sessionId, aiTitle)
          if (!saved) {
            state.hasCustomTitle = true
            return
          }
          sendSessionTitleUpdated(ws, sessionId, aiTitle)
        }
      } catch (err) {
        console.error(`[Title] Failed to initialize title for ${sessionId}:`, err)
      }
    })()
    return
  }

  // Generate polished titles after assistant output completes on turn 1 and 3.
  if (count !== 1 && count !== 3) return
  const key = `complete:${count}`
  if (state.startedGenerationKeys.has(key)) return
  state.startedGenerationKeys.add(key)

  const text = buildConversationTitleInput(state.completedTurns)
  const runtimeProviderId = runtimeOverrides.get(sessionId)?.providerId
  const generationSeq = ++state.generationSeq

  void (async () => {
    try {
      const responseLanguage = await getResponseLanguageSetting()
      const titleLanguagePreference = resolveTitleLanguagePreference(
        state.firstUserMessage,
        responseLanguage,
      )
      const aiTitle = await generateTitle(
        text,
        runtimeProviderId,
        titleLanguagePreference,
      )
      if (generationSeq !== state.generationSeq) return
      if (aiTitle) {
        const saved = await saveAiTitle(sessionId, aiTitle)
        if (!saved) {
          state.hasCustomTitle = true
          return
        }
        sendSessionTitleUpdated(ws, sessionId, aiTitle)
      }
    } catch (err) {
      console.error(`[Title] Failed to generate title for ${sessionId}:`, err)
    }
  })()
}

async function getResponseLanguageSetting(): Promise<string | undefined> {
  const userSettings = await settingsService.getUserSettings().catch(() => ({}))
  return typeof userSettings.language === 'string'
    ? userSettings.language
    : undefined
}

function sendSessionTitleUpdated(
  fallbackWs: ServerWebSocket<WebSocketData>,
  sessionId: string,
  title: string,
): void {
  const payload: ServerMessage = { type: 'session_title_updated', sessionId, title }
  const clients = activeSessions.get(sessionId)
  if (!clients?.size) {
    sendMessage(fallbackWs, payload)
    return
  }
  for (const client of clients) {
    sendMessage(client, payload)
  }
}

function bindTitleSessionOutput(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  activeTurn: ActiveUserTurnState,
  shouldProcess: () => boolean,
): () => void {
  const callback = (cliMsg: any) => {
    const interruptedResult = consumeInterruptedTurnResult(sessionId, cliMsg)
    acknowledgeActiveTurnReplay(sessionId, cliMsg)
    if (
      activeUserTurns.get(sessionId) !== activeTurn ||
      activeTurn.cancelled
    ) {
      if (cliMsg?.type === 'result') {
        const stillOwnsTurn = activeUserTurns.get(sessionId) === activeTurn
        if (
          !stillOwnsTurn ||
          !interruptedResult ||
          !pendingInterruptedTurnResults.has(sessionId)
        ) {
          conversationService.removeOutputCallback(sessionId, callback)
        }
      }
      return
    }
    if (activeTurn.replacementAfterStop || interruptedResult) return
    if (!shouldProcess() && !(cliMsg?.type === 'result' && cliMsg?.is_error)) {
      return
    }

    appendAssistantTextForTitle(sessionId, cliMsg)

    if (cliMsg?.type === 'result') {
      conversationService.removeOutputCallback(sessionId, callback)
      const completedTurnCount = completeActiveTitleTurn(sessionId)
      if (!cliMsg.is_error) {
        triggerTitleGeneration(ws, sessionId, 'turn-complete', completedTurnCount ?? undefined)
      }
    }
  }

  conversationService.onOutput(sessionId, callback)
  return () => conversationService.removeOutputCallback(sessionId, callback)
}

function appendAssistantTextForTitle(sessionId: string, cliMsg: any): void {
  const activeTurn = sessionTitleState.get(sessionId)?.activeTurn
  if (!activeTurn) return

  const streamText = extractAssistantStreamTextForTitle(cliMsg)
  if (streamText) {
    activeTurn.assistantText = `${activeTurn.assistantText ?? ''}${streamText}`
    return
  }

  const assistantText = extractAssistantMessageTextForTitle(cliMsg)
  if (assistantText) {
    activeTurn.assistantText = activeTurn.assistantText
      ? `${activeTurn.assistantText}
${assistantText}`
      : assistantText
    return
  }

  if (
    cliMsg?.type === 'result' &&
    !cliMsg.is_error &&
    !activeTurn.assistantText &&
    typeof cliMsg.result === 'string'
  ) {
    activeTurn.assistantText = cliMsg.result
  }
}



function completeActiveTitleTurn(sessionId: string): number | null {
  const state = sessionTitleState.get(sessionId)
  const activeTurn = state?.activeTurn
  if (!state || !activeTurn) return null

  state.completedTurns.push({
    userText: activeTurn.userText,
    assistantText: activeTurn.assistantText?.trim(),
  })
  state.activeTurn = undefined
  return activeTurn.count
}

function discardActiveTitleTurn(sessionId: string, count: number | null): void {
  if (count === null) return
  const state = sessionTitleState.get(sessionId)
  if (state?.activeTurn?.count === count) {
    state.activeTurn = undefined
  }
}

// ============================================================================
// CLI message translation
// ============================================================================


/** Per-session state for correlating raw stream events with buffered messages. */

const sessionStreamStates = new Map<string, SessionStreamState>()

function getStreamState(sessionId: string): SessionStreamState {
  let state = sessionStreamStates.get(sessionId)
  if (!state) {
    state = {
      streamedAssistantMessageIds: new Set(),
      unidentifiedStreamScopes: new Set(),
      activeMessageIdsByScope: new Map(),
      activeBlockScopesByIndex: new Map(),
      activeBlockTypes: new Map(),
      activeToolBlocks: new Map(),
      pendingLocalCommand: undefined,
      pendingToolBlocks: new Map(),
      toolParentUseIds: new Map(),
      lastApiError: undefined,
    }
    sessionStreamStates.set(sessionId, state)
  }
  return state
}













/** Clean up stream state when session disconnects */
function cleanupStreamState(sessionId: string) {
  sessionStreamStates.delete(sessionId)
}

function cleanupSessionRuntimeState(
  sessionId: string,
  options?: { preserveRetryableAgentStops?: boolean },
) {
  cancelPendingComputerUsePlan(sessionId, 'cancelled')
  cancelSessionDisconnectWatcher(sessionId)
  clearAgentRuntimeState(sessionId, {
    preserveRetryableStops: options?.preserveRetryableAgentStops,
  })
  cleanupStreamState(sessionId)
  sessionSlashCommands.delete(sessionId)
  sessionTitleState.delete(sessionId)
  runtimeOverrides.delete(sessionId)
  activeUserTurns.delete(sessionId)
  activeCliRuns.delete(sessionId)
  sessionStopRequested.delete(sessionId)
  pendingInterruptedTurnResults.delete(sessionId)
  terminalSessionChatStates.delete(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
  deferredRuntimeRestarts.delete(sessionId)
  deferredPermissionModes.delete(sessionId)
  sessionStartupPromises.delete(sessionId)
  lastResolvedStartupWorkDirs.delete(sessionId)
  taskNotificationPersistence.delete(sessionId)
  clearPrewarmState(sessionId)
}

function getPrewarmIdleTimeoutMs(): number {
  const raw = process.env.CC_HAHA_PREWARM_IDLE_TIMEOUT_MS
  if (!raw) return DEFAULT_PREWARM_IDLE_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_PREWARM_IDLE_TIMEOUT_MS
}

function clearPrewarmState(sessionId: string) {
  prewarmPendingSessions.delete(sessionId)
  prewarmedSessions.delete(sessionId)
  const timer = prewarmIdleTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    prewarmIdleTimers.delete(sessionId)
  }
}

function markPrewarmed(sessionId: string) {
  prewarmedSessions.add(sessionId)
  const timeoutMs = getPrewarmIdleTimeoutMs()
  if (timeoutMs === 0) return

  const existingTimer = prewarmIdleTimers.get(sessionId)
  if (existingTimer) clearTimeout(existingTimer)

  const timer = setTimeout(() => {
    prewarmIdleTimers.delete(sessionId)
    if (!prewarmedSessions.has(sessionId)) return
    const turnActive = hasPendingOrActiveUserTurn(sessionId)
    const hasClients = hasActiveClients(sessionId)
    // Safety guard: never kill a session that has a registered user turn or
    // connected clients. The turn-registered check (not messageSent) covers the
    // CLI-startup window, so a turn racing through startup is protected even if
    // the client has briefly disconnected. The prewarm idle timer is only meant
    // to reclaim truly idle prewarmed sessions — not to interrupt a conversation.
    if (turnActive || hasClients) {
      prewarmedSessions.delete(sessionId)
      return
    }
    console.log(`[WS] Prewarmed session ${sessionId} idle for ${timeoutMs}ms, stopping CLI subprocess`)
    conversationService.stopSession(sessionId)
    prewarmedSessions.delete(sessionId)
  }, timeoutMs)
  prewarmIdleTimers.set(sessionId, timer)
}

function cacheSessionInitMetadata(sessionId: string, cliMsg: any) {
  if (cliMsg?.type !== 'system' || cliMsg.subtype !== 'init') return
  if (typeof cliMsg.cwd === 'string' && cliMsg.cwd.trim()) {
    conversationService.updateSessionWorkDir(sessionId, cliMsg.cwd)
    void (async () => {
      await sessionService.appendSessionMetadata(sessionId, {
        workDir: cliMsg.cwd,
      })
      await sessionService.deletePlaceholderSessionFiles(sessionId, cliMsg.cwd)
    })()
  }
  if (cliMsg.slash_commands && Array.isArray(cliMsg.slash_commands)) {
    updateSessionSlashCommands(sessionId, cliMsg.slash_commands, { notifyClient: false })
  }
}




function isDuplicateOfLastApiError(
  lastApiError: SessionStreamState['lastApiError'],
  resultMessage: string,
): boolean {
  if (!lastApiError?.message) return false
  if (resultMessage === lastApiError.message) return true
  return (
    resultMessage.includes(lastApiError.message) &&
    /CLI (?:process exited unexpectedly|exited during startup)/i.test(resultMessage)
  )
}


function bindPrewarmMetadataCapture(sessionId: string) {
  for (const msg of conversationService.getRecentSdkMessages(sessionId)) {
    cacheSessionInitMetadata(sessionId, msg)
  }
  if (!conversationService.hasSession(sessionId)) return

  conversationService.clearOutputCallbacks(sessionId)
  conversationService.onOutput(sessionId, (cliMsg) => {
    cacheSessionInitMetadata(sessionId, cliMsg)
  })
}

async function resolveSessionWorkDir(sessionId: string, fallback = os.homedir()): Promise<string> {
  let workDir = fallback
  try {
    const resolved = await sessionService.getSessionWorkDir(sessionId)
    if (resolved) workDir = resolved
    console.log(
      `[WS] resolveSessionWorkDir: sessionId=${sessionId}, resolved workDir=${JSON.stringify(
        resolved,
      )}, will spawn CLI with workDir=${workDir}`,
    )
  } catch (resolveErr) {
    console.warn(
      `[WS] resolveSessionWorkDir: failed to resolve workDir for ${sessionId}, using fallback=${workDir}: ${
        resolveErr instanceof Error ? resolveErr.message : String(resolveErr)
      }`,
    )
  }
  return workDir
}

async function ensureCliSessionStarted(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  reason: 'user_message' | 'prewarm_session',
): Promise<void> {
  const pendingStartup = sessionStartupPromises.get(sessionId)
  if (pendingStartup) {
    await pendingStartup
    return
  }

  if (conversationService.hasSession(sessionId)) return

  const startup = enqueueRuntimeTransition(sessionId, async () => {
    if (conversationService.hasSession(sessionId)) return
    const workDir = await resolveSessionWorkDir(sessionId)
    lastResolvedStartupWorkDirs.set(sessionId, workDir)
    const runtimeSettings = await getRuntimeSettings(sessionId)
    const startupSettings = reason === 'prewarm_session' || sessionStopRequested.has(sessionId)
      ? { ...runtimeSettings, resumeInterruptedTurn: false }
      : runtimeSettings
    const sdkUrl = buildSdkWebSocketUrl(ws, sessionId)
    await sendRepositoryStartupStatus(ws, sessionId, reason)
    void diagnosticsService.recordEvent({ type: 'session_cli_start', summary: reason === 'prewarm_session' ? '打开会话后预热 CLI（尚未发送消息）' : '发送消息后启动 CLI', sessionId, details: { reason } })
    console.log(`[WS] Starting CLI for ${sessionId} due to ${reason}`)
    await conversationService.startSession(sessionId, workDir, sdkUrl, startupSettings)
    // Remember the configuration that actually started. A restored session may
    // have no in-memory override yet; re-sending that same selection during its
    // first turn must not schedule a redundant restart and postpone its ACK.
    if (!runtimeOverrides.has(sessionId) && startupSettings.model) {
      runtimeOverrides.set(sessionId, {
        providerId: startupSettings.providerId ?? null,
        modelId: startupSettings.model,
        ...(startupSettings.effort ? { effort: startupSettings.effort } : {}),
      })
    }
    runtimeExitStoppedSessions.delete(sessionId)
  })

  sessionStartupPromises.set(sessionId, startup)
  try {
    await startup
  } finally {
    if (sessionStartupPromises.get(sessionId) === startup) {
      sessionStartupPromises.delete(sessionId)
    }
  }
}

export function translateCliMessage(cliMsg: any, sessionId: string): ServerMessage[] {
  const streamState = getStreamState(sessionId)
  switch (cliMsg.type) {
    case 'assistant': {
      if (cliMsg.error || cliMsg.isApiErrorMessage) {
        // If the user requested stop, suppress API errors caused by the
        // stream being interrupted (e.g. "Stream ended without receiving
        // any events"). The result message handler also checks this flag,
        // but the assistant error arrives first and would leak to the UI.
        if (sessionStopRequested.has(sessionId)) {
          return []
        }
        const message = extractAssistantText(cliMsg) || cliMsg.error || 'Unknown API error'
        const fallbackCode = typeof cliMsg.error === 'string' ? cliMsg.error : 'API_ERROR'
        const code = classifyRuntimeErrorCode(message, fallbackCode)
        streamState.lastApiError = { message, code }
        return [{
          type: 'error',
          message,
          code,
          ...(typeof cliMsg.businessErrorCode === 'string'
            ? { businessErrorCode: cliMsg.businessErrorCode }
            : {}),
        }]
      }

      // Raw stream events and the buffered assistant carry the same message ID.
      // Deduplicate that exact API message rather than the whole session or
      // parent Agent lifetime, where unrelated subagent progress can interleave.
      if (cliMsg.message?.content && Array.isArray(cliMsg.message.content)) {
        const messages: ServerMessage[] = []
        const parentToolUseId = cliParentToolUseId(cliMsg)
        const streamScope = cliStreamScope(cliMsg)
        const messageId = typeof cliMsg.message.id === 'string'
          ? cliMsg.message.id
          : undefined
        const receivedMatchingStream = messageId
          ? streamState.streamedAssistantMessageIds.has(messageId)
          : streamState.unidentifiedStreamScopes.delete(streamScope)
        if (messageId) streamState.unidentifiedStreamScopes.delete(streamScope)
        if (
          messageId &&
          streamState.activeMessageIdsByScope.get(streamScope) === messageId
        ) {
          streamState.activeMessageIdsByScope.delete(streamScope)
        }

        for (const block of cliMsg.message.content) {
          if (receivedMatchingStream) {
            // Stream events handled most blocks — but any tool_use whose
            // input JSON failed to parse in content_block_stop was deferred.
            // Emit those now with the complete input from the assistant message.
            const pendingKey = block.type === 'tool_use'
              ? pendingToolBlockKey(parentToolUseId, block.id)
              : undefined
            if (pendingKey && streamState.pendingToolBlocks.has(pendingKey)) {
              const pending = streamState.pendingToolBlocks.get(pendingKey)!
              streamState.pendingToolBlocks.delete(pendingKey)
              rememberToolParentUseId(streamState, block.id, pending.parentToolUseId)
              messages.push({
                type: 'tool_use_complete',
                toolName: pending.toolName || block.name,
                toolUseId: scopedToolUseId(pending.parentToolUseId, block.id),
                ...(pending.parentToolUseId ? { originalToolUseId: block.id } : {}),
                input: block.input,
                parentToolUseId: pending.parentToolUseId,
              })
            }
          } else if (block.type === 'tool_use') {
            rememberToolParentUseId(streamState, block.id, parentToolUseId)
            messages.push({
              type: 'tool_use_complete',
              toolName: block.name,
              toolUseId: scopedToolUseId(parentToolUseId, block.id),
              ...(parentToolUseId ? { originalToolUseId: block.id } : {}),
              input: block.input,
              parentToolUseId,
            })
          } else if (!parentToolUseId && block.type === 'thinking' && block.thinking) {
            messages.push({ type: 'thinking', text: block.thinking, complete: true })
          } else if (!parentToolUseId && block.type === 'text' && block.text) {
            messages.push({ type: 'content_start', blockType: 'text' })
            messages.push({ type: 'content_delta', text: block.text })
          }
        }

        return messages
      }
      return []
    }

    case 'user': {
      // Bug #1: 处理 tool_result 消息
      // CLI 发送 type:'user' 消息，其中 content 包含 tool_result 块
      const messages: ServerMessage[] = []

      if (isCompactSummaryMessageContent(cliMsg.message?.content)) {
        messages.push({
          type: 'system_notification',
          subtype: 'compact_summary',
          message: cliMsg.message.content,
          data: {
            isSynthetic: cliMsg.isSynthetic,
          },
        })
      }

      const localCommandOutput = extractLocalCommandOutput(
        cliMsg.message?.content,
      )
      if (localCommandOutput) {
        const pendingLocalCommand = streamState.pendingLocalCommand
        streamState.pendingLocalCommand = undefined
        if (!isCompactLocalCommandOutput(localCommandOutput)) {
          const goalEvent = extractGoalEvent(
            localCommandOutput,
            pendingLocalCommand,
          )
          if (goalEvent) {
            messages.push({
              type: 'system_notification',
              subtype: 'goal_event',
              message: goalEvent.message,
              data: goalEvent,
            })
          } else {
            messages.push({ type: 'content_start', blockType: 'text' })
            messages.push({ type: 'content_delta', text: localCommandOutput })
          }
        }
      }

      if (cliMsg.message?.content && Array.isArray(cliMsg.message.content)) {
        for (const block of cliMsg.message.content) {
          if (block.type === 'tool_result') {
            const directParentToolUseId = cliParentToolUseId(cliMsg)
            const parentToolUseId = directParentToolUseId ??
              consumeToolParentUseId(streamState, block.tool_use_id)
            forgetToolParentUseId(
              streamState,
              block.tool_use_id,
              directParentToolUseId,
            )
            messages.push({
              type: 'tool_result',
              toolUseId: scopedToolUseId(parentToolUseId, block.tool_use_id),
              ...(parentToolUseId ? { originalToolUseId: block.tool_use_id } : {}),
              content: normalizeAskUserQuestionToolResult(block.content, cliMsg.toolUseResult),
              isError: !!block.is_error,
              parentToolUseId,
            })
          }
        }
      }

      const replayText = extractReplayUserText(cliMsg)
      if (replayText) {
        const replayUuid =
          typeof cliMsg.uuid === 'string' && cliMsg.uuid.trim()
            ? cliMsg.uuid
            : undefined
        messages.push({
          type: 'user_message_replay',
          content: replayText,
          ...(replayUuid ? { messageUuid: replayUuid } : {}),
        })
      }

      return messages
    }

    case 'stream_event': {
      const event = cliMsg.event
      if (!event) return []

      switch (event.type) {
        case 'message_start': {
          const scope = cliStreamScope(cliMsg)
          const messageId = typeof event.message?.id === 'string'
            ? event.message.id
            : undefined
          if (messageId) {
            streamState.streamedAssistantMessageIds.add(messageId)
            streamState.activeMessageIdsByScope.set(scope, messageId)
            streamState.unidentifiedStreamScopes.delete(scope)
          } else {
            streamState.unidentifiedStreamScopes.add(scope)
          }
          return [{ type: 'status', state: 'thinking', attemptStart: true }]
        }

        case 'content_block_start': {
          const contentBlock = event.content_block
          if (!contentBlock) return []

          const scope = cliStreamScope(cliMsg)
          if (!streamState.activeMessageIdsByScope.has(scope)) {
            streamState.unidentifiedStreamScopes.add(scope)
          }
          const index = event.index ?? 0
          const blockKey = streamBlockKey(scope, index)
          rememberActiveBlockScope(streamState, index, scope)

          if (contentBlock.type === 'tool_use') {
            const parentToolUseId = cliParentToolUseId(cliMsg) ?? (
              scope === ROOT_STREAM_SCOPE ? undefined : scope
            )
            streamState.activeBlockTypes.set(blockKey, 'tool_use')
            // Track tool info so content_block_stop can emit complete data
            streamState.activeToolBlocks.set(blockKey, {
              toolName: contentBlock.name || '',
              toolUseId: contentBlock.id || '',
              inputJson: '',
              parentToolUseId,
            })
            return [{
              type: 'content_start',
              blockType: 'tool_use',
              toolName: contentBlock.name,
              toolUseId: scopedToolUseId(parentToolUseId, contentBlock.id || ''),
              ...(parentToolUseId ? { originalToolUseId: contentBlock.id } : {}),
              parentToolUseId,
            }]
          }

          if (contentBlock.type === 'thinking' || contentBlock.type === 'redacted_thinking') {
            streamState.activeBlockTypes.set(blockKey, 'thinking')
            return [{ type: 'status', state: 'thinking', verb: 'Thinking' }]
          }

          streamState.activeBlockTypes.set(blockKey, 'text')
          return [{ type: 'content_start', blockType: 'text' }]
        }

        case 'content_block_delta': {
          const delta = event.delta
          if (!delta) return []

          if (delta.type === 'text_delta' && delta.text) {
            return [{ type: 'content_delta', text: delta.text }]
          }
          if (delta.type === 'input_json_delta' && delta.partial_json) {
            // Accumulate tool input JSON
            const index = event.index ?? 0
            const activeBlock = resolveActiveBlockKey(streamState, cliMsg, index)
            const toolBlock = activeBlock
              ? streamState.activeToolBlocks.get(activeBlock.key)
              : undefined
            if (!toolBlock) return []
            toolBlock.inputJson += delta.partial_json
            return [{ type: 'content_delta', toolInput: delta.partial_json }]
          }
          if (delta.type === 'thinking_delta' && delta.thinking) {
            return [{ type: 'thinking', text: delta.thinking }]
          }
          return []
        }

        case 'content_block_stop': {
          const index = event.index ?? 0
          const activeBlock = resolveActiveBlockKey(streamState, cliMsg, index)
          if (!activeBlock) return []
          const blockType = streamState.activeBlockTypes.get(activeBlock.key)
          streamState.activeBlockTypes.delete(activeBlock.key)
          forgetActiveBlockScope(streamState, index, activeBlock.scope)

          if (blockType === 'tool_use') {
            const toolBlock = streamState.activeToolBlocks.get(activeBlock.key)
            streamState.activeToolBlocks.delete(activeBlock.key)
            if (toolBlock) {
              const parentToolUseId =
                cliParentToolUseId(cliMsg) ?? toolBlock.parentToolUseId
              let parsedInput = null
              try { parsedInput = JSON.parse(toolBlock.inputJson) } catch {}

              if (parsedInput !== null) {
                rememberToolParentUseId(streamState, toolBlock.toolUseId, parentToolUseId)
                return [{
                  type: 'tool_use_complete',
                  toolName: toolBlock.toolName,
                  toolUseId: scopedToolUseId(parentToolUseId, toolBlock.toolUseId),
                  ...(parentToolUseId ? { originalToolUseId: toolBlock.toolUseId } : {}),
                  input: parsedInput,
                  parentToolUseId,
                }]
              }

              // JSON parse failed — defer to the assistant message which
              // carries the complete, already-parsed tool input. This is the
              // normal streaming partial-input case, not a fault: keep it at
              // debug so it doesn't surface as a diagnostics warning.
              console.debug(
                `[WS] Tool input JSON parse failed for ${toolBlock.toolName} (${toolBlock.toolUseId}), deferring to assistant message`,
              )
              streamState.pendingToolBlocks.set(
                pendingToolBlockKey(parentToolUseId, toolBlock.toolUseId),
                {
                  toolName: toolBlock.toolName,
                  toolUseId: toolBlock.toolUseId,
                  parentToolUseId,
                },
              )
            }
          }
          return []
        }

        case 'message_stop': {
          // message_stop is handled by the 'result' message
          return []
        }

        case 'message_delta': {
          // message_delta may contain stop_reason or usage updates
          return []
        }

        default:
          return []
      }
    }

    case 'control_request': {
      // 权限请求 — CLI 需要用户授权才能执行工具
      if (cliMsg.request?.subtype === 'can_use_tool') {
        return [{
          type: 'permission_request',
          requestId: cliMsg.request_id,
          toolName: cliMsg.request.tool_name || 'Unknown',
          toolUseId:
            typeof cliMsg.request.tool_use_id === 'string'
              ? cliMsg.request.tool_use_id
              : undefined,
          input: cliMsg.request.input || {},
          description: cliMsg.request.description,
        }]
      }
      return []
    }

    case 'control_cancel_request':
      return typeof cliMsg.request_id === 'string'
        ? [{
            type: 'permission_resolved',
            requestId: cliMsg.request_id,
            permissionType: 'tool',
          }]
        : []

    case 'control_response': {
      const requestId = typeof cliMsg.response?.request_id === 'string'
        ? cliMsg.response.request_id
        : typeof cliMsg.request_id === 'string'
          ? cliMsg.request_id
          : null
      if (!requestId) return []
      const behavior = cliMsg.response?.response?.behavior
      return [{
        type: 'permission_resolved',
        requestId,
        permissionType: 'tool',
        ...(behavior === 'allow' || behavior === 'deny'
          ? { allowed: behavior === 'allow' }
          : {}),
      }]
    }

    case 'result': {
      // 对话结果（成功或错误）
      const usage = translateCliUsage(cliMsg.usage)
      // Buffered assistant blocks can arrive as a batch after all raw events
      // for one provider message. Keep deduplication active across the entire
      // batch, then clear it only at the terminal result boundary.
      resetCurrentStreamAttempt(streamState)

      if (cliMsg.is_error) {
        // If the user requested stop, this "error" is just the interrupt
        // result — don't show it as an error in the chat UI.
        if (
          interruptedTurnResultMessages.get(cliMsg) === sessionId ||
          sessionStopRequested.has(sessionId)
        ) {
          return [{ type: 'message_complete', usage }]
        }

        const resultMessage =
          (typeof cliMsg.result === 'string' && cliMsg.result) ||
          (Array.isArray(cliMsg.errors) && cliMsg.errors.length > 0
            ? cliMsg.errors.join('\\n')
            : 'Unknown error')
        if (isDuplicateOfLastApiError(streamState.lastApiError, resultMessage)) {
          streamState.lastApiError = undefined
          return [{ type: 'message_complete', usage }]
        }
        // 错误和完成消息都发送
        return [
          {
            type: 'error',
            message: resultMessage,
            code: classifyRuntimeErrorCode(resultMessage, 'CLI_ERROR'),
          },
          { type: 'message_complete', usage },
        ]
      }

      streamState.lastApiError = undefined
      return [{ type: 'message_complete', usage }]
    }

    case 'system': {
      // 区分不同的 system 子类型
      const subtype = cliMsg.subtype
      if (subtype === 'api_retry') {
        const apiRetryMessage = toApiRetryServerMessage(cliMsg)
        return apiRetryMessage ? [apiRetryMessage] : []
      }
      if (subtype === 'streaming_fallback') {
        // The next attempt is a new stream or a full non-streaming response;
        // neither should inherit raw-event dedup/tool JSON from the failed one.
        resetCurrentStreamAttempt(streamState)
        return [toStreamingFallbackServerMessage(cliMsg)]
      }
      if (subtype === 'init') {
        // CLI 初始化完成 — 缓存 slash commands 并发送模型信息
        // NOTE: Do NOT send status:idle here — the CLI init fires while
        // processing the first user message, and sending idle would reset
        // the frontend's streaming state prematurely.
        cacheSessionInitMetadata(sessionId, cliMsg)
        const messages: ServerMessage[] = [
          // Send model info as a system notification, not a status change
          { type: 'system_notification', subtype: 'init', message: `Model: ${cliMsg.model || 'unknown'}`, data: { model: cliMsg.model } },
        ]
        // Send slash commands to frontend
        const cmds = sessionSlashCommands.get(sessionId)
        if (cmds && cmds.length > 0) {
          messages.push({
            type: 'system_notification',
            subtype: 'slash_commands',
            data: cmds,
          })
        }
        return messages
      }
      if (subtype === 'memory_saved') {
        return [{
          type: 'system_notification',
          subtype: 'memory_saved',
          message: cliMsg.message,
          data: {
            writtenPaths: Array.isArray(cliMsg.writtenPaths) ? cliMsg.writtenPaths : [],
            teamCount: typeof cliMsg.teamCount === 'number' ? cliMsg.teamCount : undefined,
            verb: typeof cliMsg.verb === 'string' ? cliMsg.verb : undefined,
          },
        }]
      }
      if (subtype === 'status') {
        if (cliMsg.status === 'compacting') {
          return [{
            type: 'status',
            state: 'compacting',
            verb: 'Compacting conversation',
          }]
        }
        // CLI 在权限模式变化时也会 enqueue 一条 status 事件（status:null +
        // permissionMode），用于把恢复后的真实权限（如 ExitPlanMode 退出 plan、
        // Shift+Tab）广播给前端。它带 status:null 但**不是** thinking 信号，
        // 必须在下面的 null→thinking 兜底之前拦截，否则字段会被丢弃，桌面端
        // 选择器就会一直卡在"计划模式"。
        if (isPermissionMode(cliMsg.permissionMode)) {
          return [{ type: 'permission_mode_changed', mode: cliMsg.permissionMode }]
        }
        if (cliMsg.status == null) {
          return [{ type: 'status', state: 'thinking', verb: 'Thinking' }]
        }
        return []
      }
      if (subtype === 'hook_started' || subtype === 'hook_response') {
        // Hook 执行中 — 不转发给前端
        return []
      }
      if (subtype === 'local_command' || subtype === 'local_command_output') {
        const localCommand = extractLocalCommand(cliMsg.content ?? cliMsg.message)
        if (localCommand) {
          streamState.pendingLocalCommand = localCommand
          return []
        }

        const localCommandOutput = extractLocalCommandOutput(
          cliMsg.content ?? cliMsg.message,
          { allowUntagged: subtype === 'local_command_output' },
        )
        if (!localCommandOutput) return []
        const goalEvent = extractGoalEvent(
          localCommandOutput,
          streamState.pendingLocalCommand,
        )
        streamState.pendingLocalCommand = undefined
        if (goalEvent) {
          return [{
            type: 'system_notification',
            subtype: 'goal_event',
            message: goalEvent.message,
            data: goalEvent,
          }]
        }
        return [
          { type: 'content_start', blockType: 'text' },
          { type: 'content_delta', text: localCommandOutput },
        ]
      }
      // Bug #7: 处理 task/team system 消息
      if (subtype === 'task_notification') {
        return [{
          type: 'system_notification',
          subtype: 'task_notification',
          message: cliMsg.message || cliMsg.title,
          data: cliMsg,
        }]
      }
      if (subtype === 'task_started') {
        const notification: ServerMessage = {
          type: 'system_notification',
          subtype: 'task_started',
          message: cliMsg.message || cliMsg.description || 'Task started',
          data: cliMsg,
        }
        // AutoDream is detached maintenance work. Keep it visible in Activity,
        // but do not revive the already-completed foreground turn. A late Agent
        // spawned after Stop is also visible until its stop bookend arrives.
        // The same applies to independent non-Agent task lifecycle after Stop:
        // Activity still needs the event, but chat must remain idle.
        if (
          cliMsg.task_type === 'dream' ||
          sessionStopRequested.has(sessionId) ||
          agentStopRequestedSessions.has(sessionId) ||
          !hasLiveUserTurnForClient(sessionId)
        ) {
          return [notification]
        }
        return [
          notification,
          {
            type: 'status',
            state: 'tool_executing',
            verb: cliMsg.message || cliMsg.description || 'Task started',
          },
        ]
      }
      if (subtype === 'task_progress') {
        const notification: ServerMessage = {
          type: 'system_notification',
          subtype: 'task_progress',
          message: cliMsg.message || cliMsg.summary || cliMsg.description || 'Task in progress',
          data: cliMsg,
        }
        if (!hasLiveUserTurnForClient(sessionId)) return [notification]
        return [
          notification,
          {
            type: 'status',
            state: 'tool_executing',
            verb: cliMsg.message || cliMsg.summary || cliMsg.description || 'Task in progress',
          },
        ]
      }
      if (subtype === 'agent_stream_progress') {
        return [{ type: 'system_notification', subtype, data: cliMsg.progress }]
      }
      if (subtype === 'agent_tool_activity') {
        // Tool activity streamed from a background (async) agent. Re-emit as a
        // normal tool_use_complete / tool_result carrying the parent Agent
        // tool_use_id, so the desktop groups it under the agent card exactly
        // like a synchronous subagent (childToolCallsByParent).
        const activity = cliMsg.activity
        const parentToolUseId =
          typeof cliMsg.tool_use_id === 'string' ? cliMsg.tool_use_id : undefined
        if (activity?.kind === 'tool_use') {
          return [{
            type: 'tool_use_complete',
            toolName: activity.tool_name,
            toolUseId: scopedToolUseId(parentToolUseId, activity.tool_use_id),
            originalToolUseId: activity.tool_use_id,
            input: activity.input,
            parentToolUseId,
          }]
        }
        if (activity?.kind === 'tool_result') {
          return [{
            type: 'tool_result',
            toolUseId: scopedToolUseId(parentToolUseId, activity.tool_use_id),
            originalToolUseId: activity.tool_use_id,
            content: activity.content,
            isError: activity.is_error === true,
            parentToolUseId,
          }]
        }
        return []
      }
      if (subtype === 'session_state_changed') {
        return [{
          type: 'system_notification',
          subtype: 'session_state_changed',
          message: cliMsg.message,
          data: cliMsg,
        }]
      }
      if (subtype === 'compact_boundary') {
        if (cliParentToolUseId(cliMsg) || cliMsg.isSidechain === true) return []
        return [{
          type: 'system_notification',
          subtype: 'compact_boundary',
          message: getCompactBoundaryMessage(cliMsg),
          data: { ...(cliMsg.compact_metadata ?? cliMsg), boundaryId: cliMsg.uuid },
        }]
      }
      // 其他 system 消息
      return []
    }

    default:
      // 未知类型 — 调试输出但不转发
      console.log(`[WS] Unknown CLI message type: ${cliMsg.type}`, JSON.stringify(cliMsg).substring(0, 200))
      return []
  }
}

// ============================================================================
// Helpers
// ============================================================================








function sendMessage(ws: ServerWebSocket<WebSocketData>, message: ServerMessage) {
  const outgoing = toOutgoingServerMessage(ws, message)
  if (!outgoing) return
  const barrier = connectionSnapshotBarriers.get(ws)
  if (barrier) {
    barrier.queuedMessages.push(outgoing)
    if (barrier.queuedMessages.length >= MAX_CONNECTION_SNAPSHOT_QUEUED_MESSAGES) {
      finalizeConnectionSnapshot(ws, ws.data.sessionId, barrier.token, [], false)
    }
    return
  }
  sendOutgoingMessageImmediately(ws, outgoing)
}

function sendMessageImmediately(
  ws: ServerWebSocket<WebSocketData>,
  message: ServerMessage,
): void {
  const outgoing = toOutgoingServerMessage(ws, message)
  if (outgoing) sendOutgoingMessageImmediately(ws, outgoing)
}

function toOutgoingServerMessage(
  ws: ServerWebSocket<WebSocketData>,
  message: ServerMessage,
): ServerMessage | null {
  return ws.data.clientKind === 'pet' ? toPetServerMessage(message) : message
}

function sendOutgoingMessageImmediately(
  ws: ServerWebSocket<WebSocketData>,
  outgoing: ServerMessage,
): void {
  ws.send(JSON.stringify(outgoing))
}

function installConnectionSnapshotBarrier(
  ws: ServerWebSocket<WebSocketData>,
): void {
  const barrier: ConnectionSnapshotBarrier = {
    token: Symbol('connection-snapshot'),
    queuedMessages: [],
  }
  connectionSnapshotBarriers.set(ws, barrier)
}

async function hydrateConnectionSnapshot(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
): Promise<void> {
  const token = connectionSnapshotBarriers.get(ws)?.token
  if (!token) return
  let messages: Awaited<ReturnType<typeof sessionService.getSessionMessagesWithEvidence>>['messages'] = []
  let transcriptEvidenceComplete = false
  try {
    const transcript = await withTimeout(
      sessionService.getSessionMessagesWithEvidence(sessionId),
      USER_DECISION_SNAPSHOT_TIMEOUT_MS,
      `Timed out hydrating user decisions for ${sessionId}`,
    )
    messages = transcript.messages
    transcriptEvidenceComplete = transcript.transcriptEvidenceComplete
  } catch (error) {
    console.warn(
      `[WS] Could not hydrate user decisions for ${sessionId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }

  finalizeConnectionSnapshot(
    ws,
    sessionId,
    token,
    messages,
    transcriptEvidenceComplete,
  )
}

function finalizeConnectionSnapshot(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
  token: symbol,
  messages: Awaited<ReturnType<typeof sessionService.getSessionMessagesWithEvidence>>['messages'],
  transcriptEvidenceComplete: boolean,
): void {
  const barrier = connectionSnapshotBarriers.get(ws)
  if (
    barrier?.token !== token ||
    !activeSessions.get(sessionId)?.has(ws)
  ) {
    return
  }

  const snapshot = sampleFreshPermissionRequestsSnapshot(
    sessionId,
    messages,
    transcriptEvidenceComplete,
  )

  replayPendingPermissionRequests(ws, snapshot.pendingRequests, true)
  replayPendingComputerUsePermissionRequests(ws, snapshot.computerUseRequests, true)
  sendMessageImmediately(ws, buildPermissionRequestsSnapshotMessage(snapshot))

  connectionSnapshotBarriers.delete(ws)
  // Preserve the established reconnect order: startup stop failures belong to
  // the sampled initial state and therefore precede events buffered while the
  // transcript was loading.
  replayAgentStopFailures(ws, sessionId)
  for (const outgoing of barrier.queuedMessages) {
    if (!activeSessions.get(sessionId)?.has(ws)) break
    sendOutgoingMessageImmediately(ws, outgoing)
  }
}

function toUserDecisionSnapshot(input: SessionUserDecisionSnapshot): UserDecisionSnapshot {
  return {
    transcriptEvidenceComplete: input.transcriptEvidenceComplete,
    userDecisionResponseProtocol: USER_DECISION_RESPONSE_PROTOCOL,
    decisions: input.decisions.map((entry) => {
      const { decision } = entry
      return {
        decisionId: decision.decisionId,
        semanticState: decision.semanticState,
        runtimeBinding: decision.runtimeBinding,
        responseCapability: toUserDecisionResponseCapability(
          selectUserDecisionDeliveryCapability(input, decision.decisionId),
        ),
        response: decision.response,
        input: entry.input,
        inputSource: entry.inputSource,
        ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
        conflicted: entry.conflicted,
        ...(entry.description ? { description: entry.description } : {}),
      }
    }),
  }
}

function toUserDecisionResponseCapability(
  capability: ReturnType<typeof selectUserDecisionDeliveryCapability>,
): NonNullable<UserDecisionSnapshot['decisions'][number]['responseCapability']> {
  if (capability.status === 'unavailable') {
    return { status: 'unavailable', code: capability.code }
  }
  return { status: capability.status }
}

function sendError(ws: ServerWebSocket<WebSocketData>, message: string, code: string) {
  sendMessage(ws, { type: 'error', message, code })
}

/**
 * Idle disconnect cleanup delay. A session waiting on a pending permission
 * keeps the long 30-minute window so a transient renderer disconnect does not
 * abort a prompt the user is about to answer. Otherwise we honor the
 * user-configured grace period (issue #764).
 */
function getDisconnectCleanupDelayMs(sessionId: string): number {
  return conversationService.getPendingPermissionRequests(sessionId).length > 0
    ? PENDING_PERMISSION_DISCONNECT_CLEANUP_MS
    : getDisconnectGraceMs()
}

/**
 * Whether a user turn has been registered for this session and not yet settled,
 * INCLUDING the CLI-startup window before messageSent flips true. handleUserMessage
 * registers the turn in its synchronous prefix (activeUserTurns.set), well before
 * the message is actually sent. Checking the registration is not blind to that
 * window, so the prewarm idle timer can neither arm on nor fire against a
 * session a user turn has already claimed — even when a concurrent
 * prewarm_session/user_message flush inverts their ordering.
 */
function hasPendingOrActiveUserTurn(sessionId: string): boolean {
  return activeUserTurns.has(sessionId)
}

function hasLiveUserTurnForClient(sessionId: string): boolean {
  const activeTurn = activeUserTurns.get(sessionId)
  return Boolean(activeTurn && !activeTurn.cancelled)
}

/**
 * Start the idle grace timer for a disconnected, idle session. If no client
 * reconnects before it fires, the CLI subprocess is stopped.
 */
function scheduleDisconnectCleanup(sessionId: string): void {
  cancelPendingComputerUsePlan(sessionId, 'cancelled')
  computerUseApprovalService.cancelSession(sessionId)

  const existing = sessionCleanupTimers.get(sessionId)
  if (existing) clearTimeout(existing)

  const cleanupDelayMs = getDisconnectCleanupDelayMs(sessionId)
  const cleanupTimer = setTimeout(() => {
    sessionCleanupTimers.delete(sessionId)
    if (hasActiveClients(sessionId)) return

    const permissionBoundExpired = conversationService
      .getPendingPermissionRequests(sessionId).length > 0
    if (
      !permissionBoundExpired &&
      hasActiveSessionWork(sessionId)
    ) {
      console.log(`[WS] Session ${sessionId} became active during its idle grace period; keeping CLI alive`)
      watchTurnCompletionForCleanup(sessionId)
      return
    }

    console.log(`[WS] Session ${sessionId} not reconnected after ${cleanupDelayMs}ms, stopping CLI subprocess`)
    conversationService.stopSession(sessionId)
    cleanupSessionRuntimeState(sessionId, { preserveRetryableAgentStops: true })
  }, cleanupDelayMs)
  sessionCleanupTimers.set(sessionId, cleanupTimer)
}

function scheduleDisconnectedSessionCleanupIfIdle(sessionId: string): void {
  if (
    hasActiveClients(sessionId) ||
    hasActiveSessionWork(sessionId)
  ) {
    return
  }

  cancelSessionDisconnectWatcher(sessionId)
  scheduleDisconnectCleanup(sessionId)
  watchTurnCompletionForCleanup(sessionId)
}

/**
 * Keep a session with active foreground/background work alive after the last
 * client leaves, and start the idle grace timer only once all work completes
 * (issue #764). If a client reconnects first, the watcher is torn down.
 */
function watchTurnCompletionForCleanup(sessionId: string): void {
  cancelSessionDisconnectWatcher(sessionId)

  const onComplete = (cliMsg: any) => {
    const cliRunState = trackCliRunState(sessionId, cliMsg)
    const taskLifecycle = trackCliBackgroundTaskLifecycle(sessionId, cliMsg)
    stopLateAgentTaskIfRequested(sessionId, taskLifecycle)
    closeLateNonAgentTaskAfterRuntimeExit(sessionId, taskLifecycle)
    closeStoppedAgentsAfterRuntimeExit(sessionId, cliMsg)
    if (
      (cliRunState === 'running' || taskLifecycle?.running) &&
      !hasActiveClients(sessionId)
    ) {
      // A pending permission uses a hard 30-minute disconnect bound. A late
      // background task may outlive (or never emit) its terminal notification,
      // so it must not turn that bound into an unbounded watcher. Ordinary idle
      // grace timers are still cancelled while observed work is running.
      if (conversationService.getPendingPermissionRequests(sessionId).length === 0) {
        const cleanupTimer = sessionCleanupTimers.get(sessionId)
        if (cleanupTimer) clearTimeout(cleanupTimer)
        sessionCleanupTimers.delete(sessionId)
      }
      return
    }
    if (
      cliMsg?.type === 'control_request' &&
      cliMsg.request?.subtype === 'can_use_tool' &&
      !hasActiveClients(sessionId)
    ) {
      // The permission request may arrive after the renderer disconnected.
      // ConversationService records it before notifying this callback, so the
      // cleanup delay resolves to the bounded pending-permission window.
      scheduleDisconnectCleanup(sessionId)
      return
    }

    const foregroundTurnCompleted = cliMsg?.type === 'result'
    const cliRunCompleted = cliRunState === 'idle'
    const backgroundTaskCompleted = taskLifecycle?.running === false
    if (!foregroundTurnCompleted && !cliRunCompleted && !backgroundTaskCompleted) return
    if (hasActiveCliRun(sessionId)) return
    if (hasActiveBackgroundTasks(sessionId)) return
    if (
      !foregroundTurnCompleted &&
      !cliRunCompleted &&
      hasPendingOrActiveUserTurn(sessionId)
    ) return

    cancelSessionDisconnectWatcher(sessionId)
    // All observed work finished while still disconnected — fall back to the
    // bounded idle timer rather than stopping the CLI immediately.
    if (!hasActiveClients(sessionId)) {
      scheduleDisconnectCleanup(sessionId)
    }
  }

  conversationService.onOutput(sessionId, onComplete)
  sessionDisconnectWatchers.set(sessionId, () => {
    conversationService.removeOutputCallback(sessionId, onComplete)
  })
}

/**
 * Re-arm the disconnect watcher once CLI startup has completed. A client can
 * leave during the startup window, when the user turn is registered but the
 * ConversationService session (and therefore its output callback list) does
 * not exist yet.
 */
function refreshDisconnectedTurnCleanupWatcher(sessionId: string): void {
  if (
    hasActiveClients(sessionId) ||
    !hasActiveSessionWork(sessionId)
  ) return

  const pendingTimer = sessionCleanupTimers.get(sessionId)
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    sessionCleanupTimers.delete(sessionId)
  }
  watchTurnCompletionForCleanup(sessionId)
}

/** Remove any pending active-work completion watcher for a session. */
function cancelSessionDisconnectWatcher(sessionId: string): void {
  const remove = sessionDisconnectWatchers.get(sessionId)
  if (remove) {
    remove()
    sessionDisconnectWatchers.delete(sessionId)
  }
}

function replayPendingPermissionRequests(
  ws: ServerWebSocket<WebSocketData>,
  requests: ReturnType<typeof conversationService.getPendingPermissionRequests>,
  bypassBarrier = false,
): string[] {
  for (const request of requests) {
    const message: ServerMessage = {
      type: 'permission_request',
      requestId: request.requestId,
      toolName: request.toolName,
      ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
      input: request.input,
      ...(request.description ? { description: request.description } : {}),
    }
    if (bypassBarrier) sendMessageImmediately(ws, message)
    else sendMessage(ws, message)
  }
  return requests.map((request) => request.requestId)
}

function replayPendingComputerUsePermissionRequests(
  ws: ServerWebSocket<WebSocketData>,
  requests: ReturnType<typeof computerUseApprovalService.getPendingRequests>,
  bypassBarrier = false,
): string[] {
  for (const request of requests) {
    const message: ServerMessage = {
      type: 'computer_use_permission_request',
      requestId: request.requestId,
      request,
    }
    if (bypassBarrier) sendMessageImmediately(ws, message)
    else sendMessage(ws, message)
  }
  return requests.map((request) => request.requestId)
}

function getDesktopSlashCommand(content: string): ReturnType<typeof parseSlashCommand> {
  const parsed = parseSlashCommand(content.trim())
  if (!parsed || parsed.isMcp) return null
  return parsed
}

function getTitleInputForUserMessage(
  content: string,
  command: ReturnType<typeof parseSlashCommand>,
): string | null {
  if (command?.commandName === 'compact') return null
  if (command?.commandName !== 'goal') return content

  const args = command.args.trim()
  if (!args || args === 'clear') return null
  return args
}

export function createCurrentTurnLocalCommandForwarder(
  command: ReturnType<typeof parseSlashCommand>,
): (cliMsg: any) => boolean {
  let awaitingCurrentTurnLocalCommandOutput = false

  return (cliMsg: any) => {
    if (command && isMatchingCurrentTurnLocalCommand(cliMsg, command)) {
      awaitingCurrentTurnLocalCommandOutput = true
      return true
    }
    if (command?.commandName === 'goal' && isLocalCommandOutputMessage(cliMsg)) {
      const output = extractLocalCommandOutput(
        cliMsg.content ?? cliMsg.message,
        { allowUntagged: cliMsg.subtype === 'local_command_output' },
      )
      if (output && looksLikeGoalCommandOutput(output)) {
        awaitingCurrentTurnLocalCommandOutput = false
        return true
      }
    }
    if (
      awaitingCurrentTurnLocalCommandOutput &&
      isLocalCommandOutputMessage(cliMsg)
    ) {
      awaitingCurrentTurnLocalCommandOutput = false
      return true
    }
    return false
  }
}

function isMatchingCurrentTurnLocalCommand(
  cliMsg: any,
  command: NonNullable<ReturnType<typeof parseSlashCommand>>,
): boolean {
  if (cliMsg?.type !== 'system' || cliMsg?.subtype !== 'local_command') {
    return false
  }
  const localCommand = extractLocalCommand(cliMsg.content ?? cliMsg.message)
  if (!localCommand) return false
  return (
    localCommand.name === command.commandName &&
    localCommand.args.trim() === command.args.trim()
  )
}

function isLocalCommandOutputMessage(cliMsg: any): boolean {
  if (
    cliMsg?.type !== 'system' ||
    (cliMsg?.subtype !== 'local_command' &&
      cliMsg?.subtype !== 'local_command_output')
  ) {
    return false
  }
  return extractLocalCommandOutput(
    cliMsg.content ?? cliMsg.message,
    { allowUntagged: cliMsg.subtype === 'local_command_output' },
  ) !== null
}












function addActiveClient(
  sessionId: string,
  ws: ServerWebSocket<WebSocketData>,
): void {
  let clients = activeSessions.get(sessionId)
  if (!clients) {
    clients = new Set()
    activeSessions.set(sessionId, clients)
  }
  clients.add(ws)
}

function removeActiveClient(
  sessionId: string,
  ws: ServerWebSocket<WebSocketData>,
): boolean {
  const clients = activeSessions.get(sessionId)
  if (!clients?.has(ws)) return false
  clients.delete(ws)
  if (clients.size === 0) {
    activeSessions.delete(sessionId)
  }
  return true
}

function hasActiveClients(sessionId: string): boolean {
  return (activeSessions.get(sessionId)?.size ?? 0) > 0
}

function removeClientOutputCallback(ws: ServerWebSocket<WebSocketData>): void {
  const entry = clientOutputCallbacks.get(ws)
  if (!entry) return
  conversationService.removeOutputCallback(entry.sessionId, entry.callback)
  clientOutputCallbacks.delete(ws)
}


function boundTaskNotificationPersistence(
  persistence: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out saving task notification after ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof timer === 'object') timer.unref?.()

    persistence.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function persistCliTaskNotification(
  sessionId: string,
  cliMsg: any,
  options?: { propagateFailure?: boolean; timeoutMs?: number },
): Promise<void> | null {
  const notification = normalizeCliTaskNotification(cliMsg)
  if (!notification) return null

  let sessionWrites = taskNotificationPersistence.get(sessionId)
  if (!sessionWrites) {
    sessionWrites = new Map()
    taskNotificationPersistence.set(sessionId, sessionWrites)
  }
  const eventKey = typeof cliMsg.uuid === 'string' && cliMsg.uuid
    ? cliMsg.uuid
    : JSON.stringify(notification)
  const existing = sessionWrites.get(eventKey)
  if (existing) return existing

  const persistence = sessionService.appendSessionTaskNotification(sessionId, notification)
  const boundedPersistence = options?.timeoutMs === undefined
    ? persistence
    : boundTaskNotificationPersistence(persistence, options.timeoutMs)
  const write = boundedPersistence
    .catch((error) => {
      sessionWrites?.delete(eventKey)
      console.warn(
        `[WS] Failed to persist task notification for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      if (options?.propagateFailure) throw error
    })
  sessionWrites.set(eventKey, write)
  return write
}

export const __persistCliTaskNotificationForTests = persistCliTaskNotification

function persistThenForwardCliMessage(
  sessionId: string,
  cliMsg: any,
  forward: () => void,
): void {
  const persistence = persistCliTaskNotification(sessionId, cliMsg)
  if (!persistence) {
    forward()
    return
  }

  const epoch = sessionTranscriptEpochs.get(sessionId)
  void persistence
    .then(() => {
      if (sessionTranscriptEpochs.get(sessionId) === epoch) forward()
    })
    .catch((error) => {
      console.warn(
        `[WS] Failed to forward persisted task notification for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
}

function forwardCliMessageToClient(
  sessionId: string,
  ws: ServerWebSocket<WebSocketData>,
  cliMsg: any,
): void {
  handleCliPermissionModeBroadcast(sessionId, cliMsg)
  const serverMsgs = translateCliMessage(cliMsg, sessionId)
  reconcileUserDecisionToolResults(sessionId, serverMsgs)
  for (const msg of serverMsgs) sendMessage(ws, msg)
}

function forwardCliMessageToSessionClients(sessionId: string, cliMsg: any): void {
  const clients = activeSessions.get(sessionId)
  if (!clients || clients.size === 0) return
  handleCliPermissionModeBroadcast(sessionId, cliMsg)
  const serverMsgs = translateCliMessage(cliMsg, sessionId)
  reconcileUserDecisionToolResults(sessionId, serverMsgs)
  for (const ws of clients) {
    for (const msg of serverMsgs) sendMessage(ws, msg)
  }
}

function reconcileUserDecisionToolResults(
  sessionId: string,
  messages: readonly ServerMessage[],
): void {
  for (const message of messages) {
    if (message.type !== 'tool_result') continue
    userDecisionDeliveryCoordinator.reconcileTerminal(
      sessionId,
      message.toolUseId,
      message.isError
        ? { status: 'cancelled', reason: 'tool_result_observed' }
        : { status: 'answered' },
    )
  }
}

function bindAllClientSessionOutputs(
  sessionId: string,
  options?: {
    shouldForward?: (cliMsg: any) => boolean
  },
): void {
  const clients = activeSessions.get(sessionId)
  if (!clients) return
  for (const ws of clients) {
    bindClientSessionOutput(sessionId, ws, options)
  }
}

function bindClientSessionOutput(
  sessionId: string,
  ws: ServerWebSocket<WebSocketData>,
  options?: {
    shouldForward?: (cliMsg: any) => boolean
  },
) {
  if (!conversationService.hasSession(sessionId)) return

  removeClientOutputCallback(ws)

  const callback = (cliMsg: any) => {
    ingestPlanExecutionCliMessage(sessionId, cliMsg)
    consumeInterruptedTurnResult(sessionId, cliMsg)
    acknowledgeActiveTurnReplay(sessionId, cliMsg)
    const transcriptEpoch = sessionTranscriptEpochs.get(sessionId) ?? 0
    trackCliRunState(sessionId, cliMsg)
    const taskLifecycle = trackCliBackgroundTaskLifecycle(sessionId, cliMsg)
    stopLateAgentTaskIfRequested(sessionId, taskLifecycle)
    closeLateNonAgentTaskAfterRuntimeExit(sessionId, taskLifecycle)
    closeStoppedAgentsAfterRuntimeExit(sessionId, cliMsg)
    if (taskLifecycle?.suppressForward) return
    const replacementAwaitingBoundary =
      activeUserTurns.get(sessionId)?.replacementAfterStop === true
    const stoppedTurnTerminalResult =
      cliMsg?.type === 'result' &&
      sessionStopRequested.has(sessionId) &&
      !replacementAwaitingBoundary &&
      !pendingInterruptedTurnResults.has(sessionId)
    if (
      shouldSuppressCliOutputDuringStop(sessionId, cliMsg, taskLifecycle) &&
      !stoppedTurnTerminalResult
    ) {
      // Until the interrupted result and the replacement's own replay establish
      // an ordering boundary, unscoped output may still belong to the old
      // generation. Once that boundary settles, only its terminal result may
      // pass to every renderer. Task lifecycle must pass so Stop can close
      // Agents, and permission resolutions must pass so open prompts can close.
      return
    }
    if (options?.shouldForward && !options.shouldForward(cliMsg)) {
      return
    }

    const cliPermissionMode = getCliPermissionModeBroadcast(cliMsg)
    if (
      cliPermissionMode &&
      conversationService.isPermissionModeChangePending(sessionId, cliPermissionMode)
    ) {
      return
    }

    const forward = () => {
      if ((sessionTranscriptEpochs.get(sessionId) ?? 0) !== transcriptEpoch) return
      if (!activeSessions.get(sessionId)?.has(ws)) return
      forwardCliMessageToClient(sessionId, ws, cliMsg)
    }

    persistThenForwardCliMessage(sessionId, cliMsg, forward)
  }

  clientOutputCallbacks.set(ws, { sessionId, callback })
  conversationService.onOutput(sessionId, callback)
}

function hasStoppedTurnBoundary(sessionId: string): boolean {
  return sessionStopRequested.has(sessionId) ||
    activeUserTurns.get(sessionId)?.replacementAfterStop === true
}

function isAgentScopedPermissionRequest(cliMsg: any): boolean {
  return cliMsg?.type === 'control_request' &&
    cliMsg.request?.subtype === 'can_use_tool' &&
    typeof cliMsg.request.agent_id === 'string' &&
    cliMsg.request.agent_id.trim().length > 0
}

function canAcceptPermissionRequestDuringStop(sessionId: string, cliMsg: any): boolean {
  if (hasStoppedTurnBoundary(sessionId)) return false
  if (!agentStopRequestedSessions.has(sessionId)) return true
  return !isAgentScopedPermissionRequest(cliMsg)
}

function shouldSuppressCliOutputDuringStop(
  sessionId: string,
  cliMsg: any,
  taskLifecycle: CliBackgroundTaskLifecycle | null,
): boolean {
  if (taskLifecycle !== null) return false
  if (cliMsg?.type === 'control_cancel_request' || cliMsg?.type === 'control_response') {
    return false
  }
  if (hasStoppedTurnBoundary(sessionId)) return true
  if (!agentStopRequestedSessions.has(sessionId)) return false
  if (cliMsg?.type === 'control_request') {
    return isAgentScopedPermissionRequest(cliMsg)
  }
  if (cliMsg?.type === 'system' && cliMsg.subtype === 'task_progress') {
    const taskId = typeof cliMsg.task_id === 'string' ? cliMsg.task_id.trim() : ''
    return isAgentTaskType(cliMsg.task_type) ||
      Boolean(taskId && activeAgentTasks.get(sessionId)?.has(taskId))
  }
  return true
}

function getCliPermissionModeBroadcast(cliMsg: any): PermissionMode | null {
  if (
    cliMsg?.type === 'system' &&
    cliMsg.subtype === 'status' &&
    isPermissionMode(cliMsg.permissionMode)
  ) {
    return cliMsg.permissionMode
  }
  return null
}

function handleCliPermissionModeBroadcast(sessionId: string, cliMsg: any): void {
  const mode = getCliPermissionModeBroadcast(cliMsg)
  if (!mode) return

  const currentMode = conversationService.getSessionPermissionMode(sessionId)
  if (currentMode === mode) return

  if (!conversationService.recordSessionPermissionMode(sessionId, mode)) return
  void persistSessionPermissionMode(sessionId, mode).catch((err) => {
    console.warn(`[WS] Failed to persist CLI permission mode broadcast for ${sessionId}:`, err)
  })
}

type RuntimeSettings = {
  permissionMode?: string
  model?: string
  effort?: string
  thinking?: 'disabled'
  providerId?: string | null
}

async function getGrokReasoningEfforts(modelId: string): Promise<{
  modelId: string
  defaultEffort?: string
  supportedEfforts: string[]
}> {
  const tokens = await hahaGrokOAuthService.ensureFreshTokens()
  const catalog = await getGrokModelCatalog({
    ...(tokens?.accessToken ? { accessToken: tokens.accessToken } : {}),
    accountKey: tokens?.email ?? (tokens ? 'authenticated-default' : 'logged-out'),
  })
  const model = catalog.find((entry) => entry.value === modelId)
    ?? catalog.find((entry) => entry.value === GROK_DEFAULT_MAIN_MODEL)
    ?? catalog[0]
  return {
    modelId: model?.value ?? GROK_DEFAULT_MAIN_MODEL,
    ...(model?.reasoningEffort ? { defaultEffort: model.reasoningEffort } : {}),
    supportedEfforts: model?.reasoningEfforts ?? [],
  }
}

async function resolveRuntimeEffort(
  providerId: string | null | undefined,
  modelId: string,
  effort: string,
): Promise<{ valid: boolean; effort?: string }> {
  if (isGrokOfficialProviderId(providerId)) {
    const { supportedEfforts } = await getGrokReasoningEfforts(modelId)
    return supportedEfforts.includes(effort)
      ? { valid: true, effort }
      : { valid: false }
  }
  if (providerId === null || providerId === undefined) {
    return VALID_CLAUDE_EFFORT_LEVELS.has(effort)
      ? { valid: true, effort }
      : { valid: false }
  }
  if (isOpenAIOfficialProviderId(providerId)) {
    if (!isOpenAIReasoningEffort(effort)) {
      return { valid: false }
    }

    const catalog = await getOpenAICodexModelCatalog()
    const model = getOpenAIModelCatalogEntry(modelId, catalog)
    return !model || model.supportedReasoningEfforts.includes(effort)
      ? { valid: true, effort }
      : { valid: false }
  }

  if (!isModelReasoningEffort(effort)) return { valid: false }
  const provider = await providerService.getProvider(providerId).catch(() => null)
  if (!provider) return { valid: false }
  const catalogModel = provider.modelCatalog?.find(
    (entry) => entry.id.toLowerCase() === modelId.toLowerCase(),
  )
  if (catalogModel && catalogModel.capabilities.length > 0) {
    if (!catalogModel.capabilities.includes('effort')) return { valid: false }
    if (effort === 'xhigh' && !catalogModel.capabilities.includes('xhigh_effort')) {
      return { valid: false }
    }
    if (effort === 'max' && !catalogModel.capabilities.includes('max_effort')) {
      return { valid: false }
    }
  }
  const capabilitiesOverride = catalogModel
    ? (catalogModel.capabilities.length > 0 ? catalogModel.capabilities.join(',') : undefined)
    : getModelReasoningCapabilityOverride(
        modelId,
        provider.models,
        getPresetDefaultEnv(provider.presetId),
      )
  const normalizedEffort = normalizeModelReasoningEffort(
    modelId,
    effort,
    provider.apiFormat ?? 'anthropic',
    capabilitiesOverride,
  )
  return {
    valid: true,
    ...(normalizedEffort ? { effort: normalizedEffort } : {}),
  }
}

function normalizeDefaultEffort(value: unknown): ModelReasoningEffort {
  if (typeof value !== 'string') return DEFAULT_MODEL_REASONING_EFFORT
  const trimmed = value.trim()
  return isModelReasoningEffort(trimmed) ? trimmed : DEFAULT_MODEL_REASONING_EFFORT
}

async function getUserDefaultEffort(): Promise<ModelReasoningEffort> {
  const settings = await settingsService.getUserSettings()
  return normalizeDefaultEffort(settings.effort)
}

async function resolveDefaultRuntimeEffort(
  providerId: string | null | undefined,
  modelId: string,
  desired: ModelReasoningEffort,
): Promise<{ valid: true; effort?: string }> {
  if (isGrokOfficialProviderId(providerId)) {
    const { supportedEfforts, defaultEffort } = await getGrokReasoningEfforts(modelId)
    const supported = supportedEfforts.filter(isModelReasoningEffort)
    const modelDefault = defaultEffort && isModelReasoningEffort(defaultEffort) ? defaultEffort : undefined
    const effort = pickEffectiveReasoningEffort({
      supported,
      globalDefault: desired,
      modelDefault,
    })
    return effort ? { valid: true, effort } : { valid: true }
  }
  if (providerId === null || providerId === undefined) {
    return { valid: true, effort: desired }
  }
  if (isOpenAIOfficialProviderId(providerId)) {
    const catalog = await getOpenAICodexModelCatalog()
    const model = getOpenAIModelCatalogEntry(modelId, catalog)
    const supported = model?.supportedReasoningEfforts.filter(isModelReasoningEffort)
    const rawModelDefault = model?.defaultReasoningEffort
    const modelDefault = rawModelDefault && isModelReasoningEffort(rawModelDefault)
      ? rawModelDefault
      : undefined
    const effort = pickEffectiveReasoningEffort({
      supported,
      globalDefault: desired,
      modelDefault,
    })
    return effort ? { valid: true, effort } : { valid: true }
  }

  const provider = await providerService.getProvider(providerId).catch(() => null)
  if (!provider) return { valid: true }
  const catalogModel = provider.modelCatalog?.find(
    (entry) => entry.id.toLowerCase() === modelId.toLowerCase(),
  )
  if (catalogModel && catalogModel.capabilities.length > 0 && !catalogModel.capabilities.includes('effort')) {
    return { valid: true }
  }
  const capabilitiesOverride = catalogModel
    ? (catalogModel.capabilities.length > 0 ? catalogModel.capabilities.join(',') : undefined)
    : getModelReasoningCapabilityOverride(
        modelId,
        provider.models,
        getPresetDefaultEnv(provider.presetId),
      )
  const profile = resolveModelReasoningProfile(
    modelId,
    provider.apiFormat ?? 'anthropic',
    capabilitiesOverride,
  )
  const effort = pickEffectiveReasoningEffort({
    supported: profile?.supportedReasoningEfforts,
    globalDefault: desired,
  })
  return effort ? { valid: true, effort } : { valid: true }
}

function isKnownRuntimeProviderId(
  providerId: string,
  providers: Array<{ id: string }>,
): boolean {
  return (
    isOpenAIOfficialProviderId(providerId) ||
    isGrokOfficialProviderId(providerId) ||
    providers.some((provider) => provider.id === providerId)
  )
}

function providerSupportsRuntimeModel(
  provider: { models: Record<string, string>; modelCatalog?: Array<{ id: string }> },
  modelId: string,
): boolean {
  const normalizedModelId = normalizeModelStringForAPI(modelId).toLowerCase()
  return Object.values(provider.models).some(
    (model) => normalizeModelStringForAPI(model).toLowerCase() === normalizedModelId,
  ) || provider.modelCatalog?.some(
    (model) => normalizeModelStringForAPI(model.id).toLowerCase() === normalizedModelId,
  ) === true
}

async function getRuntimeSettings(sessionId?: string): Promise<RuntimeSettings> {
  const launchInfo = sessionId
    ? await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)
    : null
  const sessionPermissionMode = sessionId
    ? launchInfo?.permissionMode ?? await getSessionPermissionMode(sessionId)
    : undefined
  const persistedRuntimeOverride =
    launchInfo?.runtimeModelId
      ? {
          providerId: launchInfo.runtimeProviderId ?? null,
          modelId: launchInfo.runtimeModelId,
          ...(launchInfo.effortLevel ? { effort: launchInfo.effortLevel } : {}),
        }
      : undefined
  let runtimeOverride = sessionId
    ? runtimeOverrides.get(sessionId) ?? persistedRuntimeOverride
    : undefined
  if (runtimeOverride) {
    if (typeof runtimeOverride.providerId === 'string') {
      const { providers } = await providerService.listProviders()
      const providerExists = isKnownRuntimeProviderId(runtimeOverride.providerId, providers)
      if (!providerExists) {
        console.warn(
          `[WS] Ignoring stale runtime provider id for ${sessionId}: ${runtimeOverride.providerId}`,
        )
        runtimeOverrides.delete(sessionId!)
        const defaults = await getDefaultRuntimeSettings()
        return {
          ...defaults,
          permissionMode: sessionPermissionMode ?? defaults.permissionMode,
        }
      }
    }

    if (typeof runtimeOverride.providerId === 'string') {
      const { providers } = await providerService.listProviders()
      const selectedProvider = providers.find((provider) => provider.id === runtimeOverride.providerId)
      if (selectedProvider && !providerSupportsRuntimeModel(selectedProvider, runtimeOverride.modelId)) {
        const main = selectedProvider.models.main?.trim()
        if (!main || !providerSupportsRuntimeModel(selectedProvider, main)) {
          throw new Error('The configured provider has no valid main model.')
        }
        // A model name cannot identify a provider, even when today's catalog
        // has only one match. Repair within the persisted provider boundary.
        const correctedRuntime = { ...runtimeOverride, modelId: main }
        runtimeOverride = correctedRuntime
        runtimeOverrides.set(sessionId!, correctedRuntime)
        await persistSessionRuntimeConfig(sessionId!, correctedRuntime)
        broadcastAppliedRuntimeConfig(sessionId!)
      }
    }

    const userSettings = await settingsService.getUserSettings()
    const thinking = resolveDesktopThinkingMode(
      userSettings,
      runtimeOverride.providerId,
    )
    let effort = runtimeOverride.effort
    if (isOpenAIOfficialProviderId(runtimeOverride.providerId)) {
      effort = effort ?? (await resolveDefaultRuntimeEffort(
        runtimeOverride.providerId,
        runtimeOverride.modelId,
        await getUserDefaultEffort(),
      )).effort
    } else if (isGrokOfficialProviderId(runtimeOverride.providerId)) {
      const grokEffort = await getGrokReasoningEfforts(runtimeOverride.modelId)
      runtimeOverride.modelId = grokEffort.modelId
      if (effort) {
        effort = grokEffort.supportedEfforts.includes(effort)
          ? effort
          : grokEffort.defaultEffort
      } else {
        const supported = grokEffort.supportedEfforts.filter(isModelReasoningEffort)
        const rawModelDefault = grokEffort.defaultEffort
        const modelDefault = rawModelDefault && isModelReasoningEffort(rawModelDefault)
          ? rawModelDefault
          : undefined
        effort = pickEffectiveReasoningEffort({
          supported,
          globalDefault: await getUserDefaultEffort(),
          modelDefault,
        }) ?? grokEffort.defaultEffort
      }
    } else if (!effort) {
      effort = (await resolveDefaultRuntimeEffort(
        runtimeOverride.providerId,
        runtimeOverride.modelId,
        await getUserDefaultEffort(),
      )).effort
    }

    return {
      permissionMode: sessionPermissionMode ?? await settingsService.getPermissionMode().catch(() => undefined),
      model: runtimeOverride.modelId,
      effort,
      thinking,
      providerId: runtimeOverride.providerId,
    }
  }

  const defaults = await getDefaultRuntimeSettings()
  return {
    ...defaults,
    permissionMode: sessionPermissionMode ?? defaults.permissionMode,
    effort: launchInfo?.effortLevel ?? defaults.effort,
  }
}

async function getSessionPermissionMode(sessionId: string): Promise<string | undefined> {
  const launchInfo = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)
  return launchInfo?.permissionMode
}

async function getDefaultRuntimeSettings(): Promise<RuntimeSettings> {
  // Check if a custom provider is active
  const { providers, activeId } = await providerService.listProviders()
  let resolvedActiveId = activeId
  if (activeId && !isKnownRuntimeProviderId(activeId, providers)) {
    console.warn(`[WS] Active provider id is stale, falling back to official provider: ${activeId}`)
    resolvedActiveId = null
    await providerService.activateOfficial()
  }

  const userSettings = await settingsService.getUserSettings()
  const providerSettings = resolvedActiveId
    ? await providerService.getManagedSettings()
    : undefined
  const modelSettings = providerSettings ?? userSettings
  const modelContext =
    typeof modelSettings.modelContext === 'string' && modelSettings.modelContext.trim()
      ? modelSettings.modelContext
      : undefined
  const configuredDefaultEffort = normalizeDefaultEffort(userSettings.effort)
  const thinking = resolveDesktopThinkingMode(userSettings, resolvedActiveId)

  let model: string | undefined
  if (resolvedActiveId) {
    // Provider is active — only consult provider-managed cc-haha settings.
    // Global ~/.claude/settings.json model values must not bleed into provider mode.
    const baseModel =
      typeof modelSettings.model === 'string' && modelSettings.model.trim()
        ? modelSettings.model
        : ''
    if (baseModel) {
      model = baseModel
      if (modelContext) model += `:${modelContext}`
    }
    if (isOpenAIOfficialProviderId(resolvedActiveId)) {
      model = model || OPENAI_DEFAULT_MAIN_MODEL
    } else if (isGrokOfficialProviderId(resolvedActiveId)) {
      model = model || GROK_DEFAULT_MAIN_MODEL
    }
  } else {
    // No provider — pass model normally
    const baseModel =
      typeof userSettings.model === 'string' && userSettings.model.trim()
        ? userSettings.model
        : undefined
    model = baseModel ? (modelContext ? `${baseModel}:${modelContext}` : baseModel) : undefined
  }
  const effort = model
    ? (await resolveDefaultRuntimeEffort(resolvedActiveId, model, configuredDefaultEffort)).effort
    : configuredDefaultEffort

  return {
    permissionMode: await settingsService.getPermissionMode().catch(() => undefined),
    model,
    effort,
    thinking,
    providerId: resolvedActiveId,
  }
}

function resolveDesktopThinkingMode(
  settings: Record<string, unknown>,
  providerId?: string | null,
): 'disabled' | undefined {
  if (isOpenAIOfficialProviderId(providerId)) return undefined
  return settings.alwaysThinkingEnabled === false ? 'disabled' : undefined
}

async function buildSessionStartupDiagnosticMessage(
  sessionId: string,
  cause: string,
): Promise<string> {
  const lines = [
    cause,
    '',
    'Desktop service diagnostics:',
    `- sessionId: ${sessionId}`,
  ]

  try {
    const recentWorkDir = lastResolvedStartupWorkDirs.get(sessionId)
    const workDir =
      recentWorkDir ||
      conversationService.getSessionWorkDir(sessionId) ||
      await sessionService.getSessionWorkDir(sessionId)
    lines.push(`- workDir: ${workDir ?? '(unknown)'}`)
  } catch (err) {
    lines.push(`- workDir: failed to resolve (${err instanceof Error ? err.message : String(err)})`)
  }

  const runtimeOverride = runtimeOverrides.get(sessionId)
  if (runtimeOverride) {
    lines.push(`- runtimeOverride.providerId: ${runtimeOverride.providerId ?? '(official)'}`)
    lines.push(`- runtimeOverride.modelId: ${runtimeOverride.modelId}`)
    lines.push(`- runtimeOverride.effort: ${runtimeOverride.effort ?? '(auto)'}`)
  } else {
    lines.push('- runtimeOverride: (none)')
  }

  try {
    const { providers, activeId } = await providerService.listProviders()
    lines.push(`- activeProviderId: ${activeId ?? '(official)'}`)
    lines.push(`- configuredProviders: ${providers.length}`)
    if (providers.length > 0) {
      lines.push(
        `- providerIndex: ${providers
          .map((provider) => `${provider.name} (${provider.id})`)
          .join(', ')}`,
      )
    }
  } catch (err) {
    lines.push(`- providers: failed to read (${err instanceof Error ? err.message : String(err)})`)
  }

  return lines.join('\\n')
}

function enqueueRuntimeTransition<T>(
  sessionId: string,
  transition: () => Promise<T>,
): Promise<T> {
  return sessionMutationCoordinator.enqueue(sessionId, transition)
}

async function waitForRuntimeTransitionBeforeUserTurn(
  ws: ServerWebSocket<WebSocketData>,
  sessionId: string,
): Promise<{ ok: boolean; waited: boolean }> {
  try {
    const { waited } = await sessionMutationCoordinator.drain(sessionId)
    return { ok: true, waited }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    void diagnosticsService.recordEvent({
      type: 'runtime_transition_failed',
      severity: 'error',
      sessionId,
      summary: errMsg,
      details: err,
    })
    console.error(`[WS] Runtime transition failed before handling user message for ${sessionId}: ${errMsg}`)
    sendMessage(ws, {
      type: 'error',
      message: `Failed to switch provider/model: ${errMsg}`,
      code: 'CLI_RESTART_FAILED',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    failSessionChatActivity(sessionId)
    return { ok: false, waited: true }
  }
}

/**
 * Send a message to a specific session's WebSocket (for use by services)
 */
export function sendToSession(sessionId: string, message: ServerMessage): boolean {
  const clients = activeSessions.get(sessionId)
  if (!clients || clients.size === 0) return false
  for (const ws of clients) {
    sendMessage(ws, message)
  }
  return true
}

export function updateSessionSlashCommands(
  sessionId: string,
  commands: unknown[],
  options: { notifyClient?: boolean } = {},
): SessionSlashCommand[] {
  const normalized = commands
    .map(normalizeSessionSlashCommand)
    .filter((command): command is SessionSlashCommand => command !== null)

  sessionSlashCommands.set(sessionId, normalized)

  if (options.notifyClient !== false) {
    sendToSession(sessionId, {
      type: 'system_notification',
      subtype: 'slash_commands',
      data: normalized,
    })
  }

  return normalized
}

function normalizeSessionSlashCommand(command: unknown): SessionSlashCommand | null {
  if (typeof command === 'string') {
    return command.trim() ? { name: command, description: '' } : null
  }
  if (!command || typeof command !== 'object') return null

  const record = command as {
    name?: unknown
    command?: unknown
    description?: unknown
    argumentHint?: unknown
  }
  const name =
    typeof record.name === 'string'
      ? record.name
      : typeof record.command === 'string'
        ? record.command
        : ''
  if (!name.trim()) return null

  return {
    name,
    description: typeof record.description === 'string' ? record.description : '',
    ...(typeof record.argumentHint === 'string' ? { argumentHint: record.argumentHint } : {}),
  }
}

export function closeSessionConnection(sessionId: string, reason = 'session closed'): boolean {
  const cleanupTimer = sessionCleanupTimers.get(sessionId)
  if (cleanupTimer) {
    clearTimeout(cleanupTimer)
    sessionCleanupTimers.delete(sessionId)
  }
  computerUseApprovalService.cancelSession(sessionId)
  conversationService.clearOutputCallbacks(sessionId)
  cleanupSessionRuntimeState(sessionId)
  if (conversationService.isSessionDeleted(sessionId)) {
    userDecisionDeliveryCoordinator.clearPermanentlyDeletedSession(sessionId)
  }

  const clients = activeSessions.get(sessionId)
  if (!clients || clients.size === 0) return false

  activeSessions.delete(sessionId)
  for (const ws of clients) {
    if (activePetClient === ws) activePetClient = null
    connectionSnapshotBarriers.delete(ws)
    clientOutputCallbacks.delete(ws)
    ws.close(1000, reason)
  }
  return true
}

export function getActiveSessionIds(): string[] {
  return Array.from(activeSessions.keys())
}

export function __resetWebSocketHandlerStateForTests(): void {
  for (const timer of sessionCleanupTimers.values()) clearTimeout(timer)
  for (const timer of prewarmIdleTimers.values()) clearTimeout(timer)
  for (const remove of sessionDisconnectWatchers.values()) remove()
  for (const tasks of activeAgentTasks.values()) {
    for (const task of tasks.values()) clearAgentStopFinalizationRetry(task)
  }
  activeSessions.clear()
  activePetClient = null
  clientOutputCallbacks.clear()
  taskNotificationPersistence.clear()
  sessionTranscriptEpochs.clear()
  sessionCleanupTimers.clear()
  sessionDisconnectWatchers.clear()
  prewarmPendingSessions.clear()
  prewarmedSessions.clear()
  prewarmIdleTimers.clear()
  activeUserTurns.clear()
  activeCliRuns.clear()
  planExecutionBridges.clear()
  activeBackgroundTaskIds.clear()
  activeAgentTasks.clear()
  activeSynchronousAgentCalls.clear()
  activeNonAgentTasks.clear()
  authoritativeStoppedTaskIds.clear()
  agentStopRequestedSessions.clear()
  runtimeExitStoppedSessions.clear()
  pendingInterruptedTurnResults.clear()
  sessionClearInProgress.clear()
  sessionStopRequested.clear()
  terminalSessionChatStates.clear()
  legacyQueuedSessionChats.clear()
  interruptedSessionChats.clear()
  sessionMutationCoordinator.resetForTests()
  userDecisionDeliveryCoordinator = createUserDecisionDeliveryCoordinator()
  sessionStartupPromises.clear()
}

export function __getUserDecisionFailureActionsForTests(): Readonly<
  Record<UserDecisionHandlerFailureCode, UserDecisionFailureNextAction>
> {
  return USER_DECISION_FAILURE_ACTIONS
}

export function __markPrewarmPendingForTests(sessionId: string): void {
  prewarmPendingSessions.add(sessionId)
}

/** Test hook: mark a session as mid-turn so disconnect keeps the CLI alive. */
export function __markActiveTurnForTests(sessionId: string): void {
  beginSessionChatActivity(sessionId)
  activeUserTurns.set(sessionId, { messageSent: true })
}

/**
 * Test hook: register a user turn still in the pre-send (messageSent:false)
 * window — i.e. the CLI-startup window before messageSent becomes true.
 */
export function __registerPendingUserTurnForTests(sessionId: string): void {
  beginSessionChatActivity(sessionId)
  activeUserTurns.set(sessionId, { messageSent: false })
}

/** Test hook: hold user admission in the shared CLI-startup seam. */
export function __registerPendingSessionStartupForTests(
  sessionId: string,
  startup: Promise<void>,
): void {
  sessionStartupPromises.set(sessionId, startup)
  const clearStartup = () => {
    if (sessionStartupPromises.get(sessionId) === startup) {
      sessionStartupPromises.delete(sessionId)
    }
  }
  void startup.then(clearStartup, clearStartup)
}

/** Test hook: put a deterministic barrier ahead of user/clear admission. */
export function __enqueueRuntimeTransitionForTests(
  sessionId: string,
  transition: Promise<void> | (() => Promise<void>),
): Promise<void> {
  return enqueueRuntimeTransition(
    sessionId,
    typeof transition === 'function' ? transition : () => transition,
  )
}

/** Test hook: model a resumed CLI that reported running without a renderer turn. */
export function __markActiveCliRunForTests(sessionId: string): void {
  activeCliRuns.add(sessionId)
}

export function __resolveRuntimeRestartWorkDirForTests(sessionId: string): Promise<string> {
  return resolveRuntimeRestartWorkDir(sessionId)
}

/** Test hook: settle a registered turn through the same CLI-result seam. */
export function __settleActiveTurnForTests(sessionId: string, cliMsg: any): void {
  settleSessionChatActivity(sessionId, cliMsg)
  activeUserTurns.delete(sessionId)
}

/** Test hook: simulate CLI startup completing after the last client left. */
export function __refreshDisconnectedTurnCleanupWatcherForTests(sessionId: string): void {
  refreshDisconnectedTurnCleanupWatcher(sessionId)
}

/** Test hook: arm the prewarm idle timer for a session, as markPrewarmed does. */
export function __markPrewarmedForTests(sessionId: string): void {
  markPrewarmed(sessionId)
}
