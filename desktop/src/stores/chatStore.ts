import { createMessageUuid } from '../lib/messageUuid'
import { buildRendererDebugSnapshot, installRendererDebugObservation } from '../lib/liveDebugObservation'
import { create, type StoreApi } from 'zustand'
import { isModelReasoningEffort } from '../../../src/shared/modelReasoning'
import { wsManager } from '../api/websocket'
import { sessionsApi, type HistoryCutMetadata } from '../api/sessions'
import { useTeamStore } from './teamStore'
import { useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { useCLITaskStore } from './cliTaskStore'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useTabStore } from './tabStore'
import { randomSpinnerVerb } from '../config/spinnerVerbs'
import { notifyDesktop } from '../lib/desktopNotifications'
import { deriveSessionTitle, isPlaceholderSessionTitle } from '../lib/sessionTitle'
import { t } from '../i18n'
import {
  VISUAL_SELECTION_BATCH_PROMPT_HEADER,
  VISUAL_SELECTION_PROMPT_FOOTER,
} from '../lib/selectionComposer'
import { hasRunningBackgroundTasks, hasRunningSubagentTasks } from '../lib/backgroundTasks'
import { parseSubagentProgress, updateSubagentProgress, type SubagentProgress } from '../lib/subagentProgress'
import { AGENT_LIFECYCLE_TYPES } from '../types/team'
import type { ComposerAttachment } from '../lib/composerAttachments'
import type { ComposerMention } from '../lib/composerMentions'
import type { MessageEntry } from '../types/session'
import type { PermissionMode } from '../types/settings'
import type { RuntimeSelection } from '../types/runtime'
import type {
  ActiveGoalState,
  AgentTaskNotification,
  ApiRetryState,
  AttachmentRef,
  BackgroundAgentTask,
  BackgroundAgentTaskUsage,
  ChatState,
  ComputerUsePermissionRequest,
  ComputerUsePermissionResponse,
  GoalEventAction,
  MemoryEventFile,
  StreamingFallbackState,
  UIAttachment,
  UIMessage,
  ServerMessage,
  TokenUsage,
  PermissionUpdate,
  UserDecisionResponse,
  UserDecisionSnapshot,
  UserDecisionSnapshotEntry,
} from '../types/chat'
import type {
  SlashCommandKind,
  SlashCommandOption,
  SlashCommandSource,
} from '../types/slashCommand'

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
type ToolCall = Extract<UIMessage, { type: 'tool_use' }>
type CompactSummaryMessage = Extract<UIMessage, { type: 'compact_summary' }>

export type ComposerDraftState = {
  input: string
  attachments: ComposerAttachment[]
  /** Inline @-mention pills in the draft, in document order. */
  mentions?: ComposerMention[]
}

export type RepositoryLaunchDraftState = {
  workDir: string
  branch: string | null
  useWorktree: boolean
}

export type QueuedUserMessage = {
  id: string
  messageUuid: string
  content: string
  attachments?: AttachmentRef[]
  displayContent: string
  displayAttachments?: AttachmentRef[]
  createdAt: number
}

export type ComposerReferenceInsertion = {
  text: string
  reference?: {
    kind: 'file'
    path: string
    absolutePath?: string
    name: string
    isDirectory?: boolean
  }
  nonce: number
}

export type ComposerPrefillMode = 'replace' | 'append'

export type PendingPermission = {
  requestId: string
  toolName: string
  toolUseId?: string
  input: unknown
  description?: string
  /** The response was handed to the local websocket manager, not yet accepted by the server. */
  responseState?: 'submitting' | 'resync'
  /** Correlates one local legacy delivery deadline without changing the wire protocol. */
  responseAttemptId?: string
}

export type PermissionResponseDispatchResult = 'dispatched' | 'not-dispatched'

export type UserDecisionResponseAttempt = Readonly<{
  attemptId: string
  response: UserDecisionResponse
  state:
    | 'submitting'
    | 'accepted'
    | 'already_resolved'
    | 'indeterminate'
    | 'retryable_failed'
    | 'rejected'
  error?: Readonly<{ code: string; message: string }>
  nextAction?: UserDecisionFailureNextAction
  /** True after the user explicitly rechecks this exact frozen attempt. */
  manualVerifyUsed?: boolean
}>

type UserDecisionResponseAttempts = Record<string, UserDecisionResponseAttempt>

type UserDecisionFailureNextAction =
  | 'edit_response'
  | 'retry_new_attempt'
  | 'verify_same_attempt'
  | 'resync'
  | 'blocked'

type PendingPermissions = Record<string, PendingPermission>

type PendingComputerUsePermission = {
  requestId: string
  request: ComputerUsePermissionRequest
}

type PendingComputerUsePermissions = Record<string, PendingComputerUsePermission>

export type PerSessionState = {
  messages: UIMessage[]
  chatState: ChatState
  connectionState: ConnectionState
  /** True after the server's authoritative reconnect snapshot has arrived. */
  connectionSnapshotReady?: boolean
  /** Present only when the connected server supplies the R2 decision projection. */
  userDecisionSnapshot?: UserDecisionSnapshot
  /**
   * Transport outbox bounded to this session's open decisions. This is not a
   * semantic registry; truth remains in userDecisionSnapshot/tool_result.
   */
  userDecisionResponseAttempts?: UserDecisionResponseAttempts
  historyStatus?: 'idle' | 'loading' | 'ready' | 'error'
  historyError?: string | null
  /** Older history pages remain available beyond the currently loaded window. */
  historyHasMoreBefore?: boolean
  /** Oldest loaded transcript message id; pass as beforeId for the next older page. */
  historyBeforeId?: string | null
  historyLoadingOlder?: boolean
  streamingText: string
  streamingToolInput: string
  activeToolUseId: string | null
  activeToolName: string | null
  activeThinkingId: string | null
  /** Most recently received request, retained as a compatibility mirror. */
  pendingPermission: PendingPermission | null
  /** Authoritative set of outstanding SDK permission requests, keyed by request id. */
  pendingPermissions?: PendingPermissions
  /** Currently displayed Computer Use request; remaining requests stay queued. */
  pendingComputerUsePermission: PendingComputerUsePermission | null
  pendingComputerUsePermissions?: PendingComputerUsePermissions
  tokenUsage: TokenUsage
  /**
   * Bumped each time a compact boundary arrives. The context usage indicator
   * watches this to force an immediate re-read of the (now much smaller)
   * context instead of waiting for the next API response (#743).
   * Optional: legacy persisted sessions predate the field.
   */
  compactCount?: number
  /** Bumped when the server confirms the selected runtime is applied. */
  runtimeConfigReadyCount?: number
  pendingRuntimeConfig?: { requestId: string; selection: RuntimeSelection }
  confirmedRuntimeConfig?: RuntimeSelection
  runtimeConfigError?: 'failed' | 'timeout'
  runtimeConfigTimer?: ReturnType<typeof setTimeout>
  runtimeGuideMessageId?: string
  /** Acknowledged for this session until the user selects a different permission mode. */
  dismissedPermissionWarningMode?: PermissionMode
  /**
   * Characters streamed by the assistant during the current turn (text,
   * thinking, tool input). ÷4 approximates output tokens for the streaming
   * indicator — same estimation the CLI spinner uses. Reset on each send.
   */
  streamingResponseChars: number
  subagentProgress?: Record<string, SubagentProgress>
  /** Boundary used to discard one failed, side-effect-free stream attempt. */
  streamAttemptStartIndex?: number
  streamAttemptStartResponseChars?: number
  elapsedSeconds: number
  statusVerb: string
  apiRetry?: ApiRetryState | null
  // 流式恢复/非流式降级提示（活动回合状态，与 apiRetry 同清除时机）。
  streamingFallback?: StreamingFallbackState | null
  slashCommands: SlashCommandOption[]
  agentTaskNotifications: Record<string, AgentTaskNotification>
  backgroundAgentTasks?: Record<string, BackgroundAgentTask>
  stoppingBackgroundTaskIds?: Record<string, boolean>
  pendingBackgroundTaskStopFailures?: Record<string, string>
  stopAllSubagentsRequested?: boolean
  historyMutationEpoch?: number
  rewindRevision?: number
  withdrawnToolIds?: ReadonlySet<string>
  withdrawnTaskIds?: ReadonlySet<string>
  suppressNextTaskNotificationResponse?: boolean
  replaceHistoryOnCompletion?: boolean
  activeGoal?: ActiveGoalState | null
  elapsedTimer: ReturnType<typeof setInterval> | null
  composerPrefill?: {
    text: string
    attachments?: UIAttachment[]
    mode?: ComposerPrefillMode
    nonce: number
  } | null
  composerInsertion?: ComposerReferenceInsertion | null
  composerDraft?: ComposerDraftState | null
  repositoryLaunchDraft?: RepositoryLaunchDraftState | null
  queuedUserMessages?: QueuedUserMessage[]
}

const DEFAULT_SESSION_STATE: PerSessionState = {
  messages: [],
  chatState: 'idle',
  connectionState: 'disconnected',
  connectionSnapshotReady: false,
  historyStatus: 'idle',
  historyError: null,
  historyHasMoreBefore: false,
  historyBeforeId: null,
  historyLoadingOlder: false,
  streamingText: '',
  streamingToolInput: '',
  activeToolUseId: null,
  activeToolName: null,
  activeThinkingId: null,
  pendingPermission: null,
  pendingPermissions: {},
  userDecisionResponseAttempts: {},
  pendingComputerUsePermission: null,
  pendingComputerUsePermissions: {},
  tokenUsage: { input_tokens: 0, output_tokens: 0 },
  compactCount: 0,
  runtimeConfigReadyCount: 0,
  streamingResponseChars: 0,
  elapsedSeconds: 0,
  statusVerb: '',
  apiRetry: null,
  streamingFallback: null,
  slashCommands: [],
  agentTaskNotifications: {},
  backgroundAgentTasks: {},
  stoppingBackgroundTaskIds: {},
  pendingBackgroundTaskStopFailures: {},
  stopAllSubagentsRequested: false,
  historyMutationEpoch: 0,
  suppressNextTaskNotificationResponse: false,
  replaceHistoryOnCompletion: false,
  activeGoal: null,
  elapsedTimer: null,
  composerPrefill: null,
  composerInsertion: null,
  composerDraft: null,
  repositoryLaunchDraft: null,
  queuedUserMessages: [],
}

function createDefaultSessionState(): PerSessionState {
  return {
    ...DEFAULT_SESSION_STATE,
    messages: [],
    tokenUsage: { input_tokens: 0, output_tokens: 0 },
    queuedUserMessages: [],
  }
}

function getPendingPermissionRecord(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'>,
): PendingPermissions {
  const pendingPermissions = { ...(session.pendingPermissions ?? {}) }
  if (session.pendingPermission && !pendingPermissions[session.pendingPermission.requestId]) {
    pendingPermissions[session.pendingPermission.requestId] = session.pendingPermission
  }
  return pendingPermissions
}

function freezeUserDecisionResponse(response: UserDecisionResponse): UserDecisionResponse {
  if (response.kind === 'clarify') {
    return Object.freeze({ kind: 'clarify', message: response.message })
  }
  return Object.freeze({
    kind: 'answer',
    answers: Object.freeze({ ...response.answers }),
  })
}

type UserDecisionResponseResultMessage = Extract<
  ServerMessage,
  { type: 'user_decision_response_result' }
>

function isUserDecisionResponseResultMessage(
  value: unknown,
): value is UserDecisionResponseResultMessage {
  if (!value || typeof value !== 'object') return false
  const message = value as Record<string, unknown>
  if (
    message.type !== 'user_decision_response_result' ||
    typeof message.decisionId !== 'string' ||
    typeof message.attemptId !== 'string'
  ) return false

  if (message.state === 'accepted') {
    return message.nextAction === undefined &&
      (message.route === 'runtime_callback' || message.route === 'orphaned_recovery')
  }
  if (message.state === 'already_resolved') return message.nextAction === undefined
  if (
    message.state !== 'retryable_failed' &&
    message.state !== 'indeterminate' &&
    message.state !== 'rejected'
  ) return false

  if (!message.error || typeof message.error !== 'object') return false
  const error = message.error as Record<string, unknown>
  if (typeof error.code !== 'string' || typeof error.message !== 'string') return false
  if (message.state === 'retryable_failed') return message.nextAction === 'retry_new_attempt'
  if (message.state === 'indeterminate') return message.nextAction === 'verify_same_attempt'
  return message.nextAction === 'edit_response' ||
    message.nextAction === 'resync' ||
    message.nextAction === 'blocked'
}

function getUserDecisionResponseResultTarget(
  value: unknown,
): { decisionId: string; attemptId: string } | null {
  if (!value || typeof value !== 'object') return null
  const message = value as Record<string, unknown>
  return message.type === 'user_decision_response_result' &&
    typeof message.decisionId === 'string' &&
    typeof message.attemptId === 'string'
    ? { decisionId: message.decisionId, attemptId: message.attemptId }
    : null
}

function reconcileUserDecisionResponseAttempts(
  attempts: UserDecisionResponseAttempts | undefined,
  snapshot: UserDecisionSnapshot | undefined,
  freshConnectionSnapshot = false,
): UserDecisionResponseAttempts {
  if (!attempts) return {}
  if (!snapshot?.transcriptEvidenceComplete) return attempts
  const openDecisionIds = new Set(
    snapshot.decisions
      .filter((decision) => decision.semanticState.status === 'open')
      .map((decision) => decision.decisionId),
  )
  return Object.fromEntries(
    Object.entries(attempts).filter(([decisionId, attempt]) =>
      openDecisionIds.has(decisionId) &&
      !(freshConnectionSnapshot && attempt.nextAction === 'resync')),
  )
}

function resyncInFlightUserDecisionAttempts(
  attempts: UserDecisionResponseAttempts | undefined,
  error?: Readonly<{ code: string; message: string }>,
): UserDecisionResponseAttempts {
  if (!attempts) return {}
  let changed = false
  const reconciled = Object.fromEntries(
    Object.entries(attempts).map(([decisionId, attempt]) => {
      if (
        attempt.state !== 'submitting' &&
        attempt.state !== 'accepted' &&
        attempt.state !== 'indeterminate'
      ) return [decisionId, attempt]
      changed = true
      return [decisionId, Object.freeze({
        attemptId: attempt.attemptId,
        response: attempt.response,
        state: 'rejected' as const,
        nextAction: 'resync' as const,
        ...(error ? { error } : {}),
        ...(attempt.manualVerifyUsed ? { manualVerifyUsed: true } : {}),
      })]
    }),
  )
  return changed ? reconciled : attempts
}

function removeUserDecisionResponseAttempts(
  attempts: UserDecisionResponseAttempts | undefined,
  decisionIds: readonly (string | undefined)[],
): UserDecisionResponseAttempts {
  if (!attempts) return {}
  const ids = new Set(decisionIds.filter((id): id is string => Boolean(id)))
  if (ids.size === 0 || ![...ids].some((id) => attempts[id])) return attempts
  return Object.fromEntries(
    Object.entries(attempts).filter(([decisionId]) => !ids.has(decisionId)),
  )
}

function getPendingComputerUsePermissionRecord(
  session: Pick<PerSessionState, 'pendingComputerUsePermission' | 'pendingComputerUsePermissions'>,
): PendingComputerUsePermissions {
  const pendingPermissions = { ...(session.pendingComputerUsePermissions ?? {}) }
  if (
    session.pendingComputerUsePermission &&
    !pendingPermissions[session.pendingComputerUsePermission.requestId]
  ) {
    pendingPermissions[session.pendingComputerUsePermission.requestId] =
      session.pendingComputerUsePermission
  }
  return pendingPermissions
}

function getCurrentComputerUsePermission(
  pendingPermissions: PendingComputerUsePermissions,
  currentPermission: PendingComputerUsePermission | null,
): PendingComputerUsePermission | null {
  return (currentPermission
    ? pendingPermissions[currentPermission.requestId]
    : undefined) ?? Object.values(pendingPermissions)[0] ?? null
}

function hasPendingPermissionRequests(session: PerSessionState): boolean {
  return Object.keys(getPendingPermissionRecord(session)).length > 0 ||
    Object.keys(getPendingComputerUsePermissionRecord(session)).length > 0
}

function getChatStateAfterPermissionResolution(
  session: PerSessionState,
  hasRemainingPermissions: boolean,
  allowed: boolean | undefined,
): ChatState {
  if (hasRemainingPermissions) return 'permission_pending'
  if (allowed === true) return 'tool_executing'
  if (allowed === false) return 'idle'
  return session.chatState === 'permission_pending' ? 'thinking' : session.chatState
}

export function listPendingPermissions(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'> | undefined,
): PendingPermission[] {
  return session ? Object.values(getPendingPermissionRecord(session)) : []
}

export function getPendingPermission(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'> | undefined,
  requestId: string,
): PendingPermission | undefined {
  if (!session) return undefined
  return session.pendingPermissions?.[requestId] ?? (
    session.pendingPermission?.requestId === requestId
      ? session.pendingPermission
      : undefined
  )
}

export type AskUserDecisionInteraction =
  | { mode: 'editing'; channel: 'modern' }
  | { mode: 'editing'; channel: 'legacy'; requestId: string }
  | { mode: 'retryable' }
  | { mode: 'verifiable' }
  | { mode: 'resync' }
  | { mode: 'syncing'; frozen: boolean }
  | { mode: 'settled' }
  | {
      mode: 'blocked'
      reason: 'conflicted' | 'legacy_route_unavailable' | 'delivery_rejected'
      recoverable: boolean
    }

export type AskUserDecisionView = {
  source: 'server' | 'legacy'
  toolUseId: string
  input: unknown
  decision: UserDecisionSnapshotEntry | null
  pendingRequest: PendingPermission | null
  terminal: boolean
  interaction: AskUserDecisionInteraction
  deliveryState?: UserDecisionResponseAttempt['state']
  error?: string
}

export type AskUserDecisionProjection = {
  source: 'server' | 'legacy'
  active: AskUserDecisionView | null
  views: AskUserDecisionView[]
}

function selectModernUserDecisionInteraction(
  attempt: UserDecisionResponseAttempt | undefined,
  blockedRecoverable = false,
): AskUserDecisionInteraction {
  if (!attempt) return { mode: 'editing', channel: 'modern' }
  if (attempt.state === 'already_resolved') return { mode: 'settled' }
  if (attempt.nextAction === 'edit_response') return { mode: 'editing', channel: 'modern' }
  if (attempt.nextAction === 'retry_new_attempt') return { mode: 'retryable' }
  if (attempt.nextAction === 'verify_same_attempt') return { mode: 'verifiable' }
  if (attempt.nextAction === 'resync') return { mode: 'resync' }
  if (attempt.nextAction === 'blocked') {
    return {
      mode: 'blocked',
      reason: 'delivery_rejected',
      recoverable: blockedRecoverable,
    }
  }
  return { mode: 'syncing', frozen: true }
}

function selectLegacyUserDecisionInteraction(
  permission: PendingPermission,
  attempt: UserDecisionResponseAttempt | undefined,
  connectionSnapshotReady: boolean | undefined,
): AskUserDecisionInteraction {
  if (connectionSnapshotReady === false) return { mode: 'syncing', frozen: false }
  if (permission.responseState === 'resync') return { mode: 'resync' }
  if (attempt || permission.responseState === 'submitting') {
    return { mode: 'syncing', frozen: true }
  }
  return { mode: 'editing', channel: 'legacy', requestId: permission.requestId }
}

/**
 * The only desktop AskUserQuestion projection. R2 bindings join by requestId;
 * original/scoped tool ids have already been resolved by the server read model.
 */
export function selectAskUserDecisionProjection(
  session: Pick<
    PerSessionState,
    | 'messages'
    | 'pendingPermission'
    | 'pendingPermissions'
    | 'connectionSnapshotReady'
    | 'userDecisionSnapshot'
    | 'userDecisionResponseAttempts'
  > | undefined,
): AskUserDecisionProjection {
  if (!session) return { source: 'legacy', active: null, views: [] }

  const pendingPermissions = getPendingPermissionRecord(session)
  const snapshot = session.userDecisionSnapshot
  if (!snapshot) {
    const views = Object.values(pendingPermissions)
      .filter((permission) => permission.toolName === 'AskUserQuestion' && permission.toolUseId)
      .map((permission): AskUserDecisionView => {
        const attempt = session.userDecisionResponseAttempts?.[permission.toolUseId!]
        return {
          source: 'legacy',
          toolUseId: permission.toolUseId!,
          input: permission.input,
          decision: null,
          pendingRequest: permission,
          terminal: false,
          interaction: selectLegacyUserDecisionInteraction(
            permission,
            attempt,
            session.connectionSnapshotReady,
          ),
          ...(attempt ? { deliveryState: attempt.state } : {}),
          ...(attempt?.error?.message ? { error: attempt.error.message } : {}),
        }
      })
    return {
      source: 'legacy',
      active: selectLatestActiveAskView(session.messages, views),
      views,
    }
  }

  const claimedRequestIds = new Set<string>()
  const snapshotDecisionIds = new Set(snapshot.decisions.map((decision) => decision.decisionId))
  const responseProtocolAvailable =
    snapshot.userDecisionResponseProtocol === 'orphaned-permission-v1'
  const recoverableBlockedDecisionId = session.connectionSnapshotReady === true
    ? [...snapshot.decisions].reverse().find((decision) =>
        decision.semanticState.status === 'open' &&
        !hasSuccessfulToolResultEvidence(session.messages, decision.decisionId))
      ?.decisionId
    : undefined
  const views = snapshot.decisions.map((decision): AskUserDecisionView => {
    const attachedRequestId = decision.runtimeBinding.status === 'attached'
      ? decision.runtimeBinding.requestId
      : null
    if (attachedRequestId) claimedRequestIds.add(attachedRequestId)
    const terminal = decision.semanticState.status !== 'open'
    const matchingPendingRequests = terminal || decision.conflicted
      ? []
      : Object.values(pendingPermissions).filter((permission) =>
        permission.toolName === 'AskUserQuestion' &&
        permission.toolUseId === decision.decisionId)
    const validPendingRequest = matchingPendingRequests.length === 1
      ? matchingPendingRequests[0]!
      : null
    if (validPendingRequest) claimedRequestIds.add(validPendingRequest.requestId)
    const attempt = session.userDecisionResponseAttempts?.[decision.decisionId]
    const blockedRecoverable = decision.decisionId === recoverableBlockedDecisionId
    const interaction: AskUserDecisionInteraction = terminal
      ? { mode: 'settled' }
      : decision.conflicted
        ? { mode: 'blocked', reason: 'conflicted', recoverable: blockedRecoverable }
        : responseProtocolAvailable
          ? selectModernUserDecisionInteraction(attempt, blockedRecoverable)
          : validPendingRequest
            ? selectLegacyUserDecisionInteraction(
                validPendingRequest,
                attempt,
                session.connectionSnapshotReady,
              )
            : attempt
              ? { mode: 'syncing', frozen: true }
              : {
                  mode: 'blocked',
                  reason: 'legacy_route_unavailable',
                  recoverable: blockedRecoverable,
                }
    return {
      source: 'server',
      toolUseId: decision.decisionId,
      input: decision.input,
      decision,
      pendingRequest: validPendingRequest,
      terminal,
      interaction,
      ...(attempt ? { deliveryState: attempt.state } : {}),
      ...(attempt?.error?.message ? { error: attempt.error.message } : {}),
    }
  })

  // Permission events produced after the atomic snapshot are ordinary live
  // increments. They keep the established path until the next snapshot.
  for (const permission of Object.values(pendingPermissions)) {
    if (
      permission.toolName !== 'AskUserQuestion' ||
      !permission.toolUseId ||
      claimedRequestIds.has(permission.requestId) ||
      snapshotDecisionIds.has(permission.toolUseId)
    ) {
      continue
    }
    const attempt = session.userDecisionResponseAttempts?.[permission.toolUseId]
    const interaction: AskUserDecisionInteraction = responseProtocolAvailable
      ? selectModernUserDecisionInteraction(attempt)
      : selectLegacyUserDecisionInteraction(
          permission,
          attempt,
          session.connectionSnapshotReady,
        )
    views.push({
      source: 'legacy',
      toolUseId: permission.toolUseId,
      input: permission.input,
      decision: null,
      pendingRequest: permission,
      terminal: false,
      interaction,
      ...(attempt ? { deliveryState: attempt.state } : {}),
      ...(attempt?.error?.message ? { error: attempt.error.message } : {}),
    })
  }

  return {
    source: 'server',
    active: selectLatestActiveAskView(session.messages, views),
    views,
  }
}

function hasToolResultEvidence(messages: UIMessage[], decisionId: string): boolean {
  return messages.some((message) =>
    message.type === 'tool_result' &&
    (message.toolUseId === decisionId || message.originalToolUseId === decisionId))
}

function isLatestUnresolvedLocalAsk(messages: UIMessage[], decisionId: string): boolean {
  const resolvedIds = new Set<string>()
  for (const message of messages) {
    if (message.type !== 'tool_result') continue
    resolvedIds.add(message.toolUseId)
    if (message.originalToolUseId) resolvedIds.add(message.originalToolUseId)
  }
  const candidateIds: string[] = []
  for (const message of messages) {
    if (
      message.type === 'tool_use' &&
      message.toolName === 'AskUserQuestion' &&
      !message.parentToolUseId &&
      !resolvedIds.has(message.toolUseId)
    ) {
      candidateIds.push(message.toolUseId)
    }
  }
  if (candidateIds.filter((candidateId) => candidateId === decisionId).length !== 1) {
    return false
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (
      message?.type !== 'tool_use' ||
      message.toolName !== 'AskUserQuestion' ||
      message.parentToolUseId ||
      resolvedIds.has(message.toolUseId)
    ) {
      continue
    }
    return message.toolUseId === decisionId
  }
  return false
}

function hasSuccessfulToolResultEvidence(
  messages: UIMessage[],
  decisionId: string,
): boolean {
  return messages.some((message) =>
    message.type === 'tool_result' &&
    message.isError !== true &&
    (message.toolUseId === decisionId || message.originalToolUseId === decisionId))
}

function selectLatestActiveAskView(
  messages: UIMessage[],
  views: AskUserDecisionView[],
): AskUserDecisionView | null {
  const activeViewsById = new Map(
    views
      .filter((view) =>
        view.interaction.mode !== 'settled' &&
        view.interaction.mode !== 'blocked' &&
        !hasSuccessfulToolResultEvidence(messages, view.toolUseId))
      .map((view) => [view.toolUseId, view]),
  )
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type !== 'tool_use' || message.toolName !== 'AskUserQuestion') continue
    const candidate = activeViewsById.get(message.toolUseId)
    if (candidate) return candidate
  }
  return [...views].reverse().find((view) => activeViewsById.has(view.toolUseId)) ?? null
}

/**
 * The single interaction decision consumed by both the Ask card and dispatch
 * actions. An incomplete modern snapshot may omit the latest locally observed
 * Ask; the server fresh-reads transcript evidence when that user intent arrives.
 */
export function selectAskUserDecisionInteraction(
  session: Pick<
    PerSessionState,
    | 'messages'
    | 'pendingPermission'
    | 'pendingPermissions'
    | 'connectionSnapshotReady'
    | 'userDecisionSnapshot'
    | 'userDecisionResponseAttempts'
  > | undefined,
  decisionId: string,
): AskUserDecisionInteraction {
  if (!session) {
    return {
      mode: 'blocked',
      reason: 'legacy_route_unavailable',
      recoverable: false,
    }
  }
  if (hasSuccessfulToolResultEvidence(session.messages, decisionId)) {
    return { mode: 'settled' }
  }
  const view = selectAskUserDecisionProjection(session).views.find(
    (candidate) => candidate.toolUseId === decisionId,
  )
  if (view) return view.interaction

  if (
    session.userDecisionSnapshot?.userDecisionResponseProtocol ===
      'orphaned-permission-v1' &&
    session.userDecisionSnapshot.transcriptEvidenceComplete === false &&
    isLatestUnresolvedLocalAsk(session.messages, decisionId)
  ) {
    return selectModernUserDecisionInteraction(
      session.userDecisionResponseAttempts?.[decisionId],
    )
  }

  return {
    mode: 'blocked',
    reason: 'legacy_route_unavailable',
    recoverable: false,
  }
}

function reconcileAskPermissionsWithUserDecisions(
  session: Pick<PerSessionState, 'messages'>,
  pendingPermissions: PendingPermissions,
  snapshot: UserDecisionSnapshot | undefined,
): PendingPermissions {
  if (!snapshot) return pendingPermissions

  const decisionsByRequestId = new Map<string, UserDecisionSnapshotEntry[]>()
  for (const decision of snapshot.decisions) {
    if (decision.runtimeBinding.status !== 'attached') continue
    const candidates = decisionsByRequestId.get(decision.runtimeBinding.requestId) ?? []
    candidates.push(decision)
    decisionsByRequestId.set(decision.runtimeBinding.requestId, candidates)
  }

  const reconciled: PendingPermissions = {}
  for (const [requestId, permission] of Object.entries(pendingPermissions)) {
    if (permission.toolName !== 'AskUserQuestion') {
      reconciled[requestId] = permission
      continue
    }
    const candidates = decisionsByRequestId.get(permission.requestId) ?? []
    if (candidates.length !== 1) continue
    const decision = candidates[0]!
    if (
      decision.semanticState.status !== 'open' ||
      decision.conflicted ||
      permission.toolUseId !== decision.decisionId ||
      hasToolResultEvidence(session.messages, decision.decisionId)
    ) {
      continue
    }
    reconciled[requestId] = {
      ...permission,
      input: decision.input,
      ...(decision.description ? { description: decision.description } : {}),
    }
  }
  return reconciled
}

type ChatStore = {
  sessions: Record<string, PerSessionState>

  getSession: (sessionId: string) => PerSessionState
  connectToSession: (
    sessionId: string,
    options?: {
      prewarm?: boolean
      applyRuntimeSelection?: boolean
      minimalBootstrap?: boolean
    },
  ) => void
  disconnectSession: (sessionId: string) => void
  sendMessage: (
    sessionId: string,
    content: string,
    attachments?: AttachmentRef[],
    options?: {
      displayContent?: string
      displayAttachments?: AttachmentRef[]
      hideDisplayContent?: boolean
      replaceFromMessageId?: string
      messageUuid?: string
    },
  ) => void | false
  respondToPermission: (
    sessionId: string,
    requestId: string,
    allowed: boolean,
    options?: {
      rule?: string
      updatedInput?: Record<string, unknown>
      denyMessage?: string
      permissionUpdates?: PermissionUpdate[]
    },
  ) => PermissionResponseDispatchResult
  respondToUserDecision: (
    sessionId: string,
    decisionId: string,
    response: UserDecisionResponse,
  ) => PermissionResponseDispatchResult
  resyncUserDecision: (
    sessionId: string,
    decisionId: string,
  ) => PermissionResponseDispatchResult
  respondToComputerUsePermission: (
    sessionId: string,
    requestId: string,
    response: ComputerUsePermissionResponse,
  ) => void
  setSessionRuntime: (sessionId: string, selection: RuntimeSelection) => void
  setSessionPermissionMode: (sessionId: string, mode: PermissionMode) => void
  dismissSessionPermissionWarning: (sessionId: string, mode: PermissionMode) => void
  stopGeneration: (sessionId: string) => void
  stopBackgroundTask: (sessionId: string, taskId: string) => void
  loadHistory: (sessionId: string, options?: { forceTranscriptBase?: boolean }) => Promise<void>
  loadOlderHistory: (sessionId: string) => Promise<void>
  applyHistoryCut: (sessionId: string, cut: HistoryCutMetadata & {
    removedMessageIds?: string[]
    targetUserMessageId?: string
    uiMessageId?: string
  }) => boolean
  reloadHistory: (
    sessionId: string,
    guard?: {
      messages: UIMessage[]
      backgroundAgentTasks?: Record<string, BackgroundAgentTask>
    },
  ) => Promise<void>
  queueComposerPrefill: (
    sessionId: string,
    prefill: { text: string; attachments?: UIAttachment[]; mode?: ComposerPrefillMode },
  ) => void
  clearComposerPrefill: (sessionId: string, nonce?: number) => void
  queueComposerInsertion: (
    sessionId: string,
    insertion: Omit<ComposerReferenceInsertion, 'nonce'>,
  ) => void
  clearComposerInsertion: (sessionId: string, nonce?: number) => void
  setComposerDraft: (sessionId: string, draft: ComposerDraftState) => void
  clearComposerDraft: (sessionId: string) => void
  setRepositoryLaunchDraft: (sessionId: string, draft: RepositoryLaunchDraftState) => void
  clearRepositoryLaunchDraft: (sessionId: string) => void
  queueUserMessage: (
    sessionId: string,
    message: Omit<QueuedUserMessage, 'id' | 'messageUuid' | 'createdAt'>,
  ) => string
  updateQueuedUserMessage: (sessionId: string, messageId: string, content: string) => void
  removeQueuedUserMessage: (sessionId: string, messageId: string) => void
  sendQueuedUserMessage: (sessionId: string, messageId: string) => void
  clearMessages: (sessionId: string) => void
  handleServerMessage: (sessionId: string, msg: ServerMessage) => void
}

const TASK_TOOL_NAMES = new Set(['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TodoWrite'])
const TASK_STOP_TOOL_NAMES = new Set(['TaskStop', 'KillShell'])
const pendingTaskToolUseIdsBySession = new Map<string, Set<string>>()
const pendingToolParentUseIdsBySession = new Map<string, Map<string, string>>()

function addPendingTaskToolUseId(sessionId: string, toolUseId: string): void {
  const ids = pendingTaskToolUseIdsBySession.get(sessionId) ?? new Set<string>()
  ids.add(toolUseId)
  pendingTaskToolUseIdsBySession.set(sessionId, ids)
}

function consumePendingTaskToolUseId(sessionId: string, toolUseId: string): boolean {
  const ids = pendingTaskToolUseIdsBySession.get(sessionId)
  if (!ids?.has(toolUseId)) return false
  ids.delete(toolUseId)
  if (ids.size === 0) pendingTaskToolUseIdsBySession.delete(sessionId)
  return true
}

function clearPendingTaskToolUseIds(sessionId: string): void {
  pendingTaskToolUseIdsBySession.delete(sessionId)
}

function consumeAllPendingTaskToolUseIds(sessionId: string): boolean {
  const hasPendingTaskTools =
    (pendingTaskToolUseIdsBySession.get(sessionId)?.size ?? 0) > 0
  pendingTaskToolUseIdsBySession.delete(sessionId)
  return hasPendingTaskTools
}

function rememberPendingToolParentUseId(
  sessionId: string,
  toolUseId: string | null | undefined,
  parentToolUseId: string | undefined,
): void {
  if (!toolUseId || !parentToolUseId) return
  const parentUseIds = pendingToolParentUseIdsBySession.get(sessionId) ?? new Map<string, string>()
  parentUseIds.set(toolUseId, parentToolUseId)
  pendingToolParentUseIdsBySession.set(sessionId, parentUseIds)
}

function getPendingToolParentUseId(sessionId: string, toolUseId: string): string | undefined {
  return pendingToolParentUseIdsBySession.get(sessionId)?.get(toolUseId)
}

function consumePendingToolParentUseId(sessionId: string, toolUseId: string): string | undefined {
  const parentUseIds = pendingToolParentUseIdsBySession.get(sessionId)
  if (!parentUseIds) return undefined
  const parentToolUseId = parentUseIds.get(toolUseId)
  parentUseIds.delete(toolUseId)
  if (parentUseIds.size === 0) pendingToolParentUseIdsBySession.delete(sessionId)
  return parentToolUseId
}

function clearPendingToolParentUseIds(sessionId: string): void {
  pendingToolParentUseIdsBySession.delete(sessionId)
}
const AGENT_COMPLETION_NOTIFICATION_PREVIEW_CHARS = 160
const COMPACT_SUMMARY_PREFIX =
  'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.'
const COMPACT_SUMMARY_CUTOFFS = [
  '\n\nIf you need specific details from before compaction',
  '\n\nContinue the conversation from where it left off',
  '\nContinue the conversation from where it left off',
]

let msgCounter = 0
const nextId = () => `msg-${++msgCounter}-${Date.now()}`

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readJsonStringLiteral(source: string, quoteIndex: number): string | undefined {
  if (source[quoteIndex] !== '"') return undefined
  let value = ''
  for (let index = quoteIndex + 1; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') {
      const escaped = source[index + 1]
      if (escaped === undefined) return undefined
      value += char + escaped
      index += 1
      continue
    }
    if (char === '"') {
      try {
        return JSON.parse(`"${value}"`) as string
      } catch {
        return value
      }
    }
    value += char
  }
  return undefined
}

function extractPartialJsonStringField(source: string, field: string): string | undefined {
  const key = `"${field}"`
  const keyIndex = source.indexOf(key)
  if (keyIndex < 0) return undefined
  const colonIndex = source.indexOf(':', keyIndex + key.length)
  if (colonIndex < 0) return undefined

  let valueIndex = colonIndex + 1
  while (valueIndex < source.length && /\s/.test(source[valueIndex] ?? '')) {
    valueIndex += 1
  }
  return readJsonStringLiteral(source, valueIndex)
}

function buildPartialToolInputPreview(
  partialInput: string,
  previousInput: unknown,
): Record<string, unknown> {
  const previous = isRecord(previousInput) ? previousInput : {}

  try {
    const complete = JSON.parse(partialInput) as unknown
    if (isRecord(complete)) {
      return { ...previous, ...complete }
    }
  } catch {
    // Keep exposing useful scalar fields while the JSON object is incomplete.
  }

  const preview: Record<string, unknown> = { ...previous }
  for (const field of ['file_path', 'filePath', 'path', 'command', 'pattern', 'url', 'query', 'description']) {
    const value = extractPartialJsonStringField(partialInput, field)
    if (value !== undefined) {
      preview[field] = value
    }
  }
  return preview
}

function upsertToolUseMessage(
  messages: UIMessage[],
  toolUseId: string,
  build: (existing?: ToolCall) => ToolCall,
): UIMessage[] {
  const existingIndex = messages.findIndex(
    (message): message is ToolCall =>
      message.type === 'tool_use' && message.toolUseId === toolUseId,
  )
  if (existingIndex < 0) {
    return [...messages, build()]
  }

  const next = [...messages]
  next[existingIndex] = build(messages[existingIndex] as ToolCall)
  return next
}

function markPendingToolUseMessagesStopped(messages: UIMessage[]): UIMessage[] {
  const resolvedToolUseIds = new Set(
    messages
      .filter((message) => message.type === 'tool_result')
      .map((message) => message.toolUseId),
  )
  let changed = false
  const stoppedMessages = messages.map((message) => {
    if (
      message.type !== 'tool_use' ||
      (!message.isPending && resolvedToolUseIds.has(message.toolUseId))
    ) {
      return message
    }
    changed = true
    return {
      ...message,
      isPending: false,
      status: 'stopped' as const,
    }
  })
  return changed ? stoppedMessages : messages
}

// Streaming throttle for content_delta. Buffers must be per-session because
// multiple desktop tabs can stream at the same time.
const pendingDeltaBySession = new Map<string, string>()
const flushTimerBySession = new Map<string, ReturnType<typeof setTimeout>>()
const pendingToolInputDeltaBySession = new Map<string, string>()
const toolInputFlushTimerBySession = new Map<string, ReturnType<typeof setTimeout>>()

function consumePendingDelta(sessionId: string): string {
  const flushTimer = flushTimerBySession.get(sessionId)
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimerBySession.delete(sessionId)
  }
  const text = pendingDeltaBySession.get(sessionId) ?? ''
  pendingDeltaBySession.delete(sessionId)
  return text
}

function appendPendingDelta(sessionId: string, text: string): void {
  pendingDeltaBySession.set(
    sessionId,
    `${pendingDeltaBySession.get(sessionId) ?? ''}${text}`,
  )
}

function clearPendingDelta(sessionId: string): void {
  const flushTimer = flushTimerBySession.get(sessionId)
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimerBySession.delete(sessionId)
  }
  pendingDeltaBySession.delete(sessionId)
}

function consumePendingToolInputDelta(sessionId: string): string {
  const flushTimer = toolInputFlushTimerBySession.get(sessionId)
  if (flushTimer) {
    clearTimeout(flushTimer)
    toolInputFlushTimerBySession.delete(sessionId)
  }
  const text = pendingToolInputDeltaBySession.get(sessionId) ?? ''
  pendingToolInputDeltaBySession.delete(sessionId)
  return text
}

function appendPendingToolInputDelta(sessionId: string, text: string): void {
  pendingToolInputDeltaBySession.set(
    sessionId,
    `${pendingToolInputDeltaBySession.get(sessionId) ?? ''}${text}`,
  )
}

function clearPendingToolInputDelta(sessionId: string): void {
  const flushTimer = toolInputFlushTimerBySession.get(sessionId)
  if (flushTimer) {
    clearTimeout(flushTimer)
    toolInputFlushTimerBySession.delete(sessionId)
  }
  pendingToolInputDeltaBySession.delete(sessionId)
}

/**
 * 后台（异步）子 agent 的工具活动会带着 parentToolUseId 冒泡进主消息流，但
 * 渲染层把它们折叠进父 agent 卡片、不在主流单独显示（MessageList 的
 * childToolCallsByParent）。合并流式块时必须跳过这些"隐形"消息去看真正的上一
 * 条主流消息，否则主 agent 一段连续的 thinking / 正文会被它们切成好几块 ——
 * 块之间还什么都不显示（#1108）。
 */
function findStreamMergeTargetIndex(messages: UIMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const isBubbledChildActivity =
      (message.type === 'tool_use' || message.type === 'tool_result') &&
      Boolean(message.parentToolUseId)
    if (!isBubbledChildActivity) return index
  }
  return -1
}

function appendAssistantTextMessage(
  messages: UIMessage[],
  content: string,
  timestamp: number,
  model?: string,
  transcriptMessageId?: string,
): UIMessage[] {
  const trimmedContent = content.trim()
  if (!trimmedContent) return messages

  const lastIndex = findStreamMergeTargetIndex(messages)
  const last = lastIndex >= 0 ? messages[lastIndex] : undefined
  // Wake/reconnect replay can resend persisted assistant text without a
  // transcript id. Ignore chunks that are already present in the hydrated tail.
  if (
    last?.type === 'assistant_text' &&
    last.transcriptMessageId &&
    !transcriptMessageId &&
    last.content.trim().includes(trimmedContent)
  ) {
    return messages
  }
  // 这里曾经还有一道守卫：扫描整个 messages，只要某条 hydrated 回复与来文逐字相同
  // 就丢弃。它必须去掉 —— 内容相等原理上区分不了「重放」和「模型真的又答了一遍同样
  // 的话」。一轮里出现两次「好的」、两次「完成了」、两次同样的一行命令输出毫不稀奇，
  // 而 mergeRestoredTranscriptMessageIds 会按逐字相同把 transcript id 回填到 live
  // 消息上，于是第一条就成了第二条的毒药。用户眼看着流式输出完的回复会在
  // message_complete 时凭空消失，且没有任何路径能找回来。
  //
  // d39e82b62 试过把扫描限定在当前轮次，被 3a630db11 回退：同轮重复照样丢，而且
  // 尾部只要有一条 user_text 就让守卫彻底失效。换任何扫描边界都不成立。
  //
  // 真正挡住重放的是服务端按 uuid 去重（conversationService.isReplayedSdkMessage，
  // 与这道守卫同一个提交 de52656bb 加入）。那里的容量是 2000 条 uuid，而 de52656bb
  // 记录的最坏情况是 858 条消息重放 31 次 —— 858 < 2000，整个重放窗口都在集合里，
  // 逐条按身份挡掉。上面那道尾部子串守卫保留：它只在尾部仍是那条 hydrated 消息时
  // 才生效，够不到一轮之内被工具调用隔开的重复。
  const canMergeIntoLast =
    last?.type === 'assistant_text' &&
    (
      transcriptMessageId
        ? last.transcriptMessageId === transcriptMessageId
        : !last.transcriptMessageId
    )
  if (canMergeIntoLast) {
    const merged: UIMessage = {
      ...last,
      content: last.content + content,
      ...(model ?? last.model ? { model: model ?? last.model } : {}),
      ...(transcriptMessageId ?? last.transcriptMessageId
        ? { transcriptMessageId: transcriptMessageId ?? last.transcriptMessageId }
        : {}),
    }
    const next = [...messages]
    next[lastIndex] = merged
    return next
  }

  return [
    ...messages,
    {
      id: nextId(),
      type: 'assistant_text',
      content,
      timestamp,
      ...(transcriptMessageId ? { transcriptMessageId } : {}),
      ...(model ? { model } : {}),
    },
  ]
}

function extractCompactSummaryContent(content: unknown): string | null {
  if (typeof content !== 'string') return null
  const trimmed = content.trim()
  if (!trimmed.startsWith(COMPACT_SUMMARY_PREFIX)) return null

  let summary = trimmed.slice(COMPACT_SUMMARY_PREFIX.length).trim()
  for (const marker of COMPACT_SUMMARY_CUTOFFS) {
    const index = summary.indexOf(marker)
    if (index >= 0) {
      summary = summary.slice(0, index).trim()
    }
  }
  return summary || null
}

function compactMetadataFromUnknown(data: unknown): Pick<CompactSummaryMessage, 'trigger' | 'preTokens' | 'messagesSummarized'> {
  if (!data || typeof data !== 'object') return {}
  const record = data as Record<string, unknown>
  const trigger = record.trigger === 'manual' || record.trigger === 'auto'
    ? record.trigger
    : undefined
  const preTokens = typeof record.preTokens === 'number'
    ? record.preTokens
    : typeof record.pre_tokens === 'number'
      ? record.pre_tokens
      : undefined
  const messagesSummarized = typeof record.messagesSummarized === 'number'
    ? record.messagesSummarized
    : typeof record.messages_summarized === 'number'
      ? record.messages_summarized
      : undefined

  return {
    ...(trigger ? { trigger } : {}),
    ...(preTokens !== undefined ? { preTokens } : {}),
    ...(messagesSummarized !== undefined ? { messagesSummarized } : {}),
  }
}

function appendOrUpdateTailCompactSummary(
  messages: UIMessage[],
  update: Partial<Omit<CompactSummaryMessage, 'id' | 'type' | 'timestamp'>>,
  timestamp: number,
): UIMessage[] {
  // User messages can arrive between two status events for one compaction.
  const active = messages.findLastIndex(m => m.type === 'compact_summary' && m.phase === 'compacting')
  let existingIndex = active >= 0 ? active : messages.length - 1
  // The summary packet may follow a queued user message.
  if (active < 0 && update.summary) {
    let cursor = existingIndex
    while (cursor >= 0 && messages[cursor]?.type === 'user_text') cursor--
    const boundary = messages[cursor]
    if (boundary?.type === 'compact_summary' && !boundary.summary) existingIndex = cursor
  }
  const existingMessage = messages[existingIndex]
  if (existingMessage?.type === 'compact_summary' && (active >= 0 || update.phase !== 'compacting') &&
      !(update.boundaryId && existingMessage.boundaryId && update.boundaryId !== existingMessage.boundaryId)) {
    const existing = existingMessage
    const next: CompactSummaryMessage = {
      ...existing,
      ...update,
      title: update.title ?? existing.title,
      timestamp: existing.timestamp,
    }
    return [
      ...messages.slice(0, existingIndex),
      next,
      ...messages.slice(existingIndex + 1),
    ]
  }

  return [
    ...messages,
    {
      id: nextId(),
      type: 'compact_summary',
      title: update.title ?? 'Context compacted',
      ...update,
      timestamp,
    },
  ]
}

function dropPendingCompactSummaries(messages: UIMessage[]): UIMessage[] {
  const keep = (m: UIMessage) => m.type !== 'compact_summary' || m.phase !== 'compacting'
  return messages.every(keep) ? messages : messages.filter(keep)
}

function upsertBackgroundTaskMessage(
  messages: UIMessage[],
  task: BackgroundAgentTask,
  timestamp: number,
): UIMessage[] {
  const isSameTaskMessage = (message: UIMessage) =>
    message.type === 'background_task' &&
    (message.task.taskId === task.taskId ||
      (task.toolUseId && message.task.toolUseId === task.toolUseId))

  if (isAgentBackgroundTask(task)) {
    return messages.filter((message) => !isSameTaskMessage(message))
  }

  const existingIndex = messages.findIndex((message) =>
    isSameTaskMessage(message))
  if (existingIndex === -1) {
    return [...messages, {
      id: `background-task-${task.taskId}`,
      type: 'background_task',
      task,
      timestamp,
    }]
  }

  return messages.map((message, index) =>
    index === existingIndex && message.type === 'background_task'
      ? { ...message, task: { ...message.task, ...task }, timestamp: message.timestamp || timestamp }
      : message)
}

function buildBackgroundTaskSessionUpdate(
  session: PerSessionState,
  backgroundAgentTasks: Record<string, BackgroundAgentTask>,
  task: BackgroundAgentTask | undefined,
  timestamp: number,
): Partial<PerSessionState> {
  const messages = task
    ? upsertBackgroundTaskMessage(session.messages, task, timestamp)
    : session.messages

  return {
    backgroundAgentTasks,
    ...(messages !== session.messages ? { messages } : {}),
  }
}

function mergeBackgroundTaskMessages(
  messages: UIMessage[],
  tasks: Record<string, BackgroundAgentTask>,
): UIMessage[] {
  const merged = Object.values(tasks).reduce(
    (current, task) => upsertBackgroundTaskMessage(current, task, task.updatedAt),
    messages,
  )
  return [...merged].sort((a, b) => a.timestamp - b.timestamp)
}

function isAgentBackgroundTask(task: Pick<BackgroundAgentTask, 'taskType' | 'summary'>): boolean {
  if (task.taskType === 'local_agent' || task.taskType === 'remote_agent' || task.taskType === 'dream') {
    return true
  }
  return /^Agent (?:(?:"[^"]+" )?(completed|was stopped)|(?:"[^"]+" )?failed(?::|$))/.test(
    task.summary ?? '',
  )
}

function isCancellableSubagentTask(task: BackgroundAgentTask): boolean {
  return task.status === 'running' && (
    task.taskType === 'local_agent' || task.taskType === 'remote_agent'
  )
}

function shouldSuppressTaskNotificationResponse(session: PerSessionState): boolean {
  if (session.chatState !== 'idle') return false
  const lastMessage = session.messages[session.messages.length - 1]
  const hasVisibleActiveOutput =
    session.streamingText.trim().length > 0 ||
    Boolean(session.activeToolUseId)
  return !hasVisibleActiveOutput && lastMessage?.type !== 'user_text'
}

function mergeRestoredTerminalGoalEvents(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
): UIMessage[] {
  const existingKeys = new Set(messages
    .filter((message): message is Extract<UIMessage, { type: 'goal_event' }> =>
      message.type === 'goal_event')
    .map((message) => `${message.action}:${message.message ?? ''}:${message.objective ?? ''}`))

  const missingTerminalEvents = restoredMessages.filter((
    message,
  ): message is Extract<UIMessage, { type: 'goal_event' }> =>
    message.type === 'goal_event' &&
    (message.action === 'completed' || message.action === 'cleared') &&
    !existingKeys.has(`${message.action}:${message.message ?? ''}:${message.objective ?? ''}`))

  return missingTerminalEvents.length > 0
    ? [...messages, ...missingTerminalEvents]
    : messages
}

function mergeRestoredTranscriptMessageIds(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
): UIMessage[] {
  const restoredCandidates = restoredMessages.filter((
    message,
  ): message is Extract<UIMessage, { type: 'user_text' | 'assistant_text' }> =>
    (message.type === 'user_text' || message.type === 'assistant_text') &&
    typeof message.transcriptMessageId === 'string' &&
    message.transcriptMessageId.length > 0)

  if (restoredCandidates.length === 0) return messages

  const restoredIdentities = new Set(restoredCandidates.map((message) => (
    `${message.type}:${message.transcriptMessageId}`
  )))
  let restoredCursor = 0
  let changed = false
  const merged = messages.map((message) => {
    if (message.type !== 'user_text' && message.type !== 'assistant_text') {
      return message
    }
    if (message.transcriptMessageId) {
      if (
        message.type === 'user_text' &&
        (message.pending || message.optimisticQueued) &&
        restoredIdentities.has(`${message.type}:${message.transcriptMessageId}`)
      ) {
        const {
          pending: _pending,
          optimisticQueued: _optimisticQueued,
          ...confirmedMessage
        } = message
        changed = true
        return confirmedMessage
      }
      return message
    }

    const matchIndex = restoredCandidates.findIndex((candidate, index) =>
      index >= restoredCursor &&
      candidate.type === message.type &&
      candidate.content.trim() === message.content.trim())

    if (matchIndex === -1) return message

    restoredCursor = matchIndex + 1
    changed = true
    return {
      ...message,
      transcriptMessageId: restoredCandidates[matchIndex]!.transcriptMessageId,
    }
  })

  return changed ? merged : messages
}

function dropDuplicateTranscriptTextMessages(messages: UIMessage[]): UIMessage[] {
  const seen = new Set<string>()
  const deduped: UIMessage[] = []
  let changed = false

  for (const message of messages) {
    if (
      (message.type === 'user_text' || message.type === 'assistant_text') &&
      message.transcriptMessageId
    ) {
      const key = `${message.type}:${message.transcriptMessageId}:${message.content.trim()}`
      if (seen.has(key)) {
        changed = true
        continue
      }
      seen.add(key)
    }

    deduped.push(message)
  }

  return changed ? deduped : messages
}

type ParentLinkedToolMessage = Extract<
  UIMessage,
  { type: 'tool_use' | 'tool_result' }
>

type ParentLinkedToolMergeRecord = {
  toolUseId: string
  messageTypes: Set<ParentLinkedToolMessage['type']>
  liveMessages: Partial<
    Record<ParentLinkedToolMessage['type'], ParentLinkedToolMessage>
  >
}

function parentLinkedToolIdentity(message: UIMessage): {
  parentToolUseId: string
  originalToolUseId: string
  messageType: ParentLinkedToolMessage['type']
} | null {
  if (
    (message.type !== 'tool_use' && message.type !== 'tool_result') ||
    !message.parentToolUseId
  ) {
    return null
  }
  return {
    parentToolUseId: message.parentToolUseId,
    originalToolUseId: message.originalToolUseId ?? message.toolUseId,
    messageType: message.type,
  }
}

function mergeRestoredParentToolMessages(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
): UIMessage[] {
  const liveToolUseIds = new Set<string>()
  const recordsByParent = new Map<
    string,
    Map<string, ParentLinkedToolMergeRecord>
  >()

  for (const message of messages) {
    if (message.type === 'tool_use') liveToolUseIds.add(message.toolUseId)
    const identity = parentLinkedToolIdentity(message)
    if (!identity) continue
    const toolMessage = message as ParentLinkedToolMessage

    let parentRecords = recordsByParent.get(identity.parentToolUseId)
    if (!parentRecords) {
      parentRecords = new Map()
      recordsByParent.set(identity.parentToolUseId, parentRecords)
    }
    const existing = parentRecords.get(identity.originalToolUseId)
    if (existing) {
      existing.messageTypes.add(identity.messageType)
      existing.liveMessages[identity.messageType] = toolMessage
    } else {
      parentRecords.set(identity.originalToolUseId, {
        toolUseId: toolMessage.toolUseId,
        messageTypes: new Set([identity.messageType]),
        liveMessages: { [identity.messageType]: toolMessage },
      })
    }
  }

  const insertBefore = new Map<UIMessage, ParentLinkedToolMessage[]>()
  const insertAfter = new Map<UIMessage, ParentLinkedToolMessage[]>()
  const unanchored: ParentLinkedToolMessage[] = []

  for (const restoredMessage of restoredMessages) {
    const identity = parentLinkedToolIdentity(restoredMessage)
    if (!identity || !liveToolUseIds.has(identity.parentToolUseId)) continue

    let parentRecords = recordsByParent.get(identity.parentToolUseId)
    if (!parentRecords) {
      parentRecords = new Map()
      recordsByParent.set(identity.parentToolUseId, parentRecords)
    }
    const existing = parentRecords.get(identity.originalToolUseId)
    if (existing?.messageTypes.has(identity.messageType)) continue

    const restoredToolMessage = restoredMessage as ParentLinkedToolMessage
    const toolUseId = existing?.toolUseId ?? restoredToolMessage.toolUseId
    const recoveredMessage = toolUseId === restoredToolMessage.toolUseId
      ? restoredToolMessage
      : { ...restoredToolMessage, toolUseId }
    const counterpart = identity.messageType === 'tool_use'
      ? existing?.liveMessages.tool_result
      : existing?.liveMessages.tool_use

    if (counterpart) {
      const insertionMap = identity.messageType === 'tool_use'
        ? insertBefore
        : insertAfter
      const additions = insertionMap.get(counterpart) ?? []
      additions.push(recoveredMessage)
      insertionMap.set(counterpart, additions)
    } else {
      unanchored.push(recoveredMessage)
    }

    if (existing) {
      existing.messageTypes.add(identity.messageType)
    } else {
      parentRecords.set(identity.originalToolUseId, {
        toolUseId,
        messageTypes: new Set([identity.messageType]),
        liveMessages: {},
      })
    }
  }

  if (insertBefore.size === 0 && insertAfter.size === 0 && unanchored.length === 0) {
    return messages
  }

  const merged: UIMessage[] = []
  for (const message of messages) {
    merged.push(...(insertBefore.get(message) ?? []))
    merged.push(message)
    merged.push(...(insertAfter.get(message) ?? []))
  }
  merged.push(...unanchored)
  return merged
}

function hasConversationHistory(messages: UIMessage[]): boolean {
  return messages.some((message) => message.type !== 'error' && message.type !== 'background_task')
}

function mergeRestoredHistoryIntoLiveMessages(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
): UIMessage[] {
  // A runtime/configuration error can arrive during minimal bootstrap, before
  // the transcript is requested. Neither it nor restored task cards are
  // evidence of loaded conversation history.
  if (!hasConversationHistory(messages)) {
    const restoredIds = new Set(restoredMessages.map((message) => message.id))
    return [...restoredMessages, ...messages.filter((message) => !restoredIds.has(message.id))]
  }
  return mergeRestoredTerminalGoalEvents(
    mergeRestoredParentToolMessages(
      dropDuplicateTranscriptTextMessages(
        mergeRestoredTranscriptMessageIds(messages, restoredMessages),
      ),
      restoredMessages,
    ),
    restoredMessages,
  )
}

function messageIdentityKeys(message: UIMessage): string[] {
  const record = message as unknown as Record<string, unknown>
  const keys = [`${message.type}:id:${message.id}`]
  const transcriptMessageId = record.transcriptMessageId
  if (typeof transcriptMessageId === 'string') {
    keys.push(`${message.type}:transcript:${transcriptMessageId}`)
    return keys
  }

  const toolUseId = record.toolUseId
  if (typeof toolUseId === 'string') {
    keys.push(`${message.type}:tool:${toolUseId}`)
    return keys
  }

  const taskId = record.taskId
  if (typeof taskId === 'string') {
    keys.push(`${message.type}:task:${taskId}`)
    return keys
  }

  const content = record.content
  if (typeof content === 'string') {
    keys.push(`${message.type}:content:${JSON.stringify([content, record.timestamp])}`)
  }
  return keys
}

function mergePartialLiveMessagesIntoRestoredHistory(
  restoredMessages: UIMessage[],
  partialLiveMessages: UIMessage[],
): UIMessage[] {
  const mergedHistory = mergeRestoredHistoryIntoLiveMessages(
    restoredMessages,
    partialLiveMessages,
  )
  const mergedIdentities = new Set(mergedHistory.flatMap(messageIdentityKeys))
  const liveMessagesNotInHistory = partialLiveMessages.filter((message) =>
    !messageIdentityKeys(message).some((key) => mergedIdentities.has(key)),
  )
  const orderedMessages = [...mergedHistory]
  for (const message of liveMessagesNotInHistory) {
    // Epoch changes can leave a live item out of the retried transcript. Keep
    // it in chronological position when both sides carry timestamps; preserve
    // the existing append behavior for legacy items without one.
    if (typeof message.timestamp !== 'number') {
      orderedMessages.push(message)
      continue
    }
    const insertionIndex = orderedMessages.findIndex((candidate) =>
      typeof candidate.timestamp === 'number' && candidate.timestamp > message.timestamp,
    )
    if (insertionIndex === -1) orderedMessages.push(message)
    else orderedMessages.splice(insertionIndex, 0, message)
  }
  return orderedMessages
}

function needsTranscriptIdHydrationRetry(session: PerSessionState | undefined): boolean {
  if (!session || session.chatState !== 'idle') return false

  let currentTurnHasHydratedUser = false
  for (const message of session.messages) {
    if (message.type === 'user_text') {
      currentTurnHasHydratedUser = Boolean(message.transcriptMessageId)
      continue
    }
    if (
      currentTurnHasHydratedUser &&
      message.type === 'assistant_text' &&
      !message.transcriptMessageId
    ) {
      return true
    }
  }

  return false
}

function refreshCompletedTranscriptHistory(
  get: () => ChatStore,
  sessionId: string,
): void {
  void get().loadHistory(sessionId).then(() => {
    if (!needsTranscriptIdHydrationRetry(get().sessions[sessionId])) return
    setTimeout(() => {
      if (!needsTranscriptIdHydrationRetry(get().sessions[sessionId])) return
      void get().loadHistory(sessionId)
    }, 750)
  })
}

// A transcript replacement invalidates projections from the discarded tail.
// Otherwise includeProjectedAsks can recreate questions that no longer exist.
function reconcileReplacedTranscriptInteractions(
  session: PerSessionState,
  retainedMessages: UIMessage[],
): Partial<PerSessionState> {
  const retainedToolIds = new Set(retainedMessages.flatMap((message) =>
    message.type === 'tool_use' ? [message.toolUseId] : [],
  ))
  return {
    pendingPermission: null,
    pendingPermissions: {},
    pendingComputerUsePermission: null,
    pendingComputerUsePermissions: {},
    userDecisionSnapshot: session.userDecisionSnapshot
      ? {
          ...session.userDecisionSnapshot,
          decisions: session.userDecisionSnapshot.decisions.filter((decision) =>
            retainedToolIds.has(decision.decisionId)),
        }
      : undefined,
    userDecisionResponseAttempts: {},
  }
}

function retainTasksBeforeEdit(session: PerSessionState, index: number): Partial<PerSessionState> {
  const removed = new Set<string>()
  const removedTasks = new Set<string>()
  const retainedTools = new Set(session.messages.slice(0, index).flatMap(message =>
    message.type === 'tool_use' ? [message.toolUseId] : []))
  for (const message of session.messages.slice(index)) {
    if (message.type === 'tool_use') removed.add(message.toolUseId)
    if (message.type === 'background_task' &&
        !(message.task.toolUseId && retainedTools.has(message.task.toolUseId))) {
      removedTasks.add(message.task.taskId)
    }
  }
  const tasks = Object.entries(session.backgroundAgentTasks ?? {}).filter(([id, task]) =>
    task.status === 'running' || (!removedTasks.has(id) && !(task.toolUseId && removed.has(task.toolUseId))))
  return {
    backgroundAgentTasks: Object.fromEntries(tasks),
    agentTaskNotifications: Object.fromEntries(Object.entries(session.agentTaskNotifications).filter(
      ([toolId, task]) => !removed.has(toolId) && !removedTasks.has(task.taskId))),
  }
}

function reconcileCompletedTranscriptHistory(
  get: () => ChatStore,
  sessionId: string,
  replaceHistory: boolean,
): void {
  if (!replaceHistory) {
    refreshCompletedTranscriptHistory(get, sessionId)
    return
  }

  const session = get().sessions[sessionId]
  if (!session) return
  void get().reloadHistory(sessionId, {
    messages: session.messages,
    backgroundAgentTasks: session.backgroundAgentTasks,
  })
}

function normalizeMemoryEventFiles(data: unknown): MemoryEventFile[] {
  if (!data || typeof data !== 'object') return []
  const writtenPaths = (data as { writtenPaths?: unknown }).writtenPaths
  if (!Array.isArray(writtenPaths)) return []
  return writtenPaths
    .filter((path): path is string => typeof path === 'string' && path.trim().length > 0)
    .map((path) => ({ path, action: 'saved' as const }))
}

function normalizeMemoryTeamCount(data: unknown): number | undefined {
  if (!data || typeof data !== 'object') return undefined
  const teamCount = (data as { teamCount?: unknown }).teamCount
  return typeof teamCount === 'number' && Number.isFinite(teamCount)
    ? teamCount
    : undefined
}

function normalizeNotificationPreview(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~>#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildAgentCompletionNotification(
  sessionId: string,
  messages: UIMessage[],
  text: string,
): { title: string; body: string; dedupeKey: string } | null {
  const preview = normalizeNotificationPreview(text)
  if (!preview) return null

  const lastAssistant = [...messages].reverse().find((message) => message.type === 'assistant_text')
  const suffix = preview.length > AGENT_COMPLETION_NOTIFICATION_PREVIEW_CHARS ? '...' : ''
  return {
    title: 'Claude Code Haha 已完成回复',
    body: preview.slice(0, AGENT_COMPLETION_NOTIFICATION_PREVIEW_CHARS) + suffix,
    dedupeKey: `agent-completion:${sessionId}:${lastAssistant?.id ?? Date.now()}`,
  }
}

/** Helper: immutably update a specific session within the sessions record */
function updateSessionIn(
  sessions: Record<string, PerSessionState>,
  sessionId: string,
  updater: (s: PerSessionState) => Partial<PerSessionState>,
): Record<string, PerSessionState> {
  const session = sessions[sessionId]
  if (!session) return sessions
  return { ...sessions, [sessionId]: { ...session, ...updater(session) } }
}

type SlashCommandState = PerSessionState['slashCommands'][number]

function normalizeSlashCommand(command: unknown): SlashCommandState | null {
  if (!command || typeof command !== 'object') return null
  const candidate = command as {
    name?: unknown
    description?: unknown
    argumentHint?: unknown
    kind?: unknown
    source?: unknown
  }
  if (typeof candidate.name !== 'string' || !candidate.name) return null
  const kind: SlashCommandKind | undefined =
    candidate.kind === 'command' || candidate.kind === 'skill' || candidate.kind === 'agent'
      ? candidate.kind
      : undefined
  const source: SlashCommandSource | undefined =
    candidate.source === 'user' || candidate.source === 'project' || candidate.source === 'plugin'
      ? candidate.source
      : undefined
  return {
    name: candidate.name,
    description: typeof candidate.description === 'string' ? candidate.description : '',
    ...(typeof candidate.argumentHint === 'string' && candidate.argumentHint
      ? { argumentHint: candidate.argumentHint }
      : {}),
    ...(kind ? { kind } : {}),
    ...(source ? { source } : {}),
  }
}

function normalizeSlashCommandList(commands: ReadonlyArray<unknown>): SlashCommandState[] {
  return commands
    .map(normalizeSlashCommand)
    .filter((command): command is SlashCommandState => command !== null)
}

function mergeSlashCommandUpdates(
  current: ReadonlyArray<SlashCommandState>,
  incoming: ReadonlyArray<SlashCommandState>,
): SlashCommandState[] {
  const merged = new Map<string, SlashCommandState>()
  for (const command of current) {
    if (command.name) merged.set(command.name, command)
  }
  for (const command of incoming) {
    if (!command.name) continue
    const currentCommand = merged.get(command.name)
    merged.set(command.name, {
      ...currentCommand,
      ...command,
      ...(command.kind ?? currentCommand?.kind
        ? { kind: command.kind ?? currentCommand?.kind }
        : {}),
      ...(command.source ?? currentCommand?.source
        ? { source: command.source ?? currentCommand?.source }
        : {}),
    })
  }
  return [...merged.values()]
}

function readUsageToken(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function summarizeTokenUsageFromHistory(messages: MessageEntry[]): TokenUsage | null {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheCreationTokens = 0

  for (const message of messages) {
    const usage = message.usage
    if (!usage) continue
    inputTokens += readUsageToken(usage.input_tokens)
    outputTokens += readUsageToken(usage.output_tokens)
    cacheReadTokens += readUsageToken(usage.cache_read_input_tokens)
    cacheCreationTokens += readUsageToken(usage.cache_creation_input_tokens)
  }

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) {
    return null
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cacheReadTokens > 0 ? { cache_read_tokens: cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cache_creation_tokens: cacheCreationTokens } : {}),
  }
}

/** Soft byte budget for one history page (UTF-8 JSON of messages). Local and bridge share this. */

const backgroundHistoryBackfillInFlight = new Set<string>()

function scheduleBackgroundHistoryBackfill(
  get: () => ChatStore,
  sessionId: string,
) {
  if (backgroundHistoryBackfillInFlight.has(sessionId)) return
  backgroundHistoryBackfillInFlight.add(sessionId)
  void (async () => {
    try {
      while (true) {
        const session = get().sessions[sessionId]
        if (!session) return
        if (session.historyStatus !== 'ready') return
        if (!session.historyHasMoreBefore || !session.historyBeforeId) return
        if (session.historyLoadingOlder) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          continue
        }
        const beforeId = session.historyBeforeId
        await get().loadOlderHistory(sessionId)
        const after = get().sessions[sessionId]
        // Stop if nothing advanced to avoid a tight loop on sticky cursors.
        if (!after || after.historyBeforeId === beforeId) return
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    } finally {
      backgroundHistoryBackfillInFlight.delete(sessionId)
    }
  })()
}

const HISTORY_PAGE_MAX_BYTES = 2 * 1024 * 1024

async function fetchAndMapSessionHistory(
  sessionId: string,
  options?: { maxBytes?: number; beforeId?: string; paged?: boolean },
) {
  const paged = options?.paged !== false
  const params = paged
    ? {
        maxBytes: options?.maxBytes ?? HISTORY_PAGE_MAX_BYTES,
        ...(options?.beforeId ? { beforeId: options.beforeId } : {}),
      }
    : undefined
  const {
    messages,
    taskNotifications,
    transcriptMessageCount,
    revision,
    compactCount,
    hasMoreBefore,
    nextBeforeId,
  } = await sessionsApi.getMessages(sessionId, params)
  const uiMessages = mapHistoryMessagesToUiMessages(messages)
  const restoredNotifications = {
    ...reconstructAgentNotifications(messages),
    ...agentNotificationRecordFromList(taskNotifications ?? []),
  }
  return {
    transcriptMessageCount,
    revision,
    compactCount,
    hasMoreBefore: hasMoreBefore === true,
    nextBeforeId: nextBeforeId ?? null,
    rawMessages: messages,
    uiMessages,
    activeGoal: deriveActiveGoalFromMessages(uiMessages),
    restoredNotifications,
    restoredBackgroundTasks: backgroundTaskRecordFromNotifications(Object.values(restoredNotifications)),
    lastTodos: extractLastTodoWriteFromHistory(messages),
    hasMessagesAfterTaskCompletion: hasUserMessagesAfterTaskCompletion(messages),
    tokenUsage: summarizeTokenUsageFromHistory(messages),
  }
}

function historyMessageKey(message: UIMessage): string {
  if ('transcriptMessageId' in message && typeof message.transcriptMessageId === 'string' && message.transcriptMessageId) {
    return message.transcriptMessageId
  }
  return message.id
}

/** Keep already-loaded older messages when a newer page refresh arrives. */
function retainOlderLoadedHistory(
  existing: UIMessage[],
  pageMessages: UIMessage[],
): UIMessage[] {
  if (existing.length === 0) return pageMessages
  if (pageMessages.length === 0) return existing
  const pageKeys = new Set(pageMessages.map(historyMessageKey))
  const oldestPageTimestamp = pageMessages[0]?.timestamp
  const retained: UIMessage[] = []
  for (const message of existing) {
    const key = historyMessageKey(message)
    if (pageKeys.has(key)) continue
    if (
      oldestPageTimestamp !== undefined &&
      typeof message.timestamp === 'number' &&
      message.timestamp > oldestPageTimestamp
    ) {
      // Live/newer than the restored page window — keep via normal live merge paths instead.
      continue
    }
    retained.push(message)
  }
  return [...retained, ...pageMessages]
}

const historyLoadsInFlight = new Map<string, Promise<void>>()
const historyLoadTranscriptBaseInFlight = new Map<string, boolean>()
const historyTranscriptBaseFollowups = new Map<string, Promise<void>>()
const historyReloadGenerations = new Map<string, number>()

const HISTORY_LOAD_ABORT_RETRY_DELAY_MS = 150
const HISTORY_LOAD_ABORT_MAX_RETRIES = 5
const historyLoadAbortRetries = new Map<string, number>()

// A history load aborted by a concurrent task mutation (epoch bump) must be
// retried even when live events already added partial conversation messages.
// The normal history merge preserves those messages. Stop only when history is
// already known to be ready, and bound retries so a stream of task events cannot
// spin the fetch loop forever.
function scheduleAbortedHistoryLoadRetry(get: () => ChatStore, sessionId: string): void {
  const session = get().sessions[sessionId]
  if (!session || session.historyStatus === 'ready') return
  const attempts = (historyLoadAbortRetries.get(sessionId) ?? 0) + 1
  if (attempts > HISTORY_LOAD_ABORT_MAX_RETRIES) return
  historyLoadAbortRetries.set(sessionId, attempts)
  setTimeout(() => {
    const current = get().sessions[sessionId]
    if (!current || current.historyStatus === 'ready' || current.historyStatus === 'loading') return
    void get().loadHistory(sessionId, { forceTranscriptBase: true })
  }, HISTORY_LOAD_ABORT_RETRY_DELAY_MS)
}

function shouldPrewarmSession(sessionId: string): boolean {
  const knownSession = useSessionStore.getState().sessions.find((session) => session.id === sessionId)
  return knownSession?.messageCount === 0
}

const USER_DECISION_WATCHDOG_MS = 10_000

function reanchorStreamAttemptBoundary(
  session: Pick<PerSessionState, 'messages' | 'streamAttemptStartIndex'>,
  messages: UIMessage[],
): number | undefined {
  if (session.streamAttemptStartIndex === undefined) return undefined
  const oldBoundary = Math.max(
    0,
    Math.min(session.streamAttemptStartIndex, session.messages.length),
  )
  if (oldBoundary === 0) return 0

  const anchorId = session.messages[oldBoundary - 1]?.id
  if (!anchorId) return messages.length
  const anchorIndex = messages.findIndex((message) => message.id === anchorId)
  // Losing the anchor must fail toward preserving visible output. The next
  // running snapshot may retain a stale partial, but must not delete a prior
  // completed reply based on an index whose meaning changed during hydration.
  return anchorIndex >= 0 ? anchorIndex + 1 : messages.length
}

function scheduleLegacyAskPermissionWatchdog(
  set: StoreApi<ChatStore>['setState'],
  sessionId: string,
  requestId: string,
  toolUseId: string | undefined,
  responseAttemptId: string,
): void {
  setTimeout(() => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        const pendingPermissions = getPendingPermissionRecord(session)
        const current = pendingPermissions[requestId]
        if (
          session.connectionState !== 'connected' ||
          session.connectionSnapshotReady === false ||
          current?.toolName !== 'AskUserQuestion' ||
          current.toolUseId !== toolUseId ||
          current.responseState !== 'submitting' ||
          current.responseAttemptId !== responseAttemptId
        ) return {}

        const resyncPermission: PendingPermission = {
          ...current,
          responseState: 'resync',
        }
        pendingPermissions[requestId] = resyncPermission
        return {
          pendingPermissions,
          pendingPermission: session.pendingPermission?.requestId === requestId
            ? resyncPermission
            : session.pendingPermission ?? resyncPermission,
        }
      }),
    }))
  }, USER_DECISION_WATCHDOG_MS)
}

function scheduleUserDecisionWatchdog(
  set: StoreApi<ChatStore>['setState'],
  sessionId: string,
  decisionId: string,
  expectedAttempt: UserDecisionResponseAttempt,
  expectedState: 'submitting' | 'accepted',
): void {
  setTimeout(() => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        const attempts = session.userDecisionResponseAttempts ?? {}
        const current = attempts[decisionId]
        if (
          session.connectionState !== 'connected' ||
          current !== expectedAttempt ||
          current.attemptId !== expectedAttempt.attemptId ||
          current.state !== expectedState ||
          current.manualVerifyUsed !== expectedAttempt.manualVerifyUsed
        ) return {}

        const verificationTimedOut =
          expectedState === 'submitting' && current.manualVerifyUsed === true
        const nextAttempt: UserDecisionResponseAttempt = Object.freeze({
          attemptId: current.attemptId,
          response: current.response,
          state: verificationTimedOut || expectedState === 'accepted'
            ? 'rejected'
            : 'indeterminate',
          nextAction: verificationTimedOut || expectedState === 'accepted'
            ? 'resync'
            : 'verify_same_attempt',
          ...(current.manualVerifyUsed ? { manualVerifyUsed: true } : {}),
        })
        return {
          userDecisionResponseAttempts: {
            ...attempts,
            [decisionId]: nextAttempt,
          },
        }
      }),
    }))
  }, USER_DECISION_WATCHDOG_MS)
}

export const useChatStore = create<ChatStore>((set, get) => ({
  sessions: {},

  getSession: (sessionId) => get().sessions[sessionId] ?? createDefaultSessionState(),

  connectToSession: (sessionId, options) => {
    if (!options?.minimalBootstrap) {
      void useCLITaskStore.getState().fetchSessionTasks(sessionId)
    }

    const existing = get().sessions[sessionId]
    if (existing && existing.connectionState !== 'disconnected') {
      if (
        (existing.historyStatus === 'idle' || existing.historyStatus === 'error') &&
        !options?.minimalBootstrap
      ) {
        void get().loadHistory(sessionId)
      }
      return
    }

    set((s) => ({
      sessions: {
        ...s.sessions,
        [sessionId]: {
          ...createDefaultSessionState(),
          connectionState: 'connecting',
          connectionSnapshotReady: false,
          userDecisionSnapshot: undefined,
          userDecisionResponseAttempts: existing?.userDecisionResponseAttempts ?? {},
          messages: existing?.messages ?? [],
          // Keep paged history window + cursors across disconnect/reconnect.
          // Closing a tab still goes through disconnectSession and deletes state.
          ...(existing?.messages?.length
            ? {
                historyStatus: existing.historyStatus ?? 'idle',
                historyError: existing.historyError ?? null,
                historyHasMoreBefore: existing.historyHasMoreBefore === true,
                historyBeforeId: existing.historyBeforeId ?? null,
                historyLoadingOlder: false,
              }
            : {}),
          activeGoal: existing?.activeGoal ?? null,
          composerDraft: existing?.composerDraft ?? null,
          repositoryLaunchDraft: existing?.repositoryLaunchDraft ?? null,
          queuedUserMessages: existing?.queuedUserMessages ?? [],
          confirmedRuntimeConfig: existing?.confirmedRuntimeConfig,
          pendingRuntimeConfig: existing?.pendingRuntimeConfig,
          runtimeConfigError: existing?.runtimeConfigError,
          runtimeConfigTimer: existing?.runtimeConfigTimer,
          runtimeGuideMessageId: existing?.runtimeGuideMessageId,
          dismissedPermissionWarningMode: existing?.dismissedPermissionWarningMode,
          backgroundAgentTasks: existing?.backgroundAgentTasks ?? {},
          agentTaskNotifications: existing?.agentTaskNotifications ?? {},
        },
      },
    }))

    wsManager.clearHandlers(sessionId)
    wsManager.connect(sessionId)
    wsManager.onConnectionState(sessionId, (connectionState) => {
      if (!get().sessions[sessionId]) return
      set((s) => ({
        sessions: updateSessionIn(s.sessions, sessionId, (session) => {
          const leftConnected = session.connectionState === 'connected' &&
            connectionState !== 'connected'
          return {
            connectionState,
            connectionSnapshotReady: false,
            userDecisionSnapshot: undefined,
            userDecisionResponseAttempts: leftConnected
              ? resyncInFlightUserDecisionAttempts(
                  session.userDecisionResponseAttempts,
                )
              : session.userDecisionResponseAttempts,
            stoppingBackgroundTaskIds:
              connectionState === 'connected' || session.stopAllSubagentsRequested
                ? session.stoppingBackgroundTaskIds
                : {},
          }
        }),
      }))
    })
    let receivedConnected = false
    wsManager.onMessage(sessionId, (msg) => {
      if (msg.type === 'connected') {
        set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({
          connectionState: 'connected',
          connectionSnapshotReady: false,
          userDecisionSnapshot: undefined,
        })) }))
        const session = get().sessions[sessionId]
        if (receivedConnected && (session?.pendingRuntimeConfig || session?.runtimeConfigError)) {
          const desired = useSessionRuntimeStore.getState().selections[sessionId]
          if (desired) get().setSessionRuntime(sessionId, desired)
        }
        receivedConnected = true
      }
      get().handleServerMessage(sessionId, msg)
    })

    const runtimeSelection = useSessionRuntimeStore.getState().selections[sessionId]
    if (runtimeSelection && options?.applyRuntimeSelection !== false) {
      get().setSessionRuntime(sessionId, runtimeSelection)
    }
    if (
      options?.prewarm !== false &&
      !sessionId.startsWith('__') &&
      !useTeamStore.getState().getMemberBySessionId(sessionId) &&
      shouldPrewarmSession(sessionId)
    ) {
      wsManager.send(sessionId, { type: 'prewarm_session' })
    }

    if (!options?.minimalBootstrap) {
      const restored = get().sessions[sessionId]
      if (
        restored?.historyStatus === 'ready' &&
        (restored.messages?.length ?? 0) > 0
      ) {
        // Reconnect with an already-paged window: keep cache/cursors, only backfill.
        scheduleBackgroundHistoryBackfill(get, sessionId)
      } else {
        get().loadHistory(sessionId)
      }
      sessionsApi.getSlashCommands(sessionId)
        .then(({ commands }) => {
          if (get().sessions[sessionId]) {
            set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({ slashCommands: commands })) }))
          }
        })
        .catch(() => {
          if (get().sessions[sessionId]) {
            set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({ slashCommands: [] })) }))
          }
        })
    }
  },

  disconnectSession: (sessionId) => {
    const session = get().sessions[sessionId]
    if (session?.elapsedTimer) clearInterval(session.elapsedTimer)
    if (session?.runtimeConfigTimer) clearTimeout(session.runtimeConfigTimer)
    useSessionRuntimeStore.getState().setPending(sessionId, false)
    if (pendingDeltaBySession.has(sessionId)) {
      const text = consumePendingDelta(sessionId)
      set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, (sess) => ({ streamingText: sess.streamingText + text })) }))
    }
    clearPendingToolInputDelta(sessionId)
    clearPendingTaskToolUseIds(sessionId)
    clearPendingToolParentUseIds(sessionId)
    wsManager.disconnect(sessionId)
    set((s) => {
      const { [sessionId]: _, ...rest } = s.sessions
      return { sessions: rest }
    })
  },

  sendMessage: (sessionId, content, attachments, options) => {
    const runtimeState = get().sessions[sessionId]
    if (runtimeState?.chatState === 'idle'
        && (runtimeState.pendingRuntimeConfig || runtimeState.runtimeConfigError)) return false
    const isMemberSession = !!useTeamStore.getState().getMemberBySessionId(sessionId)
    const messageUuid = isMemberSession
      ? undefined
      : options?.messageUuid ?? createMessageUuid()
    const hideDisplayContent = !isMemberSession && options?.hideDisplayContent === true
    const userFacingContent =
      hideDisplayContent
        ? ''
        : options?.displayContent?.trim() || content.trim()
    const modelFacingContent = buildModelContent(content, attachments)
    const visibleAttachments = options?.displayAttachments ?? attachments
    const uiAttachments: UIAttachment[] | undefined =
      visibleAttachments && visibleAttachments.length > 0
        ? visibleAttachments.map((a) => ({
            type: a.type,
            name: a.name || a.path || a.mimeType || a.type,
            path: a.path,
            data: a.data,
            mimeType: a.mimeType,
            lineStart: a.lineStart,
            lineEnd: a.lineEnd,
            diffSide: a.diffSide,
            hunkId: a.hunkId,
            note: a.note,
            quote: a.quote,
            selectionNumber: a.selectionNumber,
          }))
        : undefined

    const taskStore = useCLITaskStore.getState()
    const sessionTasks = taskStore.sessionId === sessionId ? taskStore.tasks : []
    const allTasksDone = sessionTasks.length > 0 && sessionTasks.every((t) => t.status === 'completed')
    const completedTaskSummary = allTasksDone
      ? sessionTasks.map((t) => ({ id: t.id, subject: t.subject, status: t.status, activeForm: t.activeForm }))
      : []

    if (!isMemberSession) {
      updateOptimisticSessionTitle(sessionId, userFacingContent || content.trim())
    }

    set((s) => {
      const session = s.sessions[sessionId] ?? createDefaultSessionState()
      const bufferedDelta = consumePendingDelta(sessionId)
      const pendingAssistantText = `${session.streamingText}${bufferedDelta}`
      const now = Date.now()
      const replaceFromIndex = options?.replaceFromMessageId
        ? session.messages.findIndex((message) => message.id === options.replaceFromMessageId)
        : -1
      const retainedMessages = replaceFromIndex >= 0
        ? session.messages.slice(0, replaceFromIndex)
        : session.messages

      const newMessages = replaceFromIndex < 0 && pendingAssistantText.trim()
        ? appendAssistantTextMessage(retainedMessages, pendingAssistantText, now)
        : [...retainedMessages]
      const previousSummary = [...newMessages].reverse().find((message) => message.type === 'task_summary')
      const alreadySummarized = previousSummary?.type === 'task_summary' &&
        JSON.stringify(previousSummary.tasks) === JSON.stringify(completedTaskSummary)
      if (!isMemberSession && allTasksDone && !alreadySummarized) {
        newMessages.push({
          id: nextId(),
          type: 'task_summary',
          tasks: completedTaskSummary,
          timestamp: now,
        })
      }
      newMessages.push({
        id: nextId(),
        type: 'user_text',
        content: userFacingContent,
        ...(messageUuid ? { transcriptMessageId: messageUuid } : {}),
        ...(userFacingContent !== modelFacingContent ? { modelContent: modelFacingContent } : {}),
        attachments: isMemberSession ? undefined : uiAttachments,
        timestamp: now,
        pending: true,
      })

      if (!isMemberSession && session.elapsedTimer) clearInterval(session.elapsedTimer)

      const timer = !isMemberSession
        ? setInterval(() => {
            set((st) => ({ sessions: updateSessionIn(st.sessions, sessionId, (sess) => ({ elapsedSeconds: sess.elapsedSeconds + 1 })) }))
          }, 1000)
        : null

      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            ...(replaceFromIndex >= 0
              ? {
                  ...reconcileReplacedTranscriptInteractions(session, retainedMessages),
                  ...retainTasksBeforeEdit(session, replaceFromIndex),
                }
              : {}),
            messages: newMessages,
            chatState: 'thinking',
            historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
            elapsedSeconds: 0,
            suppressNextTaskNotificationResponse: false,
            // Editing a sent prompt has already truncated the server transcript.
            // Replace from persisted history when the new turn completes so any
            // non-message state removed by the rewind is reconciled as well.
            replaceHistoryOnCompletion: Boolean(options?.replaceFromMessageId),
            streamingText: '',
            streamingResponseChars: 0,
            // The optimistic user message is the boundary before any output of
            // this new turn. A reconnect can arrive before status.attemptStart;
            // it must never reuse the preceding turn's stream boundary.
            streamAttemptStartIndex: newMessages.length,
            streamAttemptStartResponseChars: 0,
            statusVerb: isMemberSession ? '' : randomSpinnerVerb(),
            apiRetry: null,
            streamingFallback: null,
            elapsedTimer: timer,
            connectionState: isMemberSession ? 'connected' : session.connectionState,
          },
        },
      }
    })

    if (isMemberSession) {
      void useTeamStore.getState().sendMessageToMember(sessionId, userFacingContent)
        .catch((err) => {
          set((s) => ({
            sessions: updateSessionIn(s.sessions, sessionId, (session) => ({
              chatState: 'idle',
              messages: [
                ...session.messages,
                {
                  id: nextId(),
                  type: 'error',
                  message: err instanceof Error ? err.message : String(err),
                  code: 'TEAM_MEMBER_MESSAGE_FAILED',
                  timestamp: Date.now(),
                },
              ],
            })),
          }))
        })
      return
    }

    wsManager.send(sessionId, { type: 'user_message', messageUuid, content, attachments })
  },

  respondToPermission: (sessionId, requestId, allowed, options) => {
    const currentSession = get().sessions[sessionId]
    const pendingPermission = getPendingPermission(currentSession, requestId)
    // AskUserQuestion keeps its card until an authoritative server event settles it.
    // Other permission dialogs retain their existing optimistic cleanup in this phase.
    const keepUntilResolved = pendingPermission?.toolName === 'AskUserQuestion'
    if (keepUntilResolved) {
      if (pendingPermission.toolUseId) {
        const interaction = selectAskUserDecisionInteraction(
          currentSession,
          pendingPermission.toolUseId,
        )
        if (
          interaction.mode !== 'editing' ||
          interaction.channel !== 'legacy' ||
          interaction.requestId !== requestId
        ) return 'not-dispatched'
      } else if (
        currentSession?.connectionSnapshotReady === false ||
        currentSession?.userDecisionSnapshot?.userDecisionResponseProtocol ===
          'orphaned-permission-v1' ||
        pendingPermission.responseState === 'submitting'
      ) {
        // Old permission streams may omit toolUseId. Keep that compatibility
        // only while no modern decision route has been advertised.
        return 'not-dispatched'
      }
    }

    const response = {
      type: 'permission_response',
      requestId,
      allowed,
      ...(options?.rule ? { rule: options.rule } : {}),
      ...(options?.updatedInput ? { updatedInput: options.updatedInput } : {}),
      ...(options?.denyMessage ? { denyMessage: options.denyMessage } : {}),
      ...(options?.permissionUpdates?.length ? { permissionUpdates: options.permissionUpdates } : {}),
    } as const

    if (keepUntilResolved) {
      if (!wsManager.sendIfOpen(sessionId, response)) return 'not-dispatched'
      const responseAttemptId = createMessageUuid()
      let watchdogArmed = false
      set((s) => ({
        sessions: updateSessionIn(s.sessions, sessionId, (session) => {
          const pendingPermissions = getPendingPermissionRecord(session)
          const current = pendingPermissions[requestId]
          if (!current || current.toolName !== 'AskUserQuestion') return {}

          const submittingPermission: PendingPermission = {
            ...current,
            responseState: 'submitting',
            responseAttemptId,
          }
          watchdogArmed = true
          pendingPermissions[requestId] = submittingPermission
          return {
            pendingPermissions,
            pendingPermission: session.pendingPermission?.requestId === requestId
              ? submittingPermission
              : session.pendingPermission ?? submittingPermission,
            chatState: 'permission_pending',
          }
        }),
      }))
      if (watchdogArmed) {
        scheduleLegacyAskPermissionWatchdog(
          set,
          sessionId,
          requestId,
          pendingPermission.toolUseId,
          responseAttemptId,
        )
      }
      return 'dispatched'
    }

    wsManager.send(sessionId, response)
    set((s) => ({
      sessions: updateSessionIn(s.sessions, sessionId, (session) => {
        const pendingPermissions = getPendingPermissionRecord(session)
        delete pendingPermissions[requestId]
        const remainingPermissions = Object.values(pendingPermissions)

        return {
          pendingPermissions,
          pendingPermission: remainingPermissions[remainingPermissions.length - 1] ?? null,
          chatState: remainingPermissions.length > 0 ||
            Object.keys(getPendingComputerUsePermissionRecord(session)).length > 0
            ? 'permission_pending'
            : allowed ? 'tool_executing' : 'idle',
        }
      }),
    }))
    return 'dispatched'
  },

  respondToUserDecision: (sessionId, decisionId, response) => {
    let attemptId: string | undefined
    let claimed = false
    let previousAttempt: UserDecisionResponseAttempt | undefined
    let responseToSend: UserDecisionResponse | undefined
    let dispatchedAttempt: UserDecisionResponseAttempt | undefined

    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        const snapshot = session.userDecisionSnapshot
        const previous = session.userDecisionResponseAttempts?.[decisionId]
        const interaction = selectAskUserDecisionInteraction(session, decisionId)
        if (
          snapshot?.userDecisionResponseProtocol !==
            'orphaned-permission-v1' ||
          (
            interaction.mode !== 'editing' &&
            interaction.mode !== 'retryable' &&
            interaction.mode !== 'verifiable'
          ) ||
          (
            interaction.mode === 'editing' &&
            interaction.channel !== 'modern'
          )
        ) return {}

        previousAttempt = previous
        if (interaction.mode === 'verifiable') {
          if (previousAttempt?.nextAction !== 'verify_same_attempt') return {}
          attemptId = previousAttempt.attemptId
          responseToSend = previousAttempt.response
        } else if (interaction.mode === 'retryable') {
          if (previousAttempt?.nextAction !== 'retry_new_attempt') return {}
          attemptId = createMessageUuid()
          responseToSend = previousAttempt.response
        } else {
          if (previousAttempt && previousAttempt.nextAction !== 'edit_response') return {}
          attemptId = createMessageUuid()
          responseToSend = freezeUserDecisionResponse(response)
        }
        const nextAttempt: UserDecisionResponseAttempt = Object.freeze({
          attemptId: attemptId!,
          response: responseToSend,
          state: 'submitting',
          ...(interaction.mode === 'verifiable' ? { manualVerifyUsed: true } : {}),
        })
        dispatchedAttempt = nextAttempt
        claimed = true
        return {
          userDecisionResponseAttempts: {
            ...(session.userDecisionResponseAttempts ?? {}),
            [decisionId]: nextAttempt,
          },
        }
      }),
    }))
    if (!claimed || !attemptId || !responseToSend) return 'not-dispatched'

    const dispatched = wsManager.sendIfOpen(sessionId, {
        type: 'user_decision_response',
        decisionId,
        attemptId,
        response: responseToSend,
      })
    if (!dispatched) {
      set((state) => ({
        sessions: updateSessionIn(state.sessions, sessionId, (session) => {
          const attempts = session.userDecisionResponseAttempts ?? {}
          if (attempts[decisionId]?.attemptId !== attemptId) return {}
          const nextAttempts = { ...attempts }
          if (previousAttempt) nextAttempts[decisionId] = previousAttempt
          else delete nextAttempts[decisionId]
          return { userDecisionResponseAttempts: nextAttempts }
        }),
      }))
      return 'not-dispatched'
    }
    scheduleUserDecisionWatchdog(
      set,
      sessionId,
      decisionId,
      dispatchedAttempt!,
      'submitting',
    )
    return 'dispatched'
  },

  resyncUserDecision: (sessionId, decisionId) => {
    const session = get().sessions[sessionId]
    const interaction = selectAskUserDecisionInteraction(session, decisionId)
    if (
      interaction.mode !== 'resync' &&
      !(interaction.mode === 'blocked' && interaction.recoverable)
    ) {
      return 'not-dispatched'
    }

    // `sync_state` refreshes only the turn state. A normal reconnect is the
    // existing protocol path that rebuilds the authoritative Ask projection.
    // Keep the attempt frozen until that fresh, complete snapshot arrives.
    return wsManager.forceReconnect(sessionId) ? 'dispatched' : 'not-dispatched'
  },

  respondToComputerUsePermission: (sessionId, requestId, response) => {
    wsManager.send(sessionId, {
      type: 'computer_use_permission_response',
      requestId,
      response,
    })
    set((s) => ({
      sessions: updateSessionIn(s.sessions, sessionId, (session) => {
        const pendingComputerUsePermissions = getPendingComputerUsePermissionRecord(session)
        delete pendingComputerUsePermissions[requestId]
        const remainingPermissions = Object.values(pendingComputerUsePermissions)

        return {
          pendingComputerUsePermissions,
          pendingComputerUsePermission: getCurrentComputerUsePermission(
            pendingComputerUsePermissions,
            session.pendingComputerUsePermission,
          ),
          chatState: Object.keys(getPendingPermissionRecord(session)).length > 0 ||
            remainingPermissions.length > 0
            ? 'permission_pending'
            : response.userConsented === false ? 'idle' : 'tool_executing',
        }
      }),
    }))
  },

  setSessionRuntime: (sessionId, selection) => {
    const requestId = createMessageUuid()
    const previous = get().sessions[sessionId]
    const confirmed = previous?.confirmedRuntimeConfig ?? useSessionRuntimeStore.getState().selections[sessionId]
    if (previous?.runtimeConfigTimer) clearTimeout(previous.runtimeConfigTimer)
    useSessionRuntimeStore.getState().setSelection(sessionId, selection)
    useSessionRuntimeStore.getState().setPending(sessionId, true)
    const timer = setTimeout(() => {
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, session =>
        session.pendingRuntimeConfig?.requestId === requestId
          // Retain correlation: a slow runtime may still acknowledge this request.
          ? { runtimeConfigTimer: undefined, runtimeConfigError: 'timeout' as const }
          : {}) }))
    }, 45_000)
    set(state => ({ sessions: { ...state.sessions, [sessionId]: {
      ...(state.sessions[sessionId] ?? createDefaultSessionState()),
      pendingRuntimeConfig: { requestId, selection }, runtimeConfigError: undefined, runtimeConfigTimer: timer,
      confirmedRuntimeConfig: confirmed,
    } } }))
    wsManager.send(sessionId, {
      type: 'set_runtime_config',
      requestId,
      ...selection,
    })
  },

  dismissSessionPermissionWarning: (sessionId, mode) => {
    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({
      dismissedPermissionWarningMode: mode,
    })) }))
  },

  setSessionPermissionMode: (sessionId, mode) => {
    const session = get().sessions[sessionId]
    if (!session) return
    if (session.dismissedPermissionWarningMode !== undefined && session.dismissedPermissionWarningMode !== mode) {
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({
        dismissedPermissionWarningMode: undefined,
      })) }))
    }
    // The last explicit choice is also the default for subsequently opened sessions.
    // The WebSocket/server defers application while a turn is still running.
    void useSettingsStore.getState().setPermissionMode(mode)
    wsManager.send(sessionId, { type: 'set_permission_mode', mode })
  },

  stopGeneration: (sessionId) => {
    wsManager.send(sessionId, { type: 'stop_generation' })
    const bufferedText = consumePendingDelta(sessionId)
    clearPendingToolInputDelta(sessionId)
    clearPendingTaskToolUseIds(sessionId)
    clearPendingToolParentUseIds(sessionId)
    let hasRunningBackgroundAgents = false
    set((s) => {
      const session = s.sessions[sessionId]
      if (!session) return s
      hasRunningBackgroundAgents = hasRunningBackgroundTasks(session.backgroundAgentTasks)
      if (session.elapsedTimer) clearInterval(session.elapsedTimer)
      const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
      for (const task of Object.values(session.backgroundAgentTasks ?? {})) {
        if (isCancellableSubagentTask(task)) {
          stoppingBackgroundTaskIds[task.taskId] = true
        }
      }
      const pendingAssistantText = `${session.streamingText}${bufferedText}`
      const messagesWithFlushedText = pendingAssistantText.trim()
        ? appendAssistantTextMessage(session.messages, pendingAssistantText, Date.now())
        : session.messages
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            messages: markPendingToolUseMessagesStopped(messagesWithFlushedText),
            chatState: 'idle',
            activeToolUseId: null,
            activeToolName: null,
            activeThinkingId: null,
            streamingText: '',
            streamingToolInput: '',
            statusVerb: '',
            pendingPermission: null,
            pendingPermissions: {},
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            apiRetry: null,
            streamingFallback: null,
            streamAttemptStartIndex: undefined,
            streamAttemptStartResponseChars: undefined,
            suppressNextTaskNotificationResponse: false,
            stoppingBackgroundTaskIds,
            stopAllSubagentsRequested: true,
            elapsedTimer: null,
          },
        },
      }
    })
    useTabStore.getState().updateTabStatus(sessionId, hasRunningBackgroundAgents ? 'running' : 'idle')
  },

  stopBackgroundTask: (sessionId, taskId) => {
    const session = get().sessions[sessionId]
    const task = session?.backgroundAgentTasks?.[taskId]
    if (!task || task.status !== 'running' || session?.stoppingBackgroundTaskIds?.[taskId]) return

    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (current) => ({
        stoppingBackgroundTaskIds: {
          ...current.stoppingBackgroundTaskIds,
          [taskId]: true,
        },
      })),
    }))
    wsManager.send(sessionId, { type: 'stop_background_task', taskId })
  },

  loadHistory: async (sessionId, options) => {
    const existingLoad = historyLoadsInFlight.get(sessionId)
    if (existingLoad) {
      if (options?.forceTranscriptBase && !historyLoadTranscriptBaseInFlight.get(sessionId)) {
        const pendingFollowup = historyTranscriptBaseFollowups.get(sessionId)
        if (pendingFollowup) return pendingFollowup
        let followup!: Promise<void>
        followup = existingLoad.then(() => {
          if (historyTranscriptBaseFollowups.get(sessionId) === followup) {
            historyTranscriptBaseFollowups.delete(sessionId)
          }
          return get().loadHistory(sessionId, { forceTranscriptBase: true })
        })
        historyTranscriptBaseFollowups.set(sessionId, followup)
        return followup
      }
      return existingLoad
    }

    const currentSession = get().sessions[sessionId]
    const hasRenderedConversationText = currentSession?.messages.some((message) =>
      message.type === 'user_text' || message.type === 'assistant_text',
    ) ?? false
    const hasLiveSubagentActivity = currentSession?.messages.some((message) =>
      'parentToolUseId' in message && typeof message.parentToolUseId === 'string',
    ) ?? false
    const useTranscriptBase = options?.forceTranscriptBase === true || (
      currentSession?.historyStatus !== 'ready' &&
      !hasRenderedConversationText &&
      !hasLiveSubagentActivity
    )
    let requestedMutationEpoch = get().sessions[sessionId]?.historyMutationEpoch ?? 0
    let load!: Promise<void>
    load = (async () => {
      try {
        set((state) => {
          const session = state.sessions[sessionId]
          if (!session) return state
          return {
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyStatus: 'loading',
              historyError: null,
            })),
          }
        })
        const {
          transcriptMessageCount,
          revision,
          compactCount,
          hasMoreBefore,
          nextBeforeId,
          uiMessages,
          activeGoal,
          restoredNotifications,
          restoredBackgroundTasks,
          lastTodos,
          hasMessagesAfterTaskCompletion,
          tokenUsage,
        } = await fetchAndMapSessionHistory(sessionId)
        const previousRevision = get().sessions[sessionId]?.rewindRevision ?? 0
        if (revision !== undefined && revision < previousRevision) {
          set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyStatus: 'ready' })) }))
          return
        }
        const changedTimeline = revision !== undefined && revision > previousRevision
        if (changedTimeline && get().sessions[sessionId]?.messages.length &&
            get().sessions[sessionId]?.chatState === 'idle' &&
            (get().sessions[sessionId]?.historyMutationEpoch ?? 0) === requestedMutationEpoch) {
          // Reconnection may have missed the rewind broadcast. Never merge a
          // known older cached window into this newer server snapshot.
          get().applyHistoryCut(sessionId, { revision, compactCount })
          requestedMutationEpoch = get().sessions[sessionId]?.historyMutationEpoch ?? 0
        }
        const expectedMessageCount = useSessionStore.getState().sessions
          .find((session) => session.id === sessionId)?.messageCount
        // Integrity uses full transcriptMessageCount, not the paged messages.length.
        if (
          expectedMessageCount !== undefined &&
          transcriptMessageCount !== undefined &&
          !changedTimeline && transcriptMessageCount < expectedMessageCount
        ) {
          set((state) => ({
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyStatus: 'error',
              historyError: `History snapshot incomplete (${transcriptMessageCount}/${expectedMessageCount})`,
            })),
          }))
          scheduleAbortedHistoryLoadRetry(get, sessionId)
          return
        }
        let historyApplied = false
        set((state) => {
          const session = state.sessions[sessionId]
          if (!session) return state
          if ((session.historyMutationEpoch ?? 0) !== requestedMutationEpoch) {
            const abortedLoadUpdate = buildAbortedHistoryLoadUpdate(session)
            return Object.keys(abortedLoadUpdate).length > 0
              ? {
                  sessions: updateSessionIn(
                    state.sessions,
                    sessionId,
                    () => abortedLoadUpdate,
                  ),
                }
              : state
          }
          historyApplied = true
          if (session.messages.length > 0) {
            return { sessions: updateSessionIn(state.sessions, sessionId, (s) => {
              const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
                s.backgroundAgentTasks ?? {},
                restoredBackgroundTasks,
              )
              const historyWindow = retainOlderLoadedHistory(s.messages, uiMessages)
              const retainedOlder = historyWindow.length > uiMessages.length
              const liveMessages = mergeBackgroundTaskMessages(
                s.messages,
                backgroundAgentTasks,
              )
              const messages = useTranscriptBase
                ? mergePartialLiveMessagesIntoRestoredHistory(
                    retainedOlder ? historyWindow : uiMessages,
                    liveMessages,
                  )
                : mergeRestoredHistoryIntoLiveMessages(liveMessages, uiMessages)
              const reconciled = reconcilePendingBackgroundTaskStopFailures(
                s,
                backgroundAgentTasks,
                messages,
              )
              return {
                ...(changedTimeline ? { rewindRevision: revision, compactCount } : {}),
                historyStatus: 'ready',
                historyError: null,
                historyHasMoreBefore: retainedOlder
                  ? Boolean(s.historyHasMoreBefore)
                  : hasMoreBefore,
                historyBeforeId: retainedOlder
                  ? (s.historyBeforeId ?? nextBeforeId)
                  : nextBeforeId,
                historyLoadingOlder: false,
                activeGoal: activeGoal ?? s.activeGoal ?? null,
                agentTaskNotifications: { ...restoredNotifications, ...s.agentTaskNotifications },
                backgroundAgentTasks,
                tokenUsage: tokenUsage ?? s.tokenUsage,
                ...reconciled,
                streamAttemptStartIndex: reanchorStreamAttemptBoundary(
                  s,
                  reconciled.messages,
                ),
              }
            }) }
          }
          return { sessions: updateSessionIn(state.sessions, sessionId, (s) => {
            const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
              s.backgroundAgentTasks ?? {},
              restoredBackgroundTasks,
            )
            const messages = mergeBackgroundTaskMessages(uiMessages, backgroundAgentTasks)
            return {
              ...(changedTimeline ? { rewindRevision: revision, compactCount } : {}),
              historyStatus: 'ready',
              historyError: null,
              historyHasMoreBefore: hasMoreBefore,
              historyBeforeId: nextBeforeId,
              historyLoadingOlder: false,
              activeGoal,
              agentTaskNotifications: { ...restoredNotifications, ...s.agentTaskNotifications },
              backgroundAgentTasks,
              tokenUsage: tokenUsage ?? s.tokenUsage,
              ...reconcilePendingBackgroundTaskStopFailures(
                s,
                backgroundAgentTasks,
                messages,
              ),
            }
          }) }
        })
        if (!historyApplied) {
          scheduleAbortedHistoryLoadRetry(get, sessionId)
          return
        }
        historyLoadAbortRetries.delete(sessionId)
        if (revision && revision > 0) useCLITaskStore.getState().followTranscript?.(sessionId)
        // Newest page is visible; keep fetching older pages one-by-one in the background.
        scheduleBackgroundHistoryBackfill(get, sessionId)
        if (lastTodos && lastTodos.length > 0) {
          const taskStore = useCLITaskStore.getState()
          if (taskStore.sessionId === sessionId && taskStore.tasks.length === 0) taskStore.setTasksFromTodos(lastTodos, sessionId)
        } else {
          useCLITaskStore.getState().setTasksFromTodos([], sessionId)
        }
        if (hasMessagesAfterTaskCompletion) {
          useCLITaskStore.getState().markCompletedAndDismissed(sessionId)
        }
      } catch (error) {
        // Session may not have messages yet
        let loadAborted = false
        set((state) => {
          const session = state.sessions[sessionId]
          if (!session) return state
          if ((session.historyMutationEpoch ?? 0) !== requestedMutationEpoch) {
            loadAborted = true
            const abortedLoadUpdate = buildAbortedHistoryLoadUpdate(session)
            return Object.keys(abortedLoadUpdate).length > 0
              ? {
                  sessions: updateSessionIn(
                    state.sessions,
                    sessionId,
                    () => abortedLoadUpdate,
                  ),
                }
              : state
          }
          const pendingFailureUpdate = reconcilePendingBackgroundTaskStopFailures(
            session,
            session.backgroundAgentTasks ?? {},
            session.messages,
          )
          return {
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyStatus: 'error',
              historyError: error instanceof Error ? error.message : String(error),
              ...pendingFailureUpdate,
            })),
          }
        })
        if (loadAborted) scheduleAbortedHistoryLoadRetry(get, sessionId)
      } finally {
        if (historyLoadsInFlight.get(sessionId) === load) {
          historyLoadsInFlight.delete(sessionId)
          historyLoadTranscriptBaseInFlight.delete(sessionId)
        }
      }
    })()

    historyLoadsInFlight.set(sessionId, load)
    historyLoadTranscriptBaseInFlight.set(sessionId, useTranscriptBase)
    return load
  },

  loadOlderHistory: async (sessionId) => {
    const session = get().sessions[sessionId]
    if (!session) return
    if (session.historyStatus !== 'ready') return
    if (!session.historyHasMoreBefore) return
    if (session.historyLoadingOlder) return
    const beforeId = session.historyBeforeId
    if (!beforeId) return

    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        historyLoadingOlder: true,
      })),
    }))

    try {
      const {
        hasMoreBefore,
        nextBeforeId,
        uiMessages,
        restoredNotifications,
        restoredBackgroundTasks,
      } = await fetchAndMapSessionHistory(sessionId, { beforeId })

      set((state) => {
        const current = state.sessions[sessionId]
        if (!current) return state
        // Drop the load if the user switched away or a full reload replaced the window.
        if (current.historyBeforeId !== beforeId || current.rewindRevision !== session.rewindRevision) {
          return {
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyLoadingOlder: false,
            })),
          }
        }
        const existingKeys = new Set(current.messages.map(historyMessageKey))
        const olderOnly = uiMessages.filter((message) => !existingKeys.has(historyMessageKey(message)))
        if (olderOnly.length === 0) {
          return {
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyHasMoreBefore: hasMoreBefore,
              historyBeforeId: nextBeforeId ?? current.historyBeforeId ?? null,
              historyLoadingOlder: false,
            })),
          }
        }
        const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
          current.backgroundAgentTasks ?? {},
          restoredBackgroundTasks,
        )
        const messages = mergeBackgroundTaskMessages(
          [...olderOnly, ...current.messages],
          backgroundAgentTasks,
        )
        return {
          sessions: updateSessionIn(state.sessions, sessionId, (s) => ({
            historyHasMoreBefore: hasMoreBefore,
            historyBeforeId: nextBeforeId ?? s.historyBeforeId ?? null,
            historyLoadingOlder: false,
            agentTaskNotifications: { ...restoredNotifications, ...s.agentTaskNotifications },
            backgroundAgentTasks,
            ...reconcilePendingBackgroundTaskStopFailures(
              s,
              backgroundAgentTasks,
              messages,
            ),
          })),
        }
      })
    } catch (error) {
      set((state) => ({
        sessions: updateSessionIn(state.sessions, sessionId, () => ({
          historyLoadingOlder: false,
          // Keep the already-visible latest page; surface older-page failure separately.
          historyError: error instanceof Error ? error.message : String(error),
        })),
      }))
    } finally {
      const latest = get().sessions[sessionId]
      if (latest?.historyHasMoreBefore && latest.historyStatus === 'ready') {
        scheduleBackgroundHistoryBackfill(get, sessionId)
      }
    }
  },

  applyHistoryCut: (sessionId, cut) => {
    const current = get().sessions[sessionId]
    if (!current || (cut.revision !== undefined && current.rewindRevision !== undefined &&
      cut.revision <= current.rewindRevision)) return false
    const removed = new Set(cut.removedMessageIds)
    const tools = new Set([...current.withdrawnToolIds ?? [], ...cut.removedToolUseIds ?? []])
    const tasks = new Set([...current.withdrawnTaskIds ?? [], ...cut.removedTaskIds ?? []])
    const index = current.messages.findIndex(m => m.id === cut.uiMessageId || removed.has(m.id) ||
      (m.type === 'user_text' && !!m.transcriptMessageId &&
        (m.transcriptMessageId === cut.targetUserMessageId || removed.has(m.transcriptMessageId))))
    // If the cut is outside the paged window, nothing in that window is proven
    // to be retained. Reload from the server rather than showing future text.
    const retained = current.messages.slice(0, Math.max(0, index))
    for (const m of index < 0 ? [] : current.messages.slice(index)) {
      if (m.type === 'tool_use') tools.add(m.toolUseId)
    }
    for (const task of Object.values(current.backgroundAgentTasks ?? {})) {
      if (task.toolUseId && tools.has(task.toolUseId)) tasks.add(task.taskId)
    }
    if (current.elapsedTimer) clearInterval(current.elapsedTimer)
    clearPendingDelta(sessionId)
    clearPendingToolInputDelta(sessionId)
    clearPendingTaskToolUseIds(sessionId)
    clearPendingToolParentUseIds(sessionId)
    wsManager.discardTurnOutbox?.(sessionId)
    historyReloadGenerations.set(sessionId, (historyReloadGenerations.get(sessionId) ?? 0) + 1)
    const messages = markPendingToolUseMessagesStopped(retained.filter(m => m.type !== 'background_task' &&
      !(m.type === 'compact_summary' && m.phase === 'compacting')))
    const stopped: Record<string, BackgroundAgentTask> = {}
    for (const task of Object.values(current.backgroundAgentTasks ?? {})) {
      if (task.status !== 'running' || tasks.has(task.taskId) || !task.toolUseId ||
          !messages.some(m => m.type === 'tool_use' && m.toolUseId === task.toolUseId)) continue
      // Do not retain the old output, file links, usage or summary.
      stopped[task.taskId] = {
        taskId: task.taskId, toolUseId: task.toolUseId, taskType: task.taskType,
        status: 'stopped', startedAt: task.startedAt, updatedAt: Date.now(),
      }
    }
    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, session => ({
      ...reconcileReplacedTranscriptInteractions(session, messages),
      messages, chatState: 'idle', activeThinkingId: null, activeToolUseId: null,
      activeToolName: null, streamingText: '', streamingToolInput: '', streamingResponseChars: 0,
      elapsedTimer: null, elapsedSeconds: 0, statusVerb: '', apiRetry: null, streamingFallback: null,
      streamAttemptStartIndex: undefined, streamAttemptStartResponseChars: undefined,
      tokenUsage: { input_tokens: 0, output_tokens: 0 },
      compactCount: cut.compactCount ?? messages.filter(m => m.type === 'compact_summary').length,
      rewindRevision: cut.revision ?? (session.rewindRevision ?? 0) + 1,
      withdrawnToolIds: tools, withdrawnTaskIds: tasks,
      historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
      queuedUserMessages: [], runtimeGuideMessageId: undefined, activeGoal: null,
      agentTaskNotifications: {}, subagentProgress: {}, backgroundAgentTasks: stopped,
      historyBeforeId: null, historyHasMoreBefore: false, historyLoadingOlder: false,
      historyStatus: 'ready', historyError: null,
      stoppingBackgroundTaskIds: {}, pendingBackgroundTaskStopFailures: {},
      stopAllSubagentsRequested: false, suppressNextTaskNotificationResponse: false,
      replaceHistoryOnCompletion: false,
    })) }))
    useCLITaskStore.getState().followTranscript?.(sessionId)
    useCLITaskStore.getState().setTasksFromTodos([], sessionId)
    const tabs = useTabStore.getState()
    for (const tab of tabs.tabs ?? []) {
      if (tab.type !== 'subagent' || tab.sourceSessionId !== sessionId) continue
      if ((tab.subagentToolUseId && tools.has(tab.subagentToolUseId)) ||
          (tab.subagentTaskId && tasks.has(tab.subagentTaskId))) {
        if (tab.sessionId !== tabs.activeTabId) tabs.closeTab(tab.sessionId)
      }
    }
    tabs.updateTabStatus(sessionId, 'idle')
    return true
  },

  reloadHistory: async (sessionId, guard) => {
    const reloadGeneration = (historyReloadGenerations.get(sessionId) ?? 0) + 1
    historyReloadGenerations.set(sessionId, reloadGeneration)
    try {
      const requestedMutationEpoch = get().sessions[sessionId]?.historyMutationEpoch ?? 0
      const pendingLoad = historyLoadsInFlight.get(sessionId)
      if (pendingLoad) await pendingLoad
      const {
        hasMoreBefore,
        nextBeforeId,
        uiMessages,
        activeGoal,
        restoredNotifications,
        restoredBackgroundTasks,
        lastTodos,
        hasMessagesAfterTaskCompletion,
        tokenUsage,
      } = await fetchAndMapSessionHistory(sessionId)

      if (historyReloadGenerations.get(sessionId) !== reloadGeneration) return

      if (guard) {
        const current = get().sessions[sessionId]
        if (
          !current ||
          current.chatState !== 'idle' ||
          (current.historyMutationEpoch ?? 0) !== requestedMutationEpoch
        ) {
          return
        }
      }

      let historyApplied = false
      set((state) => {
        const session = state.sessions[sessionId]
        if (!session) return state
        if (session.elapsedTimer) clearInterval(session.elapsedTimer)
        // An explicit rewind replaces the persisted timeline. Guarded reloads
        // also serve reconnects, where unpersisted live events must survive.
        const currentTasks = session.backgroundAgentTasks ?? {}
        const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
          guard ? currentTasks : Object.fromEntries(Object.entries(currentTasks).filter(([, task]) =>
            task.status === 'running' || Boolean(restoredBackgroundTasks[task.taskId]))),
          restoredBackgroundTasks,
        )
        const retainedHistory = !guard && !hasMoreBefore ? uiMessages : retainOlderLoadedHistory(
          guard ? session.messages : session.messages.filter(message => message.type !== 'background_task'),
          uiMessages,
        )
        const messages = mergeBackgroundTaskMessages(retainedHistory, backgroundAgentTasks)
        const retainedOlder = retainedHistory.length > uiMessages.length
        historyApplied = true
        return {
          sessions: updateSessionIn(state.sessions, sessionId, () => ({
            historyStatus: 'ready',
            historyError: null,
            historyHasMoreBefore: retainedOlder
              ? Boolean(session.historyHasMoreBefore)
              : hasMoreBefore,
            historyBeforeId: retainedOlder
              ? (session.historyBeforeId ?? nextBeforeId)
              : nextBeforeId,
            historyLoadingOlder: false,
            activeGoal,
            agentTaskNotifications: guard ? { ...restoredNotifications, ...session.agentTaskNotifications } : restoredNotifications,
            backgroundAgentTasks,
            ...reconcileReplacedTranscriptInteractions(session, retainedHistory),
            tokenUsage: tokenUsage ?? session.tokenUsage,
            chatState: 'idle',
            activeThinkingId: null,
            activeToolUseId: null,
            activeToolName: null,
            streamingText: '',
            streamingToolInput: '',
            pendingPermission: null,
            pendingPermissions: {},
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            elapsedTimer: null,
            statusVerb: '',
            apiRetry: null,
            streamingFallback: null,
            ...reconcilePendingBackgroundTaskStopFailures(
              session,
              backgroundAgentTasks,
              messages,
            ),
          })),
        }
      })

      if (historyApplied) {
        const reloadedSession = get().sessions[sessionId]
        if (reloadedSession) {
          const isRunning = reloadedSession.chatState !== 'idle' ||
            hasRunningBackgroundTasks(reloadedSession.backgroundAgentTasks)
          useTabStore.getState().updateTabStatus(
            sessionId,
            isRunning ? 'running' : 'idle',
          )
        }
      }

      if (lastTodos && lastTodos.length > 0) {
        useCLITaskStore.getState().setTasksFromTodos(lastTodos, sessionId)
      } else {
        useCLITaskStore.getState().setTasksFromTodos([], sessionId)
      }
      if (hasMessagesAfterTaskCompletion) {
        useCLITaskStore.getState().markCompletedAndDismissed(sessionId)
      }
    } catch {
      // A stop failure can arrive before the task history that identifies it.
      // If that history request fails, surface the failure instead of leaving it
      // cached forever waiting for a reconciliation that may never happen.
      set((state) => {
        const session = state.sessions[sessionId]
        if (!session || Object.keys(session.pendingBackgroundTaskStopFailures ?? {}).length === 0) {
          return state
        }
        return {
          sessions: updateSessionIn(state.sessions, sessionId, (current) =>
            reconcilePendingBackgroundTaskStopFailures(
              current,
              current.backgroundAgentTasks ?? {},
              current.messages,
            )),
        }
      })
    }
  },

  queueComposerPrefill: (sessionId, prefill) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        composerPrefill: {
          text: prefill.text,
          attachments: prefill.attachments,
          mode: prefill.mode,
          nonce: Date.now(),
        },
      })),
    }))
  },

  clearComposerPrefill: (sessionId, nonce) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        if (nonce !== undefined && session.composerPrefill?.nonce !== nonce) return {}
        return { composerPrefill: null }
      }),
    }))
  },

  queueComposerInsertion: (sessionId, insertion) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        composerInsertion: {
          ...insertion,
          nonce: Date.now(),
        },
      })),
    }))
  },

  clearComposerInsertion: (sessionId, nonce) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        if (nonce !== undefined && session.composerInsertion?.nonce !== nonce) return {}
        return { composerInsertion: null }
      }),
    }))
  },

  setComposerDraft: (sessionId, draft) => {
    set((state) => {
      const session = state.sessions[sessionId] ?? createDefaultSessionState()
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            composerDraft: draft,
          },
        },
      }
    })
  },

  clearComposerDraft: (sessionId) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        composerDraft: null,
      })),
    }))
  },

  setRepositoryLaunchDraft: (sessionId, draft) => {
    set((state) => {
      const session = state.sessions[sessionId] ?? createDefaultSessionState()
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            repositoryLaunchDraft: draft,
          },
        },
      }
    })
  },

  clearRepositoryLaunchDraft: (sessionId) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        repositoryLaunchDraft: null,
      })),
    }))
  },

  queueUserMessage: (sessionId, message) => {
    const id = `queued-user-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const messageUuid = createMessageUuid()
    set((state) => {
      const session = state.sessions[sessionId] ?? createDefaultSessionState()
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            queuedUserMessages: [
              ...(session.queuedUserMessages ?? []),
              {
                ...message,
                id,
                messageUuid,
                createdAt: Date.now(),
              },
            ],
          },
        },
      }
    })
    return id
  },

  updateQueuedUserMessage: (sessionId, messageId, content) => {
    const nextContent = content.trim()
    if (!nextContent) return
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => ({
        queuedUserMessages: (session.queuedUserMessages ?? []).map((message) =>
          message.id === messageId
            ? {
                ...message,
                content: replaceQueuedMessageDisplayContent(message, nextContent),
                displayContent: nextContent,
              }
            : message),
      })),
    }))
  },

  removeQueuedUserMessage: (sessionId, messageId) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => ({
        queuedUserMessages: (session.queuedUserMessages ?? []).filter((message) => message.id !== messageId),
        ...(session.runtimeGuideMessageId === messageId ? { runtimeGuideMessageId: undefined } : {}),
      })),
    }))
  },

  sendQueuedUserMessage: (sessionId, messageId) => {
    const session = get().sessions[sessionId]
    const queuedMessage = (session?.queuedUserMessages ?? []).find((message) => message.id === messageId)
    if (!session || !queuedMessage) return
    // A runtime change can only take effect at a turn boundary, so it may stay
    // unconfirmed for as long as the running turn lasts. Holding input that long
    // leaves remote clients with a composer that silently accepts nothing, so the
    // hold only applies while the session is idle — there the next turn really
    // would start with the model the user is still switching away from. Messages
    // sent during a running turn travel as follow-ups and the pending change
    // lands later.
    if (session.chatState === 'idle'
        && (session.pendingRuntimeConfig || session.runtimeConfigError)) {
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({
        runtimeGuideMessageId: messageId,
      })) }))
      if (session.runtimeConfigError) {
        const selection = useSessionRuntimeStore.getState().selections[sessionId]
        if (selection) get().setSessionRuntime(sessionId, selection)
      }
      return
    }

    if (session.chatState === 'idle') {
      get().removeQueuedUserMessage(sessionId, messageId)
      get().sendMessage(
        sessionId,
        queuedMessage.content,
        queuedMessage.attachments,
        {
          displayContent: queuedMessage.displayContent,
          displayAttachments: queuedMessage.displayAttachments,
          messageUuid: queuedMessage.messageUuid,
        },
      )
      return
    }

    const now = Date.now()
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (currentSession) => {
        const pendingText = `${currentSession.streamingText}${consumePendingDelta(sessionId)}`
        const baseMessages = pendingText.trim()
          ? appendAssistantTextMessage(currentSession.messages, pendingText, now)
          : currentSession.messages
        return {
          messages: appendOptimisticQueuedUserMessage(baseMessages, queuedMessage, now),
          queuedUserMessages: (currentSession.queuedUserMessages ?? [])
            .filter((message) => message.id !== messageId),
          runtimeGuideMessageId: undefined,
          ...(pendingText.trim() ? { streamingText: '' } : {}),
          suppressNextTaskNotificationResponse: false,
          replaceHistoryOnCompletion: false,
        }
      }),
    }))

    wsManager.send(sessionId, {
      type: 'user_message',
      messageUuid: queuedMessage.messageUuid,
      content: queuedMessage.content,
      attachments: queuedMessage.attachments,
    })
  },

  clearMessages: (sessionId) => {
    clearPendingTaskToolUseIds(sessionId)
    clearPendingToolParentUseIds(sessionId)
    clearPendingToolInputDelta(sessionId)
    set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({
      messages: [],
      activeGoal: null,
      streamingText: '',
      chatState: 'idle',
      apiRetry: null,
      streamingFallback: null,
      streamAttemptStartIndex: undefined,
      streamAttemptStartResponseChars: undefined,
      suppressNextTaskNotificationResponse: false,
      replaceHistoryOnCompletion: false,
      queuedUserMessages: [],
      userDecisionResponseAttempts: {},
    })) }))
  },

  handleServerMessage: (sessionId, msg) => {
    const previous = get().sessions[sessionId]
    const revision = (msg as { revision?: number }).revision
    if (revision !== undefined && previous?.rewindRevision !== undefined &&
        revision < previous.rewindRevision) return
    if (msg.type === 'system_notification' && msg.data && typeof msg.data === 'object') {
      const data = msg.data as Record<string, unknown>
      if (msg.subtype === 'session_rewound') {
        if (data.mode === 'files' || !Number.isSafeInteger(data.revision)) return
        const ids = (value: unknown) => Array.isArray(value) ? value.filter(x => typeof x === 'string') : []
        if (get().applyHistoryCut(sessionId, {
          revision: data.revision as number,
          compactCount: typeof data.compactCount === 'number' ? data.compactCount : undefined,
          removedMessageIds: ids(data.removedMessageIds), removedToolUseIds: ids(data.removedToolUseIds),
          removedTaskIds: ids(data.removedTaskIds),
        })) {
          void get().reloadHistory(sessionId, { messages: get().sessions[sessionId]?.messages ?? [] })
        }
        return
      }
      const toolId = data.tool_use_id ?? data.toolUseId
      const taskId = data.task_id ?? data.taskId
      if ((typeof toolId === 'string' && previous?.withdrawnToolIds?.has(toolId)) ||
          (typeof taskId === 'string' && previous?.withdrawnTaskIds?.has(taskId))) return
    }
    const update = (updater: (session: PerSessionState) => Partial<PerSessionState>) => {
      set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, updater) }))
    }
    const ensureElapsedTimer = () => {
      const session = get().sessions[sessionId]
      if (!session || session.elapsedTimer) return
      const timer = setInterval(() => {
        set((st) => ({
          sessions: updateSessionIn(st.sessions, sessionId, (sess) => ({
            elapsedSeconds: sess.elapsedSeconds + 1,
          })),
        }))
      }, 1000)
      update(() => ({ elapsedTimer: timer }))
    }
    const clearElapsedTimer = () => {
      const session = get().sessions[sessionId]
      if (!session?.elapsedTimer) return
      clearInterval(session.elapsedTimer)
      update(() => ({ elapsedTimer: null }))
    }

    switch (msg.type) {
      case 'connected':
        break

      case 'session_state': {
        const session = get().sessions[sessionId]
        if (!session) break

        if (msg.turnState === 'running') {
          // Raw deltas are not replayable across a socket gap. Discard the
          // uncommitted attempt instead of appending new deltas (or a missed
          // stream_retry attempt) to stale text/tool JSON. Persisted completed
          // messages are merged back below while the turn remains running.
          consumePendingDelta(sessionId)
          clearPendingToolInputDelta(sessionId)
          clearPendingTaskToolUseIds(sessionId)
          clearPendingToolParentUseIds(sessionId)
          update((current) => {
            const startIndex = Math.max(
              0,
              Math.min(
                current.streamAttemptStartIndex ?? current.messages.length,
                current.messages.length,
              ),
            )
            return {
              messages: [
                ...current.messages.slice(0, startIndex),
                ...current.messages.slice(startIndex).filter((message) =>
                  message.type !== 'assistant_text' &&
                  message.type !== 'thinking' &&
                  !(message.type === 'tool_use' && message.isPending)),
              ],
              chatState: 'thinking',
              streamingText: '',
              streamingToolInput: '',
              activeThinkingId: null,
              activeToolUseId: null,
              activeToolName: null,
              streamingResponseChars:
                current.streamAttemptStartResponseChars ?? current.streamingResponseChars,
              // Keep the current-turn boundary after cleanup. If the socket
              // drops again before the attempt settles, a second running
              // snapshot must discard only newly arrived partials as well.
              streamAttemptStartIndex: startIndex,
              streamAttemptStartResponseChars:
                current.streamAttemptStartResponseChars ?? current.streamingResponseChars,
              apiRetry: null,
              streamingFallback: null,
              statusVerb: '',
              replaceHistoryOnCompletion: true,
            }
          })
          useTabStore.getState().updateTabStatus(sessionId, 'running')
          ensureElapsedTimer()
          void get().loadHistory(sessionId)
          break
        }

        if (session.chatState === 'idle') {
          if (hasRunningSubagentTasks(session.backgroundAgentTasks) || session.stopAllSubagentsRequested) {
            void get().reloadHistory(sessionId, {
              messages: session.messages,
              backgroundAgentTasks: session.backgroundAgentTasks,
            })
          } else {
            // An entire turn can be missed while local and remote state are
            // both idle. Merge history without clearing live permissions.
            void get().loadHistory(sessionId, { forceTranscriptBase: true })
          }
          break
        }

        const text = `${session.streamingText}${consumePendingDelta(sessionId)}`
        clearPendingToolInputDelta(sessionId)
        clearPendingTaskToolUseIds(sessionId)
        clearPendingToolParentUseIds(sessionId)
        if (session.elapsedTimer) clearInterval(session.elapsedTimer)
        const messagesWithText = text.trim()
          ? appendAssistantTextMessage(session.messages, text, Date.now())
          : session.messages
        update(() => ({
          messages: markPendingToolUseMessagesStopped(messagesWithText),
          chatState: 'idle',
          activeThinkingId: null,
          activeToolUseId: null,
          activeToolName: null,
          pendingPermission: null,
          pendingComputerUsePermission: null,
          elapsedTimer: null,
          statusVerb: '',
          apiRetry: null,
          streamingFallback: null,
          streamingText: '',
          streamingToolInput: '',
          streamAttemptStartIndex: undefined,
          streamAttemptStartResponseChars: undefined,
        }))
        const reconciledSession = get().sessions[sessionId]
        const hasRunningBackgroundAgents = hasRunningBackgroundTasks(
          reconciledSession?.backgroundAgentTasks,
        )
        useTabStore.getState().updateTabStatus(
          sessionId,
          hasRunningBackgroundAgents ? 'running' : 'idle',
        )
        // The terminal event may have arrived while this renderer was offline.
        // Replace optimistic/partial state with the persisted transcript.
        if (reconciledSession) {
          void get().reloadHistory(sessionId, {
            messages: reconciledSession.messages,
            backgroundAgentTasks: reconciledSession.backgroundAgentTasks,
          })
        }
        break
      }

      case 'status':
        update((session) => {
          const pendingText = `${session.streamingText}${consumePendingDelta(sessionId)}`
          const hasPendingStreamText =
            session.chatState === 'streaming' && pendingText.trim().length > 0
          // Background task progress can arrive while the assistant is still
          // streaming one markdown reply. Keep that turn intact so we do not
          // split formatting markers (for example backticks/strong markers)
          // across separate bubbles.
          const preserveStreamingTurn = hasPendingStreamText && msg.state !== 'idle' && msg.state !== 'compacting'
          const shouldFlush = hasPendingStreamText && (msg.state === 'idle' || msg.state === 'compacting')
          let nextMessages = session.messages
          if (shouldFlush) {
            nextMessages = appendAssistantTextMessage(nextMessages, pendingText, Date.now())
          }
          if (msg.state === 'compacting') {
            nextMessages = appendOrUpdateTailCompactSummary(
              nextMessages,
              {
                title: 'Context compacted',
                phase: 'compacting',
              },
              Date.now(),
            )
          } else {
            nextMessages = dropPendingCompactSummaries(nextMessages)
          }
          return {
            chatState: preserveStreamingTurn ? 'streaming' : msg.state,
            statusVerb: msg.state === 'idle'
              ? ''
              : msg.verb && msg.verb !== 'Thinking'
                ? msg.verb
                : '',
            ...(msg.state === 'idle' ? { activeThinkingId: null } : {}),
            ...(msg.state === 'idle' ? { apiRetry: null, streamingFallback: null } : {}),
            ...(msg.state === 'idle' ? {
              streamAttemptStartIndex: undefined,
              streamAttemptStartResponseChars: undefined,
            } : {}),
            ...(msg.attemptStart ? {
              streamAttemptStartIndex: session.messages.length,
              streamAttemptStartResponseChars: session.streamingResponseChars,
            } : {}),
            ...(nextMessages !== session.messages ? { messages: nextMessages } : {}),
            ...(shouldFlush ? {
              streamingText: '',
            } : pendingText !== session.streamingText ? { streamingText: pendingText } : {}),
          }
        })
        if (msg.state !== 'idle') ensureElapsedTimer()
        if (msg.state === 'idle') {
          clearElapsedTimer()
          const stopped = get().sessions[sessionId]
          // A mobile client may have missed terminal events while suspended.
          // Idle alone cannot prove that a background agent has stopped.
          if (stopped?.stopAllSubagentsRequested && hasRunningSubagentTasks(stopped.backgroundAgentTasks)) {
            void get().reloadHistory(sessionId, {
              messages: stopped.messages,
              backgroundAgentTasks: stopped.backgroundAgentTasks,
            })
          }
        }
        // Sync tab status
        useTabStore.getState().updateTabStatus(
          sessionId,
          msg.state === 'idle' && !hasRunningBackgroundTasks(get().sessions[sessionId]?.backgroundAgentTasks)
            ? 'idle'
            : 'running',
        )
        break

      case 'runtime_config_applied': {
        const session = get().sessions[sessionId]
        const pending = session?.pendingRuntimeConfig
        if (pending && (msg.requestId !== pending.requestId || msg.providerId !== pending.selection.providerId || msg.modelId !== pending.selection.modelId)) break
        if (!pending && msg.requestId) break
        const applied: RuntimeSelection = { providerId: msg.providerId, modelId: msg.modelId,
          ...(typeof msg.effortLevel === 'string' && isModelReasoningEffort(msg.effortLevel) ? { effortLevel: msg.effortLevel } : {}) }
        if (pending || !session?.runtimeConfigError) {
          if (session?.runtimeConfigTimer) clearTimeout(session.runtimeConfigTimer)
          useSessionRuntimeStore.getState().setSelection(sessionId, applied)
          useSessionRuntimeStore.getState().setPending(sessionId, false)
          update(() => ({ pendingRuntimeConfig: undefined, runtimeConfigTimer: undefined,
            runtimeConfigError: undefined, confirmedRuntimeConfig: applied }))
        }
        const selected = useSessionRuntimeStore.getState().selections[sessionId]
        const matchesCurrentSelection = Boolean(selected) &&
          (selected?.providerId ?? null) === msg.providerId &&
          selected?.modelId === msg.modelId &&
          selected?.effortLevel === msg.effortLevel
        if (matchesCurrentSelection) {
          update((session) => ({
            runtimeConfigReadyCount: (session.runtimeConfigReadyCount ?? 0) + 1,
          }))
        }
        if (pending && matchesCurrentSelection) {
          const current = get().sessions[sessionId]
          const queued = current?.queuedUserMessages?.find(message => message.id === current.runtimeGuideMessageId)
            ?? (current?.chatState === 'idle' ? current.queuedUserMessages?.[0] : undefined)
          if (queued) get().sendQueuedUserMessage(sessionId, queued.id)
        }
        break
      }

      case 'runtime_config_deferred': {
        const session = get().sessions[sessionId]
        const pending = session?.pendingRuntimeConfig
        if (!pending || msg.requestId !== pending.requestId || msg.providerId !== pending.selection.providerId || msg.modelId !== pending.selection.modelId) break
        if (session.runtimeConfigTimer) clearTimeout(session.runtimeConfigTimer)
        update(() => ({ runtimeConfigTimer: undefined, runtimeConfigError: undefined }))
        break
      }

      case 'runtime_config_failed': {
        const session = get().sessions[sessionId]
        const pending = session?.pendingRuntimeConfig
        if (!pending || msg.requestId !== pending.requestId || msg.providerId !== pending.selection.providerId || msg.modelId !== pending.selection.modelId) break
        if (session.runtimeConfigTimer) clearTimeout(session.runtimeConfigTimer)
        const restored: RuntimeSelection | undefined = msg.restored ? {
          providerId: msg.restored.providerId, modelId: msg.restored.modelId,
          ...(typeof msg.restored.effortLevel === 'string' && isModelReasoningEffort(msg.restored.effortLevel) ? { effortLevel: msg.restored.effortLevel } : {}),
        } : session?.confirmedRuntimeConfig
        if (restored) useSessionRuntimeStore.getState().setSelection(sessionId, restored)
        update(() => ({ pendingRuntimeConfig: undefined, runtimeConfigTimer: undefined,
          runtimeConfigError: 'failed', ...(restored ? { confirmedRuntimeConfig: restored } : {}) }))
        break
      }

      case 'permission_mode_changed': {
        // CLI 是权限模式的真相来源。这里把它恢复/切换后的权威值校正到本地镜像。
        // 注意：只更新本地状态，**不要**走 setSessionPermissionMode —— 那会把
        // set_permission_mode 再回发给 CLI 形成回环。未知模式直接忽略，避免
        // 选择器拿到无法渲染的值。
        const KNOWN_MODES: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions', 'dontAsk']
        if (KNOWN_MODES.includes(msg.mode)) {
          useSessionStore.getState().updateSessionPermissionMode(sessionId, msg.mode)
        }
        break
      }

      case 'content_start': {
        const session = get().sessions[sessionId]
        if (!session) break
        if (session.suppressNextTaskNotificationResponse && msg.blockType === 'text') {
          consumePendingDelta(sessionId)
          update(() => ({
            streamingText: '',
            activeThinkingId: null,
            statusVerb: '',
          }))
          break
        }
        if (session.suppressNextTaskNotificationResponse) {
          update(() => ({ suppressNextTaskNotificationResponse: false }))
        }
        // The server keeps a stopped-turn fence until it attributes a replay
        // (or a pure local command's first output) to the replacement turn.
        // Mirror that boundary instead of clearing the SubAgent stop latch on
        // the optimistic send, which may still be rejected or remain pending.
        if (session.stopAllSubagentsRequested) {
          update(() => ({ stopAllSubagentsRequested: false }))
        }
        const pendingText = `${session.streamingText}${consumePendingDelta(sessionId)}`
        if (msg.blockType !== 'text' && pendingText.trim()) {
          update((s) => ({
            messages: appendAssistantTextMessage(s.messages, pendingText, Date.now()),
            streamingText: '',
          }))
        }
        if (msg.blockType === 'text') {
          update((s) => ({
            ...(pendingText !== s.streamingText ? { streamingText: pendingText } : {}),
            chatState: 'streaming',
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
          }))
        } else if (msg.blockType === 'tool_use') {
          clearPendingToolInputDelta(sessionId)
          rememberPendingToolParentUseId(sessionId, msg.toolUseId, msg.parentToolUseId)
          const toolUseId = msg.toolUseId ?? null
          const toolName = msg.toolName ?? 'unknown'
          update((s) => ({
            ...(toolUseId
              ? {
                  messages: upsertToolUseMessage(s.messages, toolUseId, (existing) => ({
                    id: existing?.id ?? nextId(),
                    type: 'tool_use',
                    toolName,
                    toolUseId,
                    originalToolUseId: msg.originalToolUseId ?? existing?.originalToolUseId,
                    input: existing?.input ?? {},
                    timestamp: existing?.timestamp ?? Date.now(),
                    parentToolUseId: msg.parentToolUseId ?? existing?.parentToolUseId,
                    isPending: true,
                    partialInput: existing?.partialInput ?? '',
                  })),
                }
              : {}),
            activeToolUseId: toolUseId,
            activeToolName: toolName,
            streamingToolInput: '',
            chatState: 'tool_executing',
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
          }))
        }
        ensureElapsedTimer()
        break
      }

      case 'api_retry': {
        const attempt = Math.max(1, Math.trunc(msg.attempt))
        const maxRetries = Math.max(attempt, Math.trunc(msg.maxRetries))
        const retryDelayMs = Math.max(0, Math.trunc(msg.retryDelayMs))
        update((session) => ({
          apiRetry: {
            attempt,
            maxRetries,
            retryDelayMs,
            errorStatus: msg.errorStatus ?? null,
            errorType: msg.errorType,
            errorMessage: msg.errorMessage,
            receivedAt: Date.now(),
          },
          chatState: session.chatState === 'idle' ? 'thinking' : session.chatState,
          activeThinkingId: null,
          statusVerb: '',
        }))
        ensureElapsedTimer()
        useTabStore.getState().updateTabStatus(sessionId, 'running')
        break
      }

      case 'streaming_fallback': {
        if (msg.cause === 'stream_retry') {
          consumePendingDelta(sessionId)
          clearPendingToolInputDelta(sessionId)
          clearPendingTaskToolUseIds(sessionId)
          clearPendingToolParentUseIds(sessionId)
          update((session) => {
            const startIndex = Math.max(
              0,
              Math.min(
                session.streamAttemptStartIndex ?? session.messages.length,
                session.messages.length,
              ),
            )
            const messages = [
              ...session.messages.slice(0, startIndex),
              ...session.messages.slice(startIndex).filter((message) =>
                message.type !== 'assistant_text' &&
                message.type !== 'thinking' &&
                !(message.type === 'tool_use' && message.isPending)),
            ]
            return {
              messages,
              streamingText: '',
              streamingToolInput: '',
              activeToolUseId: null,
              activeToolName: null,
              activeThinkingId: null,
              streamingResponseChars:
                session.streamAttemptStartResponseChars ?? session.streamingResponseChars,
              streamAttemptStartIndex: undefined,
              streamAttemptStartResponseChars: undefined,
              streamingFallback: null,
              apiRetry: null,
              chatState: 'thinking',
              statusVerb: '',
            }
          })
          ensureElapsedTimer()
          useTabStore.getState().updateTabStatus(sessionId, 'running')
          break
        }

        // 进入非流式降级阶段：旧的重试横幅（针对失败的流式请求）已过时，
        // 清掉换成降级提示；后续非流式重试到来的 api_retry 会重新接管显示。
        update((session) => ({
          streamingFallback: {
            cause: msg.cause,
            receivedAt: Date.now(),
          },
          apiRetry: null,
          chatState: session.chatState === 'idle' ? 'thinking' : session.chatState,
          activeThinkingId: null,
          statusVerb: '',
        }))
        ensureElapsedTimer()
        useTabStore.getState().updateTabStatus(sessionId, 'running')
        break
      }

      case 'content_delta':
        if (get().sessions[sessionId]?.suppressNextTaskNotificationResponse) {
          consumePendingDelta(sessionId)
          break
        }
        let receivedLiveDelta = false
        if (msg.text !== undefined) {
          if (!get().sessions[sessionId]) break
          receivedLiveDelta = true
          appendPendingDelta(sessionId, msg.text)
          if (!flushTimerBySession.has(sessionId)) {
            const timer = setTimeout(() => {
              const text = pendingDeltaBySession.get(sessionId) ?? ''
              pendingDeltaBySession.delete(sessionId)
              flushTimerBySession.delete(sessionId)
              update((s) => ({
                streamingText: s.streamingText + text,
                streamingResponseChars: s.streamingResponseChars + text.length,
              }))
            }, 50)
            flushTimerBySession.set(sessionId, timer)
          }
        }
        if (msg.toolInput !== undefined) {
          receivedLiveDelta = true
          appendPendingToolInputDelta(sessionId, msg.toolInput)
          if (!toolInputFlushTimerBySession.has(sessionId)) {
            const timer = setTimeout(() => {
              const text = consumePendingToolInputDelta(sessionId)
              if (!text) return
              update((s) => {
                const partialInput = s.streamingToolInput + text
                const activeToolUseId = s.activeToolUseId
                return {
                  streamingToolInput: partialInput,
                  streamingResponseChars: s.streamingResponseChars + text.length,
                  ...(activeToolUseId
                    ? {
                        messages: upsertToolUseMessage(s.messages, activeToolUseId, (existing) => {
                          const toolName = existing?.toolName ?? s.activeToolName ?? 'unknown'
                          return {
                            id: existing?.id ?? nextId(),
                            type: 'tool_use',
                            toolName,
                            toolUseId: activeToolUseId,
                            originalToolUseId: existing?.originalToolUseId,
                            input: buildPartialToolInputPreview(partialInput, existing?.input),
                            timestamp: existing?.timestamp ?? Date.now(),
                            parentToolUseId: existing?.parentToolUseId ?? getPendingToolParentUseId(sessionId, activeToolUseId),
                            isPending: true,
                            partialInput,
                          }
                        }),
                      }
                    : {}),
                }
              })
            }, 50)
            toolInputFlushTimerBySession.set(sessionId, timer)
          }
        }
        if (receivedLiveDelta && get().sessions[sessionId]?.chatState !== 'idle') ensureElapsedTimer()
        break

      case 'thinking': {
        if (get().sessions[sessionId]?.suppressNextTaskNotificationResponse) {
          consumePendingDelta(sessionId)
          update(() => ({
            streamingText: '',
            activeThinkingId: null,
            statusVerb: '',
          }))
          break
        }
        // 重放/空块都不该冒出一个新的「已思考」气泡，也不该把会话拖回 thinking 态
        // 或者启动计时器 —— 那正是"打开一个早就结束的会话，它自己开始输出"的观感。
        let skippedThinkingBlock = false
        update((s) => {
          const pendingText = `${s.streamingText}${consumePendingDelta(sessionId)}`
          const base = pendingText.trim()
            ? appendAssistantTextMessage(s.messages, pendingText, Date.now())
            : s.messages
          // 服务端两个 thinking 发射点都做了非空过滤，但 `&& delta.thinking` 是真值
          // 判断，纯空白仍能漏过来，落到下面就是一个点开什么都没有的空壳气泡。
          if (!msg.text.trim()) {
            skippedThinkingBlock = true
            return { messages: base, streamingText: '' }
          }
          // 真正的重放源已在服务端按 uuid 挡掉（conversationService.isReplayedSdkMessage）。
          // 这里再兜一道：thinking 没有 transcriptMessageId 之类的身份，任何漏网的
          // 重放都只能靠"整块内容与已有 thinking 逐字相同"来认。流式 delta 是碎片，
          // 不会命中；命中的必然是被整块重发的同一段思考。
          if (base.some((message) => message.type === 'thinking' && message.content === msg.text)) {
            skippedThinkingBlock = true
            return { messages: base, streamingText: '' }
          }
          const lastIndex = findStreamMergeTargetIndex(base)
          const last = lastIndex >= 0 ? base[lastIndex] : undefined
          if (last && last.type === 'thinking') {
            const updated = [...base]
            updated[lastIndex] = {
              ...last,
              content: joinThinkingContent(last.content, msg.text, msg.complete === true),
            }
            return {
              messages: updated,
              chatState: 'thinking',
              activeThinkingId: last.id,
              streamingText: '',
              streamingResponseChars: s.streamingResponseChars + msg.text.length,
            }
          }
          const id = nextId()
          return {
            messages: [...base, { id, type: 'thinking', content: msg.text, timestamp: Date.now() }],
            chatState: 'thinking',
            activeThinkingId: id,
            streamingText: '',
            streamingResponseChars: s.streamingResponseChars + msg.text.length,
          }
        })
        if (!skippedThinkingBlock) ensureElapsedTimer()
        break
      }

      case 'tool_use_complete': {
        clearPendingToolInputDelta(sessionId)
        const session = get().sessions[sessionId]
        const toolName = msg.toolName || session?.activeToolName || 'unknown'
        const toolUseId = msg.toolUseId || session?.activeToolUseId || ''
        const parentToolUseId = msg.parentToolUseId ?? getPendingToolParentUseId(sessionId, toolUseId)
        rememberPendingToolParentUseId(sessionId, toolUseId, parentToolUseId)
        update((s) => {
          // 流式路径上，工具块的 content_start 已经把待定正文冲刷成一条消息了
          // （见 case 'content_start' 里 blockType !== 'text' 的分支）。但整块兜底
          // 路径只发 tool_use_complete、不发 content_start —— 不在这里补一次冲刷，
          // 工具调用前后的两段正文就会跨消息粘成一条。
          const pendingText = `${s.streamingText}${consumePendingDelta(sessionId)}`
          const base = pendingText.trim()
            ? appendAssistantTextMessage(s.messages, pendingText, Date.now())
            : s.messages
          return {
            messages: toolUseId
              ? upsertToolUseMessage(base, toolUseId, (existing) => ({
                  id: existing?.id ?? nextId(),
                  type: 'tool_use',
                  toolName,
                  toolUseId,
                  originalToolUseId: msg.originalToolUseId ?? existing?.originalToolUseId,
                  input: msg.input,
                  timestamp: existing?.timestamp ?? Date.now(),
                  parentToolUseId,
                  isPending: false,
                }))
              : [...base, {
                  id: nextId(), type: 'tool_use', toolName,
                  toolUseId,
                  originalToolUseId: msg.originalToolUseId,
                  input: msg.input, timestamp: Date.now(), parentToolUseId,
                  isPending: false,
                }],
            streamingText: '',
            activeToolUseId: null, activeToolName: null, activeThinkingId: null, streamingToolInput: '',
          }
        })
        if (!parentToolUseId && toolName === 'TodoWrite' && Array.isArray((msg.input as any)?.todos)) {
          useCLITaskStore.getState().setTasksFromTodos((msg.input as any).todos, sessionId)
        } else if (!parentToolUseId && TASK_TOOL_NAMES.has(toolName)) {
          const useId = msg.toolUseId || session?.activeToolUseId
          if (useId) addPendingTaskToolUseId(sessionId, useId)
        }
        break
      }

      case 'tool_result': {
        const now = Date.now()
        const pendingParentToolUseId = consumePendingToolParentUseId(sessionId, msg.toolUseId)
        const parentToolUseId = msg.parentToolUseId ?? pendingParentToolUseId
        update((s) => {
          let messages: UIMessage[] = [...s.messages, {
            id: nextId(), type: 'tool_result', toolUseId: msg.toolUseId,
            originalToolUseId: msg.originalToolUseId,
            content: msg.content, isError: msg.isError, timestamp: now, parentToolUseId,
          }]
          let backgroundAgentTasks = s.backgroundAgentTasks ?? {}
          const stoppedTask = msg.isError
            ? null
            : getStoppedBackgroundTaskFromToolResult(s.messages, msg.toolUseId, msg.content)
          if (stoppedTask) {
            backgroundAgentTasks = upsertBackgroundAgentTask(backgroundAgentTasks, stoppedTask, now)
            const task = backgroundAgentTasks[stoppedTask.taskId]
            if (task) {
              messages = upsertBackgroundTaskMessage(messages, task, now)
            }
          }
          return {
            messages,
            userDecisionResponseAttempts: removeUserDecisionResponseAttempts(
              s.userDecisionResponseAttempts,
              [msg.toolUseId, msg.originalToolUseId],
            ),
            ...(stoppedTask ? { backgroundAgentTasks } : {}),
            chatState: parentToolUseId
              ? s.chatState
              : hasPendingPermissionRequests(s)
                ? 'permission_pending'
                : 'thinking',
            activeThinkingId: parentToolUseId ? s.activeThinkingId : null,
          }
        })
        if (consumePendingTaskToolUseId(sessionId, msg.toolUseId)) {
          useCLITaskStore.getState().refreshTasks(sessionId)
        }
        break
      }

      case 'permission_request':
        if (msg.toolName === 'AskUserQuestion' && msg.toolUseId) {
          // canUseTool may run before the stream emits tool_use_complete. The
          // permission request already carries the authoritative, fully parsed
          // input, so leaving the matching tool block pending hides the actual
          // question behind a generic "Preparing tool" card until the turn is
          // stopped. Cancel any delayed partial-input flush before promoting it.
          clearPendingToolInputDelta(sessionId)
        }
        notifyDesktop({
          dedupeKey: `permission:${msg.requestId}`,
          cooldownScope: 'permission-prompt',
          requestAttention: true,
          title: 'Claude Code Haha 需要你的确认',
          body: msg.toolName
            ? `${msg.toolName} 请求执行，正在等待允许。`
            : '有一个工具请求正在等待允许。',
          target: { type: 'session', sessionId },
        })
        update((s) => {
          const askUserQuestionToolUseId =
            msg.toolName === 'AskUserQuestion' ? msg.toolUseId : undefined
          const previousPermission = getPendingPermissionRecord(s)[msg.requestId]
          const preservesResponseAttempt =
            previousPermission?.toolName === msg.toolName &&
            previousPermission.toolUseId === msg.toolUseId
          const pendingPermission: PendingPermission = {
            requestId: msg.requestId,
            toolName: msg.toolName,
            toolUseId: msg.toolUseId,
            input: msg.input,
            description: msg.description,
            ...(preservesResponseAttempt && previousPermission.responseState
              ? { responseState: previousPermission.responseState }
              : {}),
            ...(preservesResponseAttempt && previousPermission.responseAttemptId
              ? { responseAttemptId: previousPermission.responseAttemptId }
              : {}),
          }
          const pendingPermissions = {
            ...getPendingPermissionRecord(s),
            [msg.requestId]: pendingPermission,
          }
          const hasPermissionMessage = s.messages.some((message) =>
            message.type === 'permission_request' && message.requestId === msg.requestId)
          const messages = askUserQuestionToolUseId
            ? upsertToolUseMessage(s.messages, askUserQuestionToolUseId, (existing) => ({
                id: existing?.id ?? nextId(),
                type: 'tool_use',
                toolName: msg.toolName,
                toolUseId: askUserQuestionToolUseId,
                originalToolUseId: existing?.originalToolUseId,
                input: msg.input,
                timestamp: existing?.timestamp ?? Date.now(),
                parentToolUseId: existing?.parentToolUseId,
                isPending: false,
              }))
            : hasPermissionMessage
              ? s.messages
              : [...s.messages, {
                  id: nextId(),
                  type: 'permission_request' as const,
                  requestId: msg.requestId,
                  toolName: msg.toolName,
                  toolUseId: msg.toolUseId,
                  input: msg.input,
                  description: msg.description,
                  timestamp: Date.now(),
                }]

          return {
            pendingPermission,
            pendingPermissions,
            chatState: 'permission_pending',
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
            messages,
            ...(askUserQuestionToolUseId && s.activeToolUseId === askUserQuestionToolUseId
              ? {
                  activeToolUseId: null,
                  activeToolName: null,
                  streamingToolInput: '',
                }
              : {}),
          }
        })
        break

      case 'computer_use_permission_request':
        notifyDesktop({
          dedupeKey: `computer-use-permission:${msg.requestId}`,
          cooldownScope: 'permission-prompt',
          requestAttention: true,
          title: 'Claude Code Haha 需要你的确认',
          body: msg.request.reason || 'Computer Use 正在等待允许。',
          target: { type: 'session', sessionId },
        })
        update((session) => {
          const pendingComputerUsePermission = {
            requestId: msg.requestId,
            request: msg.request,
          }
          const pendingComputerUsePermissions = {
            ...getPendingComputerUsePermissionRecord(session),
            [msg.requestId]: pendingComputerUsePermission,
          }
          return {
            pendingComputerUsePermission: getCurrentComputerUsePermission(
              pendingComputerUsePermissions,
              session.pendingComputerUsePermission,
            ),
            pendingComputerUsePermissions,
            chatState: 'permission_pending',
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
          }
        })
        break

      case 'user_decision_response_result': {
        // WebSocket payloads are external input. The compile-time ServerMessage
        // union cannot protect this reducer from malformed or version-skewed
        // frames. A correlated invalid result is itself uncertainty, so route
        // it to authoritative resync instead of guessing from an error code.
        if (!isUserDecisionResponseResultMessage(msg)) {
          const target = getUserDecisionResponseResultTarget(msg)
          if (!target) break
          update((session) => {
            const attempts = session.userDecisionResponseAttempts ?? {}
            const current = attempts[target.decisionId]
            if (
              !current ||
              current.attemptId !== target.attemptId ||
              current.state === 'already_resolved'
            ) return {}
            return {
              userDecisionResponseAttempts: {
                ...attempts,
                [target.decisionId]: Object.freeze({
                  attemptId: current.attemptId,
                  response: current.response,
                  state: 'rejected',
                  nextAction: 'resync',
                  ...(current.manualVerifyUsed ? { manualVerifyUsed: true } : {}),
                }),
              },
            }
          })
          break
        }
        let acceptedAttempt: UserDecisionResponseAttempt | undefined
        update((session) => {
          const attempts = session.userDecisionResponseAttempts ?? {}
          const current = attempts[msg.decisionId]
          if (
            !current ||
            current.attemptId !== msg.attemptId ||
            current.state === 'already_resolved'
          ) return {}
          if (current.state === 'accepted' && msg.state !== 'already_resolved') return {}
          if (
            current.state === 'rejected' &&
            current.nextAction === 'resync' &&
            msg.state !== 'already_resolved'
          ) return {}
          const indeterminateAfterManualVerify =
            msg.state === 'indeterminate' && current.manualVerifyUsed === true
          const nextAttempt: UserDecisionResponseAttempt = Object.freeze({
            attemptId: current.attemptId,
            response: current.response,
            state: indeterminateAfterManualVerify ? 'rejected' : msg.state,
            ...(indeterminateAfterManualVerify
              ? {
                  error: Object.freeze({ ...msg.error }),
                  nextAction: 'resync' as const,
                }
              : 'error' in msg
              ? { error: Object.freeze({ ...msg.error }) }
              : {}),
            ...(!indeterminateAfterManualVerify && 'nextAction' in msg
              ? { nextAction: msg.nextAction }
              : {}),
            ...(current.manualVerifyUsed ? { manualVerifyUsed: true } : {}),
          })
          if (nextAttempt.state === 'accepted') acceptedAttempt = nextAttempt
          return {
            userDecisionResponseAttempts: {
              ...attempts,
              [msg.decisionId]: nextAttempt,
            },
          }
        })
        if (acceptedAttempt) {
          scheduleUserDecisionWatchdog(
            set,
            sessionId,
            msg.decisionId,
            acceptedAttempt,
            'accepted',
          )
        }
        break
      }

      case 'permission_response_failed':
        update((session) => {
          const pendingPermissions = getPendingPermissionRecord(session)
          const current = pendingPermissions[msg.requestId]
          if (
            !current ||
            current.toolName !== 'AskUserQuestion' ||
            current.responseState !== 'submitting'
          ) return {}

          if (msg.retryable) {
            const {
              responseState: _responseState,
              responseAttemptId: _responseAttemptId,
              ...retryablePermission
            } = current
            pendingPermissions[msg.requestId] = retryablePermission
            return {
              pendingPermissions,
              pendingPermission: session.pendingPermission?.requestId === msg.requestId
                ? retryablePermission
                : session.pendingPermission ?? retryablePermission,
              chatState: 'permission_pending',
            }
          }

          delete pendingPermissions[msg.requestId]
          const remainingPermissions = Object.values(pendingPermissions)
          return {
            pendingPermissions,
            pendingPermission: remainingPermissions[remainingPermissions.length - 1] ?? null,
            chatState: getChatStateAfterPermissionResolution(
              session,
              remainingPermissions.length > 0 ||
                Object.keys(getPendingComputerUsePermissionRecord(session)).length > 0,
              undefined,
            ),
          }
        })
        break

      case 'permission_resolved':
        update((session) => {
          if (msg.permissionType === 'computer_use') {
            const pendingComputerUsePermissions = getPendingComputerUsePermissionRecord(session)
            if (!pendingComputerUsePermissions[msg.requestId]) return {}
            delete pendingComputerUsePermissions[msg.requestId]
            const remainingPermissions = Object.values(pendingComputerUsePermissions)

            return {
              pendingComputerUsePermissions,
              pendingComputerUsePermission: getCurrentComputerUsePermission(
                pendingComputerUsePermissions,
                session.pendingComputerUsePermission,
              ),
              chatState: getChatStateAfterPermissionResolution(
                session,
                Object.keys(getPendingPermissionRecord(session)).length > 0 ||
                  remainingPermissions.length > 0,
                msg.allowed,
              ),
            }
          }

          const pendingPermissions = getPendingPermissionRecord(session)
          if (!pendingPermissions[msg.requestId]) return {}
          delete pendingPermissions[msg.requestId]
          const remainingPermissions = Object.values(pendingPermissions)
          return {
            pendingPermissions,
            pendingPermission: remainingPermissions[remainingPermissions.length - 1] ?? null,
            chatState: getChatStateAfterPermissionResolution(
              session,
              remainingPermissions.length > 0 ||
                Object.keys(getPendingComputerUsePermissionRecord(session)).length > 0,
              msg.allowed,
            ),
          }
        })
        break

      case 'permission_requests_snapshot': {
        update((session) => {
          const freshConnectionSnapshot = session.connectionSnapshotReady === false
          const toolRequestIds = new Set(msg.toolRequestIds)
          const legacyFilteredPermissions = Object.fromEntries(
            Object.entries(getPendingPermissionRecord(session))
              .filter(([requestId]) => toolRequestIds.has(requestId))
              .map(([requestId, permission]) => {
                if (
                  !freshConnectionSnapshot ||
                  msg.userDecisions !== undefined ||
                  permission.toolName !== 'AskUserQuestion'
                ) {
                  return [requestId, permission]
                }
                const {
                  responseState: _responseState,
                  responseAttemptId: _responseAttemptId,
                  ...editablePermission
                } = permission
                return [requestId, editablePermission]
              }),
          )
          const pendingPermissions = reconcileAskPermissionsWithUserDecisions(
            session,
            legacyFilteredPermissions,
            msg.userDecisions,
          )
          const computerUseRequestIds = new Set(msg.computerUseRequestIds)
          const pendingComputerUsePermissions = Object.fromEntries(
            Object.entries(getPendingComputerUsePermissionRecord(session))
              .filter(([requestId]) => computerUseRequestIds.has(requestId)),
          )
          const remainingPermissions = Object.values(pendingPermissions)
          const remainingComputerUsePermissions = Object.values(pendingComputerUsePermissions)
          const hasRemainingPermissions = remainingPermissions.length > 0 ||
            remainingComputerUsePermissions.length > 0
          const reconciledAttempts = reconcileUserDecisionResponseAttempts(
            session.userDecisionResponseAttempts,
            msg.userDecisions,
            freshConnectionSnapshot,
          )

          return {
            connectionSnapshotReady: true,
            userDecisionSnapshot: msg.userDecisions,
            userDecisionResponseAttempts: reconciledAttempts,
            pendingPermissions,
            pendingPermission: remainingPermissions[remainingPermissions.length - 1] ?? null,
            pendingComputerUsePermissions,
            pendingComputerUsePermission: getCurrentComputerUsePermission(
              pendingComputerUsePermissions,
              session.pendingComputerUsePermission,
            ),
            chatState: hasRemainingPermissions
              ? 'permission_pending'
              : !msg.turnActive
                ? 'idle'
                : session.chatState === 'idle' || session.chatState === 'permission_pending'
                  ? 'thinking'
                  : session.chatState,
          }
        })
        break
      }

      case 'message_complete': {
        const session = get().sessions[sessionId]
        if (!session) break
        if (consumeAllPendingTaskToolUseIds(sessionId)) {
          const cliTaskStore = useCLITaskStore.getState()
          if (cliTaskStore.sessionId === sessionId) {
            void cliTaskStore.refreshTasks(sessionId)
          }
        }
        if (session.suppressNextTaskNotificationResponse) {
          consumePendingDelta(sessionId)
          clearPendingToolInputDelta(sessionId)
          if (session.elapsedTimer) clearInterval(session.elapsedTimer)
          const hasRunningBackgroundAgents = hasRunningBackgroundTasks(session.backgroundAgentTasks)
          update((current) => ({
            tokenUsage: msg.usage,
            chatState: 'idle',
            activeThinkingId: null,
            pendingPermission: null,
            pendingPermissions: {},
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            elapsedTimer: null,
            apiRetry: null,
            streamingFallback: null,
            streamingText: '',
            streamingToolInput: '',
            suppressNextTaskNotificationResponse: false,
            replaceHistoryOnCompletion: false,
            streamAttemptStartIndex: undefined,
            streamAttemptStartResponseChars: undefined,
            historyMutationEpoch: (current.historyMutationEpoch ?? 0) + 1,
          }))
          useTabStore.getState().updateTabStatus(sessionId, hasRunningBackgroundAgents ? 'running' : 'idle')
          reconcileCompletedTranscriptHistory(
            get,
            sessionId,
            session.replaceHistoryOnCompletion === true,
          )
          for (const queuedMessage of get().sessions[sessionId]?.queuedUserMessages ?? []) {
            get().sendQueuedUserMessage(sessionId, queuedMessage.id)
          }
          break
        }
        const completedAt = Date.now()
        const wasAgentRunning = session.chatState !== 'idle'
        const text = `${session.streamingText}${consumePendingDelta(sessionId)}`
        let completionMessages = session.messages
        if (text.trim()) {
          completionMessages = appendAssistantTextMessage(session.messages, text, completedAt)
          update(() => ({
            messages: completionMessages,
            streamingText: '',
          }))
        } else if (text !== session.streamingText) {
          update(() => ({ streamingText: text }))
        }
        const appendedCompletionMessage = completionMessages !== session.messages
        const finalMessages = markPendingToolUseMessagesStopped(completionMessages)
        const hasRunningBackgroundAgents = hasRunningBackgroundTasks(session.backgroundAgentTasks)
        if (session.elapsedTimer) clearInterval(session.elapsedTimer)
        update((current) => ({
          messages: finalMessages,
          tokenUsage: msg.usage,
          chatState: 'idle',
          activeThinkingId: null,
          pendingPermission: null,
          pendingPermissions: {},
          pendingComputerUsePermission: null,
          pendingComputerUsePermissions: {},
          elapsedTimer: null,
          apiRetry: null,
          streamingFallback: null,
          replaceHistoryOnCompletion: false,
          streamAttemptStartIndex: undefined,
          streamAttemptStartResponseChars: undefined,
          historyMutationEpoch: (current.historyMutationEpoch ?? 0) + 1,
        }))
        useTabStore.getState().updateTabStatus(sessionId, hasRunningBackgroundAgents ? 'running' : 'idle')
        const notification = wasAgentRunning && appendedCompletionMessage
          ? buildAgentCompletionNotification(sessionId, finalMessages, text)
          : null
        if (notification) {
          void notifyDesktop({
            dedupeKey: notification.dedupeKey,
            cooldownScope: 'agent-completion',
            title: notification.title,
            body: notification.body,
            target: { type: 'session', sessionId },
          })
        }
        reconcileCompletedTranscriptHistory(
          get,
          sessionId,
          session.replaceHistoryOnCompletion === true,
        )
        for (const queuedMessage of get().sessions[sessionId]?.queuedUserMessages ?? []) {
          get().sendQueuedUserMessage(sessionId, queuedMessage.id)
        }
        break
      }

      case 'user_message_replay': {
        update((session) => {
          const pendingText = `${session.streamingText}${consumePendingDelta(sessionId)}`
          const baseMessages = pendingText.trim()
            ? appendAssistantTextMessage(session.messages, pendingText, Date.now())
            : session.messages
          return {
            messages: appendReplayedUserMessage(
              baseMessages,
              msg.content,
              Date.now(),
              msg.messageUuid,
            ),
            ...(pendingText.trim() ? { streamingText: '' } : {}),
            activeThinkingId: null,
            suppressNextTaskNotificationResponse: false,
            replaceHistoryOnCompletion: false,
            stopAllSubagentsRequested: false,
            historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
          }
        })
        break
      }

      case 'error':
        update((s) => {
          const pendingText = `${s.streamingText}${consumePendingDelta(sessionId)}`
          let newMessages = s.messages
          if (pendingText.trim()) {
            newMessages = appendAssistantTextMessage(newMessages, pendingText, Date.now())
          }
          newMessages = dropPendingCompactSummaries(newMessages)
          newMessages = [
            ...newMessages,
            {
              id: nextId(),
              type: 'error',
              message: msg.message,
              code: msg.code,
              ...(msg.businessErrorCode ? { businessErrorCode: msg.businessErrorCode } : {}),
              timestamp: Date.now(),
            },
          ]
          return {
            messages: newMessages,
            userDecisionResponseAttempts: resyncInFlightUserDecisionAttempts(
              s.userDecisionResponseAttempts,
              Object.freeze({
                code: msg.code ?? 'CLIENT_SESSION_ERROR',
                message: msg.message,
              }),
            ),
            chatState: 'idle',
            activeThinkingId: null,
            streamingText: '',
            statusVerb: '',
            pendingPermission: null,
            pendingPermissions: {},
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            apiRetry: null,
            streamingFallback: null,
            suppressNextTaskNotificationResponse: false,
            streamAttemptStartIndex: undefined,
            streamAttemptStartResponseChars: undefined,
            historyMutationEpoch: (s.historyMutationEpoch ?? 0) + 1,
          }
        })
        useTabStore.getState().updateTabStatus(sessionId, 'error')
        {
          const session = get().sessions[sessionId]
          if (session?.elapsedTimer) {
            clearInterval(session.elapsedTimer)
            update(() => ({ elapsedTimer: null }))
          }
        }
        break

      case 'background_task_stop_failed':
        update((session) => {
          const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
          delete stoppingBackgroundTaskIds[msg.taskId]
          const task = session.backgroundAgentTasks?.[msg.taskId]
          if (!task && session.historyStatus === 'loading') {
            return {
              stoppingBackgroundTaskIds,
              pendingBackgroundTaskStopFailures: {
                ...session.pendingBackgroundTaskStopFailures,
                [msg.taskId]: msg.message,
              },
            }
          }
          const taskAlreadyFinished = task !== undefined && task.status !== 'running'
          return {
            stoppingBackgroundTaskIds,
            ...(taskAlreadyFinished ? {} : {
              messages: [
                ...session.messages,
                {
                  id: nextId(),
                  type: 'error',
                  message: msg.message,
                  code: 'STOP_BACKGROUND_TASK_FAILED',
                  timestamp: Date.now(),
                },
              ],
              historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
            }),
          }
        })
        break

      case 'team_created':
        useTeamStore.getState().handleTeamCreated(msg.teamName)
        break
      case 'team_update':
        useTeamStore.getState().handleTeamUpdate(msg.teamName, msg.members)
        break
      case 'team_deleted':
        useTeamStore.getState().handleTeamDeleted(msg.teamName)
        break
      case 'task_update':
        break
      case 'session_title_updated':
        useSessionStore.getState().updateSessionTitle(msg.sessionId, msg.title)
        useTabStore.getState().updateTabTitle(msg.sessionId, msg.title)
        break
      case 'system_notification':
        if (msg.subtype === 'slash_commands' && Array.isArray(msg.data)) {
          const incomingCommands = normalizeSlashCommandList(msg.data)
          update((session) => ({
            slashCommands: mergeSlashCommandUpdates(session.slashCommands, incomingCommands),
          }))
          void sessionsApi.getSlashCommands(sessionId)
            .then(({ commands }) => {
              if (!get().sessions[sessionId]) return
              set((s) => ({
                sessions: updateSessionIn(s.sessions, sessionId, () => ({
                  slashCommands: normalizeSlashCommandList(commands),
                })),
              }))
            })
            .catch(() => {
              // Keep the last known local + CLI union when the authoritative refresh is unavailable.
            })
        }
        if (msg.subtype === 'session_cleared') {
          const session = get().sessions[sessionId]
          if (session?.elapsedTimer) clearInterval(session.elapsedTimer)
          update(() => ({
            messages: [],
            streamingText: '',
            streamingToolInput: '',
            activeToolUseId: null,
            activeToolName: null,
            activeThinkingId: null,
            pendingPermission: null,
            pendingPermissions: {},
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            chatState: 'idle',
            elapsedTimer: null,
            elapsedSeconds: 0,
            statusVerb: '',
            apiRetry: null,
            streamingFallback: null,
            tokenUsage: { input_tokens: 0, output_tokens: 0 },
            streamingResponseChars: 0,
            streamAttemptStartIndex: undefined,
            streamAttemptStartResponseChars: undefined,
            slashCommands: [],
            activeGoal: null,
            backgroundAgentTasks: {},
            stoppingBackgroundTaskIds: {},
            agentTaskNotifications: {},
            pendingBackgroundTaskStopFailures: {},
            stopAllSubagentsRequested: false,
            queuedUserMessages: [],
            historyMutationEpoch: (session?.historyMutationEpoch ?? 0) + 1,
            historyStatus: 'ready',
            historyError: null,
          }))
          clearPendingDelta(sessionId)
          clearPendingTaskToolUseIds(sessionId)
          clearPendingToolParentUseIds(sessionId)
          useCLITaskStore.getState().clearTasks(sessionId)
          useSessionStore.getState().updateSessionTitle(sessionId, 'New Session')
          useSessionStore.getState().updateSessionMessageCount(sessionId, 0)
          useTabStore.getState().updateTabTitle(sessionId, 'New Session')
          useTabStore.getState().updateTabStatus(sessionId, 'idle')
        }
        if (msg.subtype === 'compact_boundary') {
          const metadata = compactMetadataFromUnknown(msg.data)
          const boundaryId = msg.data && typeof msg.data === 'object' && typeof (msg.data as Record<string, unknown>).boundaryId === 'string'
            ? (msg.data as Record<string, unknown>).boundaryId as string : undefined
          update((session) => boundaryId && session.messages.some(m => m.type === 'compact_summary' && m.boundaryId === boundaryId) ? session : ({
            chatState: session.chatState === 'compacting' ? 'thinking' : session.chatState,
            statusVerb: session.chatState === 'compacting' ? '' : session.statusVerb,
            compactCount: (session.compactCount ?? 0) + 1,
            messages: appendOrUpdateTailCompactSummary(
              session.messages,
              {
                title: typeof msg.message === 'string' && msg.message.trim()
                  ? msg.message
                  : 'Context compacted',
                phase: 'complete',
                ...(boundaryId ? { boundaryId } : {}),
                ...metadata,
              },
              Date.now(),
            ),
          }))
        }
        if (msg.subtype === 'compact_summary') {
          const summary = extractCompactSummaryContent(msg.message)
          if (summary) {
            update((session) => ({
              messages: appendOrUpdateTailCompactSummary(
                session.messages,
                {
                  title: 'Context compacted',
                  phase: 'complete',
                  summary,
                  ...compactMetadataFromUnknown(msg.data),
                },
                Date.now(),
              ),
            }))
          }
        }
        if (msg.subtype === 'memory_saved') {
          const files = normalizeMemoryEventFiles(msg.data)
          if (files.length > 0) {
            update((session) => ({
              messages: [
                ...session.messages,
                {
                  id: nextId(),
                  type: 'memory_event',
                  event: 'saved',
                  files,
                  message: msg.message,
                  teamCount: normalizeMemoryTeamCount(msg.data),
                  timestamp: Date.now(),
                },
              ],
            }))
          }
        }
        if (msg.subtype === 'goal_event') {
          const goalEvent = normalizeGoalEventData(msg.data, msg.message)
          if (goalEvent) {
            update((session) => ({
              activeGoal: applyGoalEventToActiveGoal(session.activeGoal ?? null, goalEvent, Date.now()),
              stopAllSubagentsRequested: false,
              messages: [
                ...session.messages,
                {
                  id: nextId(),
                  type: 'goal_event',
                  ...goalEvent,
                  timestamp: Date.now(),
                },
              ],
            }))
          }
        }
        if (msg.subtype === 'agent_stream_progress') {
          const progress = parseSubagentProgress(msg.data)
          if (progress) update(session => ({ subagentProgress: updateSubagentProgress(session.subagentProgress ?? {}, progress) }))
        }
        if ((msg.subtype === 'task_started' || msg.subtype === 'task_progress') && msg.data && typeof msg.data === 'object') {
          const taskEvent = normalizeBackgroundAgentTaskEvent(msg.data, msg.subtype)
          if (taskEvent && msg.subtype === 'task_progress' && get().sessions[sessionId]?.stopAllSubagentsRequested) {
            const previous = get().sessions[sessionId]?.backgroundAgentTasks?.[taskEvent.taskId]
            if (previous && previous.status !== 'running' &&
                (previous.taskType === 'local_agent' || previous.taskType === 'remote_agent') &&
                (!taskEvent.toolUseId || previous.toolUseId === taskEvent.toolUseId)) break
          }
          if (taskEvent) {
            const now = Date.now()
            let shouldUpdateIdleTabStatus = false
            let hasRunningBackgroundAgentsAfterUpdate = false
            update((session) => {
              const backgroundAgentTasks = upsertBackgroundAgentTask(
                session.backgroundAgentTasks ?? {},
                taskEvent,
                now,
              )
              shouldUpdateIdleTabStatus = session.chatState === 'idle'
              hasRunningBackgroundAgentsAfterUpdate = hasRunningBackgroundTasks(backgroundAgentTasks)
              const task = backgroundAgentTasks[taskEvent.taskId]
              const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
              if (
                msg.subtype === 'task_started' &&
                session.stopAllSubagentsRequested &&
                task &&
                isCancellableSubagentTask(task)
              ) {
                stoppingBackgroundTaskIds[task.taskId] = true
              }
              return {
                ...buildBackgroundTaskSessionUpdate(session, backgroundAgentTasks, task, now),
                stoppingBackgroundTaskIds,
                historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
              }
            })
            if (shouldUpdateIdleTabStatus) {
              useTabStore.getState().updateTabStatus(
                sessionId,
                hasRunningBackgroundAgentsAfterUpdate ? 'running' : 'idle',
              )
            }
          }
        }
        if (msg.subtype === 'task_notification' && msg.data && typeof msg.data === 'object') {
          const data = msg.data as Record<string, unknown>
          const taskEvent = normalizeBackgroundAgentTaskEvent(data, 'task_notification')
          const toolUseId =
            typeof data.tool_use_id === 'string' && data.tool_use_id.trim()
              ? data.tool_use_id
              : null
          const taskResult = readNonEmptyString(data, 'result')
          const taskStatus = data.status
          if (taskEvent) {
            const now = Date.now()
            let shouldUpdateIdleTabStatus = false
            let hasRunningBackgroundAgentsAfterUpdate = false
            update((session) => {
              const backgroundAgentTasks = upsertBackgroundAgentTask(
                session.backgroundAgentTasks ?? {},
                taskEvent,
                now,
              )
              shouldUpdateIdleTabStatus = session.chatState === 'idle'
              hasRunningBackgroundAgentsAfterUpdate = hasRunningBackgroundTasks(backgroundAgentTasks)
              const task = backgroundAgentTasks[taskEvent.taskId]
              const suppressNotificationResponse =
                (taskEvent.status === 'completed' ||
                  taskEvent.status === 'failed' ||
                  taskEvent.status === 'stopped') &&
                shouldSuppressTaskNotificationResponse(session)
              const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
              delete stoppingBackgroundTaskIds[taskEvent.taskId]
              return {
                ...buildBackgroundTaskSessionUpdate(session, backgroundAgentTasks, task, now),
                stoppingBackgroundTaskIds,
                ...(suppressNotificationResponse ? { suppressNextTaskNotificationResponse: true } : {}),
                agentTaskNotifications: {
                  ...session.agentTaskNotifications,
                  ...(toolUseId &&
                  (taskStatus === 'completed' ||
                    taskStatus === 'failed' ||
                    taskStatus === 'stopped')
                    ? {
                        [toolUseId]: {
                          taskId: taskEvent.taskId,
                          toolUseId,
                          status: taskStatus,
                          summary: taskEvent.summary,
                          result: taskResult,
                          outputFile: taskEvent.outputFile,
                          usage: taskEvent.usage,
                        },
                      }
                    : {}),
                },
                historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
              }
            })
            if (shouldUpdateIdleTabStatus) {
              useTabStore.getState().updateTabStatus(
                sessionId,
                hasRunningBackgroundAgentsAfterUpdate ? 'running' : 'idle',
              )
            }
          }
        }
        break
      case 'pong':
        break
    }
  },
}))

function updateOptimisticSessionTitle(sessionId: string, content: string): void {
  const title = deriveSessionTitle(content)
  if (!title) return

  const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId)
  if (!session || session.messageCount > 0 || !isPlaceholderSessionTitle(session.title)) return

  useSessionStore.getState().updateSessionTitle(sessionId, title)
  useTabStore.getState().updateTabTitle(sessionId, title)
}

// ─── History mapping helpers ─────────

type AssistantHistoryBlock = { type: string; text?: string; thinking?: string; name?: string; id?: string; original_tool_use_id?: string; input?: unknown }
type UserHistoryBlock = { type: string; text?: string; tool_use_id?: string; original_tool_use_id?: string; content?: unknown; is_error?: boolean; source?: { data?: string; media_type?: string }; mimeType?: string; media_type?: string; name?: string }

const TASK_NOTIFICATION_RE = /^<task-notification>\s*[\s\S]*<\/task-notification>$/i
const GOAL_EVENT_ACTIONS = new Set<GoalEventAction>([
  'created',
  'replaced',
  'status',
  'paused',
  'resumed',
  'completed',
  'cleared',
  'message',
])

/**
 * Check if text is a teammate-message (internal agent-to-agent communication).
 * Uses full open+close tag match to avoid false positives on user text
 * that merely mentions the tag name (e.g., pasting code or discussing the protocol).
 */
function isTeammateMessage(text: string): boolean {
  return text.includes('<teammate-message') && text.includes('</teammate-message>')
}

const SIMPLE_IMAGE_SOURCE_RE = /^\[Image source: (.+)\]$/
const DETAILED_IMAGE_SOURCE_RE = /^\[Image: source: (.+?)(?:, original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.)?\]$/
const IMAGE_RESIZE_METADATA_RE = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/
const VISUAL_SELECTION_PROMPT_HEADER = '请根据截图中编号 1 的蓝色标注修改本地前端。'

type VisualSelectionHistoryItem = {
  number: number
  displayName: string
  selector?: string
  note?: string
}

type VisualSelectionHistoryDisplay = {
  batch: boolean
  items: VisualSelectionHistoryItem[]
}

function getHistoryImageMediaType(block: UserHistoryBlock): string {
  const mediaType = block.source?.media_type ?? block.mimeType ?? block.media_type
  return mediaType?.startsWith('image/') ? mediaType : 'image/png'
}

function normalizeHistoryImageData(data: string | undefined, mediaType: string): string | undefined {
  const trimmed = data?.trim()
  if (!trimmed) return undefined
  if (/^data:image\//i.test(trimmed)) return trimmed
  return `data:${mediaType};base64,${trimmed}`
}

function extractImageMetadataSourcePath(text: string): string | undefined {
  const trimmed = text.trim()
  const simpleMatch = trimmed.match(SIMPLE_IMAGE_SOURCE_RE)
  if (simpleMatch?.[1]) return simpleMatch[1]
  const detailedMatch = trimmed.match(DETAILED_IMAGE_SOURCE_RE)
  if (detailedMatch?.[1]) return detailedMatch[1]
  return undefined
}

function isGeneratedImageMetadataText(text: string): boolean {
  return Boolean(extractImageMetadataSourcePath(text)) || IMAGE_RESIZE_METADATA_RE.test(text.trim())
}

/**
 * Strip the generated image-metadata lines (`[Image source: …]`, resize notes)
 * that the server appends to a user turn's text. The optimistic message never
 * carried them, so live-replay dedupe must normalize them away first — otherwise
 * `findCurrentTurnUserMessageIndex` never matches and the raw prompt leaks in as
 * a duplicate bubble. This was most visible on Windows, where the appended
 * absolute upload path (`[Image source: C:\Users\…\uploads\…png]`) made the
 * mismatch obvious, but it affects any message that carries an image.
 */
export function stripGeneratedImageMetadataLines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !isGeneratedImageMetadataText(line))
    .join('\n')
    .trim()
}

function parseVisualSelectionHistoryPrompt(text: string): VisualSelectionHistoryDisplay | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const header = lines[0]?.trim()
  if (header === VISUAL_SELECTION_BATCH_PROMPT_HEADER) {
    const items: VisualSelectionHistoryDisplay['items'] = []
    for (let index = 1; index < lines.length; index += 1) {
      const match = lines[index]?.trim().match(/^\[元素 (\d+)\]$/)
      if (!match) continue
      const number = Number(match[1])
      const endMarker = `[元素 ${number} 结束]`
      const block: string[] = []
      index += 1
      while (index < lines.length && lines[index]?.trim() !== endMarker) {
        block.push(lines[index] ?? '')
        index += 1
      }
      const parsedItem = parseVisualSelectionItem(block, number)
      if (parsedItem) items.push(parsedItem)
    }
    return items.length ? { batch: true, items } : null
  }
  if (header !== VISUAL_SELECTION_PROMPT_HEADER) return null

  const item = parseVisualSelectionItem(lines.slice(1), 1)
  return item ? { batch: false, items: [item] } : null
}

function parseVisualSelectionItem(
  lines: string[],
  number: number,
): VisualSelectionHistoryItem | null {
  let displayName: string | undefined
  let selector: string | undefined
  let note: string | undefined

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ''
    if (line.startsWith('目标元素：')) {
      displayName = line.slice('目标元素：'.length).trim()
    } else if (line.startsWith('Selector：')) {
      selector = line.slice('Selector：'.length).trim()
    } else if (line === '用户注释：') {
      const noteLines: string[] = []
      for (let noteIndex = index + 1; noteIndex < lines.length; noteIndex += 1) {
        const noteLine = lines[noteIndex] ?? ''
        if (noteLine.trim() === VISUAL_SELECTION_PROMPT_FOOTER) break
        noteLines.push(noteLine)
      }
      const trimmedNote = noteLines.join('\n').trim()
      note = trimmedNote || undefined
      break
    }
  }

  return displayName ? {
    number,
    displayName,
    ...(selector ? { selector } : {}),
    ...(note ? { note } : {}),
  } : null
}

function applyVisualSelectionHistoryDisplay(attachments: UIAttachment[], display: VisualSelectionHistoryDisplay): void {
  const imageAttachments = attachments.filter((attachment) => attachment.type === 'image')
  display.items.forEach((item, index) => {
    const imageAttachment = imageAttachments[index]
    if (!imageAttachment) return
    imageAttachment.name = item.displayName
    if (item.selector) imageAttachment.quote = item.selector
    if (item.note) imageAttachment.note = item.note
    if (display.batch) imageAttachment.selectionNumber = item.number
  })
}

function normalizeHistoryImageAttachment(block: UserHistoryBlock): UIAttachment {
  const mediaType = getHistoryImageMediaType(block)
  return {
    type: 'image',
    name: block.name || 'image',
    data: normalizeHistoryImageData(block.source?.data, mediaType),
    mimeType: mediaType,
  }
}

function applyImageMetadataSourcePaths(attachments: UIAttachment[], sourcePaths: string[]): void {
  let imageIndex = 0
  for (const sourcePath of sourcePaths) {
    const attachment = attachments
      .slice(imageIndex)
      .find((candidate) => candidate.type === 'image')
    if (!attachment) return
    imageIndex = attachments.indexOf(attachment) + 1
    attachment.path = sourcePath
    if (!attachment.name || attachment.name === 'image') {
      attachment.name = getReferenceName(sourcePath)
    }
  }
}

function extractHistoryTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []

  return content
    .flatMap((block) => {
      if (!block || typeof block !== 'object') return []
      const record = block as Record<string, unknown>
      return record.type === 'text' && typeof record.text === 'string'
        ? [record.text]
        : []
    })
    .map((text) => text.trim())
    .filter(Boolean)
}

const COMMAND_METADATA_TAGS = new Set([
  'command-name',
  'command-message',
  'command-args',
  'local-command-caveat',
  'skill-format',
])
const COMMAND_METADATA_BLOCK_RE = /<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/gi

function hasCommandMetadataTag(text: string): boolean {
  return (
    text.includes('<command-name>') ||
    text.includes('<command-message>') ||
    text.includes('<command-args>') ||
    text.includes('<local-command-caveat>') ||
    text.includes('<skill-format>')
  )
}

function isOnlyKnownCommandMetadata(text: string): boolean {
  const remainder = text.replace(COMMAND_METADATA_BLOCK_RE, (match, tag: string) => (
    COMMAND_METADATA_TAGS.has(tag.toLowerCase()) ? '' : match
  ))
  return remainder.trim().length === 0
}

function formatCommandMetadataDisplayText(
  commandName: string,
  args: string,
  skillFormat: boolean,
  commandMessage?: string,
): string {
  if (skillFormat) {
    return `Skill(${commandMessage || commandName.replace(/^\//, '')})`
  }

  const normalizedName = commandName.startsWith('/') ? commandName : `/${commandName}`
  return [normalizedName, args.trim()].filter(Boolean).join(' ')
}

function parseCommandMetadataText(text: string): string | null {
  const trimmed = text.trim()
  if (!hasCommandMetadataTag(trimmed)) return null
  if (!isOnlyKnownCommandMetadata(trimmed)) return null

  const commandName = readXmlTag(trimmed, 'command-name')
  if (!commandName) return null

  const args = readXmlTag(trimmed, 'command-args') ?? ''
  const commandMessage = readXmlTag(trimmed, 'command-message')
  const skillFormat = readXmlTag(trimmed, 'skill-format') === 'true'
  return formatCommandMetadataDisplayText(commandName, args, skillFormat, commandMessage)
}

function getCommandMetadataDisplayText(content: unknown): string | null {
  const textBlocks = extractHistoryTextBlocks(content)
  if (textBlocks.length === 0) return null

  const displayBlocks = textBlocks.map(parseCommandMetadataText)
  if (displayBlocks.some((text) => text === null)) return null
  return displayBlocks.join('\n')
}

function shouldHideCommandMetadataContent(content: unknown): boolean {
  const textBlocks = extractHistoryTextBlocks(content)
  if (textBlocks.length === 0) return false
  if (!textBlocks.some(hasCommandMetadataTag)) return false
  return getCommandMetadataDisplayText(content) === null
}

function isTaskNotificationContent(content: unknown): boolean {
  const textBlocks = extractHistoryTextBlocks(content)
  return textBlocks.length > 0 && textBlocks.every((text) => extractTaskNotificationXml(text) !== null)
}

function isSyntheticNoResponseAssistantContent(content: unknown): boolean {
  const textBlocks = extractHistoryTextBlocks(content)
  return textBlocks.length > 0 && textBlocks.every((text) => text.trim() === 'No response requested.')
}

function extractTaskNotificationXml(text: string): string | null {
  const trimmed = text.trim()
  if (TASK_NOTIFICATION_RE.test(trimmed)) return trimmed
  return trimmed.match(/<task-notification>\s*[\s\S]*?<\/task-notification>/i)?.[0] ?? null
}

function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function readXmlTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
  return match?.[1] ? decodeXmlText(match[1].trim()) : undefined
}

function readNonEmptyString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function readRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function normalizeHistoryToolResultContent(content: unknown, toolUseResult: unknown): unknown {
  const result = readRecord(toolUseResult)
  const answers = readRecord(result?.answers)
  if (!result || !answers || !Array.isArray(result.questions)) return content
  return {
    questions: result.questions,
    answers,
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  const record = readRecord(value)
  if (record) return record
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return readRecord(JSON.parse(trimmed))
  } catch {
    return null
  }
}

function findToolUseMessage(messages: UIMessage[], toolUseId: string): ToolCall | null {
  return messages.find((
    message,
  ): message is ToolCall =>
    message.type === 'tool_use' &&
    message.toolUseId === toolUseId) ?? null
}

function getStoppedBackgroundTaskFromToolResult(
  messages: UIMessage[],
  toolUseId: string,
  content: unknown,
): (Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'>) | null {
  const toolUse = findToolUseMessage(messages, toolUseId)
  if (!toolUse || !TASK_STOP_TOOL_NAMES.has(toolUse.toolName)) return null

  const input = readRecord(toolUse.input) ?? {}
  const output = parseJsonRecord(content) ?? {}
  const taskId = readNonEmptyString(output, 'task_id', 'taskId') ??
    readNonEmptyString(input, 'task_id', 'taskId', 'shell_id', 'shellId')
  if (!taskId) return null

  return {
    taskId,
    status: 'stopped',
    taskType: readNonEmptyString(output, 'task_type', 'taskType'),
    description: readNonEmptyString(output, 'command', 'description', 'message'),
    summary: readNonEmptyString(output, 'message'),
  }
}

function normalizeBackgroundTaskUsage(value: unknown): BackgroundAgentTaskUsage | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const usage: BackgroundAgentTaskUsage = {}
  const totalTokens = record.total_tokens ?? record.totalTokens
  const toolUses = record.tool_uses ?? record.toolUses
  const durationMs = record.duration_ms ?? record.durationMs
  if (typeof totalTokens === 'number') usage.totalTokens = totalTokens
  if (typeof toolUses === 'number') usage.toolUses = toolUses
  if (typeof durationMs === 'number') usage.durationMs = durationMs
  return Object.keys(usage).length > 0 ? usage : undefined
}

function normalizeBackgroundAgentTaskEvent(
  data: unknown,
  subtype: string,
): Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'> | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const taskId = readNonEmptyString(record, 'task_id', 'taskId')
  const toolUseId = readNonEmptyString(record, 'tool_use_id', 'toolUseId')
  const id = taskId ?? toolUseId
  if (!id) return null

  const rawStatus = readNonEmptyString(record, 'status')
  const status = rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped'
    ? rawStatus
    : rawStatus === 'killed'
      ? 'stopped'
      : subtype === 'task_notification'
        ? 'completed'
        : 'running'

  return {
    taskId: id,
    toolUseId,
    status,
    description: readNonEmptyString(record, 'description', 'message', 'title'),
    taskType: readNonEmptyString(record, 'task_type', 'taskType'),
    workflowName: readNonEmptyString(record, 'workflow_name', 'workflowName'),
    prompt: readNonEmptyString(record, 'prompt'),
    result: readNonEmptyString(record, 'result'),
    summary: readNonEmptyString(record, 'summary'),
    lastToolName: readNonEmptyString(record, 'last_tool_name', 'lastToolName'),
    outputFile: readNonEmptyString(record, 'output_file', 'outputFile'),
    usage: normalizeBackgroundTaskUsage(record.usage),
  }
}

function upsertBackgroundAgentTask(
  current: Record<string, BackgroundAgentTask>,
  event: Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'>,
  now: number,
): Record<string, BackgroundAgentTask> {
  const existingKey = current[event.taskId]
    ? event.taskId
    : event.toolUseId
      ? Object.keys(current).find((key) =>
        key === event.toolUseId || current[key]?.toolUseId === event.toolUseId)
      : undefined
  const existing = existingKey ? current[existingKey] : undefined
  const next = { ...current }
  if (existingKey && existingKey !== event.taskId) {
    delete next[existingKey]
  }
  const startsNewLifecycle = Boolean(existing && (
    (existing.status !== 'running' && event.status === 'running') ||
    (existing.status !== 'running' && event.status !== 'running' && hasTerminalTaskPayloadChanged(existing, event))
  ))
  return {
    ...next,
    [event.taskId]: {
      taskId: event.taskId,
      toolUseId: event.toolUseId ?? existing?.toolUseId,
      status: event.status,
      description: event.description ?? existing?.description,
      taskType: event.taskType ?? existing?.taskType,
      workflowName: event.workflowName ?? existing?.workflowName,
      prompt: event.prompt ?? existing?.prompt,
      result: event.result ?? existing?.result,
      summary: event.summary ?? existing?.summary,
      lastToolName: event.lastToolName ?? existing?.lastToolName,
      outputFile: event.outputFile ?? existing?.outputFile,
      usage: event.usage ?? existing?.usage,
      startedAt: startsNewLifecycle ? now : existing?.startedAt ?? now,
      updatedAt: now,
    },
  }
}

function hasTerminalTaskPayloadChanged(
  existing: BackgroundAgentTask,
  event: Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'>,
): boolean {
  return event.summary != null && event.summary !== existing.summary ||
    event.result != null && event.result !== existing.result ||
    event.outputFile != null && event.outputFile !== existing.outputFile ||
    event.usage != null && !areBackgroundTaskUsageEqual(event.usage, existing.usage)
}

function areBackgroundTaskUsageEqual(
  a: BackgroundAgentTaskUsage | undefined,
  b: BackgroundAgentTaskUsage | undefined,
): boolean {
  return a?.totalTokens === b?.totalTokens &&
    a?.toolUses === b?.toolUses &&
    a?.durationMs === b?.durationMs
}

function normalizeGoalEventData(
  data: unknown,
  fallbackMessage?: string,
): Omit<Extract<UIMessage, { type: 'goal_event' }>, 'id' | 'type' | 'timestamp'> | null {
  if (!data || typeof data !== 'object') {
    const message = typeof fallbackMessage === 'string' ? fallbackMessage.trim() : ''
    return message ? { action: 'message', message } : null
  }

  const record = data as Record<string, unknown>
  const action = typeof record.action === 'string' && GOAL_EVENT_ACTIONS.has(record.action as GoalEventAction)
    ? record.action as GoalEventAction
    : 'message'
  const read = (key: string) =>
    typeof record[key] === 'string' && record[key].trim()
      ? record[key].trim()
      : undefined
  return {
    action,
    status: read('status'),
    objective: read('objective'),
    budget: read('budget'),
    elapsed: read('elapsed'),
    continuations: read('continuations'),
    message: read('message') ?? (typeof fallbackMessage === 'string' ? fallbackMessage.trim() : undefined),
  }
}

function applyGoalEventToActiveGoal(
  current: ActiveGoalState | null,
  event: Omit<Extract<UIMessage, { type: 'goal_event' }>, 'id' | 'type' | 'timestamp'>,
  updatedAt: number,
): ActiveGoalState | null {
  if (event.action === 'cleared') return null
  if (
    event.action === 'message' &&
    event.message &&
    /no (active )?goal/i.test(event.message)
  ) {
    return current
  }
  if (event.action === 'message') return current
  const baseGoal = event.action === 'created' || event.action === 'replaced' ? null : current

  return {
    action: event.action,
    status: event.status ?? (event.action === 'completed' ? 'complete' : baseGoal?.status),
    objective: event.objective ?? baseGoal?.objective,
    budget: event.budget ?? baseGoal?.budget,
    elapsed: event.elapsed ?? baseGoal?.elapsed,
    continuations: event.continuations ?? baseGoal?.continuations,
    message: event.message ?? baseGoal?.message,
    updatedAt,
  }
}

function deriveActiveGoalFromMessages(messages: UIMessage[]): ActiveGoalState | null {
  return messages.reduce<ActiveGoalState | null>((activeGoal, message) => {
    if (message.type !== 'goal_event') return activeGoal
    return applyGoalEventToActiveGoal(activeGoal, message, message.timestamp)
  }, null)
}

function extractLocalCommandText(content: unknown): string | null {
  if (typeof content !== 'string') return null
  return content.trim() || null
}

function parseGoalCommandFromLocalCommand(content: unknown): { name: string; args: string } | null {
  const text = extractLocalCommandText(content)
  if (!text) return null
  const commandName = readXmlTag(text, 'command-name')
  if (!commandName) return null
  return {
    name: commandName.replace(/^\//, ''),
    args: readXmlTag(text, 'command-args') ?? '',
  }
}

function formatVisibleLocalCommand(command: { name: string; args: string }): string {
  const normalizedName = command.name.replace(/^\//, '')
  const args = command.args.trim()
  return `/${normalizedName}${args ? ` ${args}` : ''}`
}

function extractLocalCommandOutputText(content: unknown): string | null {
  const text = extractLocalCommandText(content)
  if (!text) return null
  return readXmlTag(text, 'local-command-stdout') ?? readXmlTag(text, 'local-command-stderr') ?? null
}

function isCompactLocalCommandOutput(output: string): boolean {
  return output.trim() === 'Compacted'
}

function parseGoalEventFromLocalCommandOutput(
  output: string,
  command: { name: string; args: string } | null,
): Omit<Extract<UIMessage, { type: 'goal_event' }>, 'id' | 'type' | 'timestamp'> | null {
  if (command && command.name !== 'goal') return null
  const trimmed = output.trim()
  if (!trimmed) return null

  if (trimmed === 'Goal cleared.' || trimmed.startsWith('Goal cleared:')) return { action: 'cleared', message: trimmed }
  if (trimmed === 'Goal marked complete.') return { action: 'completed', message: trimmed }
  if (trimmed === 'No active goal.') return { action: 'message', message: trimmed }
  if (trimmed.startsWith('Goal continuing:')) {
    return {
      action: 'status',
      status: 'continuing',
      message: trimmed,
    }
  }
  if (trimmed.startsWith('Goal set:')) {
    const objective = trimmed.slice('Goal set:'.length).trim()
    return {
      action: 'created',
      status: 'active',
      objective: objective || undefined,
      message: trimmed,
    }
  }

  return command?.name === 'goal' ? { action: 'message', message: trimmed } : null
}

function extractTaskNotification(content: unknown): AgentTaskNotification | null {
  const xml = extractHistoryTextBlocks(content)
    .map((text) => extractTaskNotificationXml(text))
    .find((value): value is string => value !== null)
  if (!xml) return null

  const toolUseId = readXmlTag(xml, 'tool-use-id')
  const status = readXmlTag(xml, 'status')
  if (
    !toolUseId ||
    (status !== 'completed' && status !== 'failed' && status !== 'stopped')
  ) {
    return null
  }

  const taskId = readXmlTag(xml, 'task-id') || toolUseId
  const summary = readXmlTag(xml, 'summary')
  const result = readXmlTag(xml, 'result')
  const outputFile = readXmlTag(xml, 'output-file')
  return {
    taskId,
    toolUseId,
    status,
    ...(summary ? { summary } : {}),
    ...(result ? { result } : {}),
    ...(outputFile ? { outputFile } : {}),
  }
}

function agentNotificationRecordFromList(
  notifications: AgentTaskNotification[],
): Record<string, AgentTaskNotification> {
  return Object.fromEntries(
    notifications.map((notification) => [notification.toolUseId, notification]),
  )
}

function backgroundTaskRecordFromNotifications(
  notifications: AgentTaskNotification[],
): Record<string, BackgroundAgentTask> {
  return notifications.reduce<Record<string, BackgroundAgentTask>>((tasks, notification) => {
    const parsedTimestamp = notification.timestamp ? new Date(notification.timestamp).getTime() : NaN
    const now = Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now()
    return upsertBackgroundAgentTask(tasks, {
      taskId: notification.taskId,
      toolUseId: notification.toolUseId,
      status: notification.status,
      summary: notification.summary,
      outputFile: notification.outputFile,
      usage: notification.usage,
    }, now)
  }, {})
}

function mergeBackgroundAgentTaskRecords(
  current: Record<string, BackgroundAgentTask>,
  restored: Record<string, BackgroundAgentTask>,
): Record<string, BackgroundAgentTask> {
  return Object.values(restored).reduce(
    (tasks, task) => {
      const existing = tasks[task.taskId] ?? (task.toolUseId
        ? Object.values(tasks).find((candidate) => candidate.toolUseId === task.toolUseId)
        : undefined)
      if (
        existing?.status === 'running' &&
        task.status !== 'running' &&
        task.updatedAt < existing.startedAt
      ) {
        return tasks
      }
      return upsertBackgroundAgentTask(tasks, task, task.updatedAt)
    },
    current,
  )
}

function reconcilePendingBackgroundTaskStopFailures(
  session: PerSessionState,
  backgroundAgentTasks: Record<string, BackgroundAgentTask>,
  messages: UIMessage[],
): Pick<
  PerSessionState,
  | 'messages'
  | 'pendingBackgroundTaskStopFailures'
  | 'stoppingBackgroundTaskIds'
  | 'historyMutationEpoch'
> {
  const pendingFailures = { ...session.pendingBackgroundTaskStopFailures }
  const hasPendingFailures = Object.keys(pendingFailures).length > 0
  const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
  let nextMessages = messages

  for (const [taskId, message] of Object.entries(pendingFailures)) {
    const task = backgroundAgentTasks[taskId]
    if (!task || task.status === 'running') {
      nextMessages = [
        ...nextMessages,
        {
          id: nextId(),
          type: 'error',
          message,
          code: 'STOP_BACKGROUND_TASK_FAILED',
          timestamp: Date.now(),
        },
      ]
    }
    delete pendingFailures[taskId]
    delete stoppingBackgroundTaskIds[taskId]
  }

  return {
    messages: nextMessages,
    pendingBackgroundTaskStopFailures: pendingFailures,
    stoppingBackgroundTaskIds,
    historyMutationEpoch: (session.historyMutationEpoch ?? 0) + (hasPendingFailures ? 1 : 0),
  }
}

function buildAbortedHistoryLoadUpdate(
  session: PerSessionState,
): Partial<PerSessionState> {
  const hasPendingStopFailures =
    Object.keys(session.pendingBackgroundTaskStopFailures ?? {}).length > 0
  return {
    ...(session.historyStatus === 'loading' ? { historyStatus: 'idle' as const } : {}),
    ...(hasPendingStopFailures
      ? reconcilePendingBackgroundTaskStopFailures(
          session,
          session.backgroundAgentTasks ?? {},
          session.messages,
        )
      : {}),
  }
}

const TEAMMATE_CONTENT_REGEX = /<teammate-message\s+teammate_id="([^"]+)"[^>]*>\n?([\s\S]*?)\n?<\/teammate-message>/g

function extractVisibleTeammateMessageContents(text: string): string[] {
  const contents: string[] = []

  for (const match of text.matchAll(TEAMMATE_CONTENT_REGEX)) {
    const content = match[2]?.trim()
    if (!content) continue

    if (content.startsWith('{') && content.endsWith('}')) {
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>
        if (typeof parsed.type === 'string' && AGENT_LIFECYCLE_TYPES.has(parsed.type)) {
          continue
        }
      } catch {
        // Keep non-JSON payloads that happen to look like JSON.
      }
    }

    contents.push(content)
  }

  return contents
}

function pushAssistantHistoryText(
  messages: UIMessage[],
  content: string,
  timestamp: number,
  model?: string,
  transcriptMessageId?: string,
): void {
  if (!content.trim()) return

  const last = messages[messages.length - 1]
  const canMergeIntoLast =
    last?.type === 'assistant_text' &&
    (
      transcriptMessageId
        ? last.transcriptMessageId === transcriptMessageId
        : !last.transcriptMessageId
    )
  if (canMergeIntoLast) {
    last.content += content
    if (model && !last.model) last.model = model
    if (transcriptMessageId && !last.transcriptMessageId) {
      last.transcriptMessageId = transcriptMessageId
    }
    return
  }

  messages.push({
    id: nextId(),
    type: 'assistant_text',
    content,
    timestamp,
    ...(transcriptMessageId ? { transcriptMessageId } : {}),
    ...(model ? { model } : {}),
  })
}

/**
 * Joins a thinking block onto the one before it.
 *
 * Two granularities arrive under the same `thinking` message: stream fragments, which
 * must be concatenated raw to rebuild one thought, and finished blocks, which are
 * separate thoughts and need a break between them. Gluing the second kind produced
 * "plan the fix carefullythen run tests" — and the test that shipped with it copied
 * that string into its expectation, so the run-together words became the pinned
 * behaviour rather than the bug they were.
 *
 * Merging adjacent blocks into one bubble is deliberate (see the history-mapping
 * test); only the missing separator was not.
 */
export function joinThinkingContent(previous: string, next: string, nextIsWholeBlock: boolean): string {
  if (!nextIsWholeBlock) return previous + next
  if (!previous) return next
  return `${previous}\n\n${next}`
}

function pushAssistantHistoryThinking(
  messages: UIMessage[],
  id: string,
  content: string,
  timestamp: number,
): void {
  // 与流式路径（case 'thinking'）保持同等防护：纯空白块不产生空壳气泡。
  if (!content.trim()) return

  const last = messages[messages.length - 1]
  if (last?.type === 'thinking') {
    // 流式落盘的快照会让同一段思考在 jsonl 里以"整块重发"或"前缀增长"的
    // 形态重复出现，逐字相同直接丢弃，前缀包含则用更全的新块替换旧块。
    // 合并时保留首个块的确定性 id，保证轮询重映射时 React key 稳定。
    if (last.content === content) return
    if (content.startsWith(last.content)) {
      last.content = content
      return
    }
    last.content = joinThinkingContent(last.content, content, true)
    return
  }

  messages.push({ id, type: 'thinking', content, timestamp })
}

type HistoryMappingOptions = {
  includeTeammateMessages?: boolean
}

function buildModelContent(content: string, attachments?: AttachmentRef[]): string {
  const paths = attachments
    ?.map((attachment) => attachment.path)
    .filter((path): path is string => typeof path === 'string' && path.length > 0) ?? []
  const trimmed = content.trim()
  if (paths.length === 0) return trimmed
  const prefix = paths.map((path) => `@"${path}"`).join(' ')
  return `${prefix} ${trimmed || 'Please analyze the attached files.'}`.trim()
}

function getReferenceName(referencePath: string): string {
  const normalized = referencePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const name = normalized.split('/').filter(Boolean).pop()
  return name || referencePath
}

function extractLeadingFileReferences(text: string): {
  content: string
  attachments?: UIAttachment[]
  modelContent?: string
} {
  const attachments: UIAttachment[] = []
  let remaining = text

  while (true) {
    const match = remaining.match(/^@"([^"]+)"\s*/)
    if (!match?.[1]) break

    attachments.push({
      type: 'file',
      name: getReferenceName(match[1]),
      path: match[1],
    })
    remaining = remaining.slice(match[0].length)
  }

  if (attachments.length === 0) {
    return { content: text }
  }

  return {
    content: remaining.trimStart(),
    attachments,
    modelContent: text,
  }
}

type WorkspaceReferenceHistoryDisplay = {
  content: string
  attachments: UIAttachment[]
}

function parseWorkspaceReferenceLocation(location: string): {
  path: string
  lineStart?: number
  lineEnd?: number
  diffSide?: 'old' | 'new'
} {
  const match = location.match(/^(.*?)(?::(old|new))?:L(\d+)(?:-L(\d+))?$/)
  if (!match?.[1] || !match[3]) return { path: location }

  const lineStart = Number(match[3])
  const lineEnd = Number(match[4] ?? match[3])
  return {
    path: match[1],
    lineStart,
    lineEnd,
    ...(match[2] === 'old' || match[2] === 'new' ? { diffSide: match[2] } : {}),
  }
}

function parseWorkspaceReferenceHistoryPrompt(text: string): WorkspaceReferenceHistoryDisplay | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trim() !== 'Referenced workspace context:') return null

  const attachments: UIAttachment[] = []
  let index = 1
  const isLocationHeader = (line: string) => /^@".+":$/.test(line.trim())

  while (index < lines.length) {
    const header = lines[index]?.trim() ?? ''
    const locationMatch = header.match(/^@"(.+)":$/)
    if (!locationMatch?.[1]) break

    const location = parseWorkspaceReferenceLocation(locationMatch[1])
    index += 1

    let note: string | undefined
    if (lines[index]?.trimStart().startsWith('Comment:')) {
      const noteLines = [lines[index]!.trimStart().slice('Comment:'.length).trimStart()]
      index += 1
      while (
        index < lines.length &&
        lines[index]!.trim() !== '' &&
        !/^`{3,}/.test(lines[index]!.trim()) &&
        !isLocationHeader(lines[index]!)
      ) {
        noteLines.push(lines[index]!)
        index += 1
      }
      note = noteLines.join('\n').trim() || undefined
    }

    let quote: string | undefined
    const fenceMatch = lines[index]?.trim().match(/^(`{3,})[^`]*$/)
    if (fenceMatch?.[1]) {
      const fence = fenceMatch[1]
      index += 1
      const quoteLines: string[] = []
      while (index < lines.length && lines[index]?.trim() !== fence) {
        quoteLines.push(lines[index]!)
        index += 1
      }
      if (index >= lines.length) return null
      index += 1
      quote = quoteLines.join('\n').trim() || undefined
    }

    attachments.push({
      type: 'file',
      name: getReferenceName(location.path),
      path: location.path,
      ...(location.lineStart ? { lineStart: location.lineStart } : {}),
      ...(location.lineEnd ? { lineEnd: location.lineEnd } : {}),
      ...(location.diffSide ? { diffSide: location.diffSide } : {}),
      ...(note ? { note } : {}),
      ...(quote ? { quote } : {}),
    })
  }

  if (attachments.length === 0) return null
  while (lines[index]?.trim() === '') index += 1
  return {
    content: lines.slice(index).join('\n').trim(),
    attachments,
  }
}

function pathsReferToSameFile(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  const normalizedLeft = left.replace(/\\/g, '/').replace(/^\.\//, '')
  const normalizedRight = right.replace(/\\/g, '/').replace(/^\.\//, '')
  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.endsWith(`/${normalizedRight}`) ||
    normalizedRight.endsWith(`/${normalizedLeft}`)
  )
}

type RestoredUserDisplay = {
  content: string
  attachments?: UIAttachment[]
  modelContent?: string
}

function extractRestoredUserDisplay(text: string): RestoredUserDisplay {
  const leading = extractLeadingFileReferences(text)
  const workspace = parseWorkspaceReferenceHistoryPrompt(leading.content)
  if (!workspace) return leading

  const unmatchedLeading = [...(leading.attachments ?? [])]
  for (const attachment of workspace.attachments) {
    const matchingIndex = unmatchedLeading.findIndex((candidate) =>
      pathsReferToSameFile(candidate.path, attachment.path),
    )
    if (matchingIndex >= 0) unmatchedLeading.splice(matchingIndex, 1)
  }

  const attachments = [...unmatchedLeading, ...workspace.attachments]
  return {
    content: workspace.content,
    attachments: attachments.length > 0 ? attachments : undefined,
    modelContent: text,
  }
}

// ConversationService stores data-only files as `${randomUUID()}-${sanitizedName}`
// and omits successfully inlined images from the replayed text content.
const MATERIALIZED_UPLOAD_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-(.+)$/i
const IMAGE_ONLY_REPLAY_FALLBACK = 'Please analyze the attached image.'

function isLikelyInlineImageAttachment(attachment: UIAttachment): boolean {
  if (attachment.type === 'image') return true
  if (attachment.mimeType?.startsWith('image/')) return true
  const candidate = attachment.path ?? attachment.name
  return /\.(png|jpe?g|gif|webp)$/i.test(candidate)
}

function replayAttachmentMatchesCurrent(
  replayAttachment: UIAttachment,
  currentAttachment: UIAttachment,
): boolean {
  if (pathsReferToSameFile(replayAttachment.path, currentAttachment.path)) return true
  if (currentAttachment.path || !replayAttachment.path) return false

  const replayName = getReferenceName(replayAttachment.path)
  const materializedName = replayName.match(MATERIALIZED_UPLOAD_NAME_RE)?.[1]
  if (!materializedName) return false

  const currentName = currentAttachment.name.replace(/[^a-zA-Z0-9._-]/g, '_')
  return Boolean(currentName) && materializedName === currentName
}

function replayAttachmentsMatchCurrent(
  replayAttachments: UIAttachment[],
  currentAttachments: UIAttachment[],
): boolean {
  if (currentAttachments.length === 0) return false

  const unmatchedCurrent = new Set(currentAttachments.map((_, index) => index))
  for (const replayAttachment of replayAttachments) {
    const matchingIndex = currentAttachments.findIndex((currentAttachment, index) =>
      unmatchedCurrent.has(index) && replayAttachmentMatchesCurrent(replayAttachment, currentAttachment),
    )
    if (matchingIndex < 0) return false
    unmatchedCurrent.delete(matchingIndex)
  }

  return [...unmatchedCurrent].every((index) =>
    isLikelyInlineImageAttachment(currentAttachments[index]!),
  )
}

// The server-side replay normalizes whitespace that the optimistic bubble
// keeps verbatim: `readXmlTag` trims <command-args> and
// formatCommandDisplayText re-joins name + args with a single space, so
// `/ego-browser␣␣https://…` replays as `/ego-browser https://…`. HTML
// collapses the extra space anyway, so a literal comparison would append a
// visually identical duplicate bubble. Compare with whitespace runs collapsed.
function collapseWhitespaceRuns(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function replayMatchesCurrentUserMessage(
  message: Extract<UIMessage, { type: 'user_text' }>,
  replayDisplay: RestoredUserDisplay,
  replayModelContent: string,
): boolean {
  const currentModelContent = (message.modelContent ?? message.content).trim()
  if (currentModelContent === replayModelContent) return true
  if (
    collapseWhitespaceRuns(currentModelContent) === collapseWhitespaceRuns(replayModelContent)
  ) {
    return true
  }

  const currentAttachments = message.attachments ?? []
  if (
    message.content.trim() === '' &&
    replayDisplay.content.trim() === IMAGE_ONLY_REPLAY_FALLBACK &&
    !replayDisplay.attachments?.length &&
    currentAttachments.length > 0 &&
    currentAttachments.every(isLikelyInlineImageAttachment)
  ) {
    return true
  }

  const currentDisplay = extractRestoredUserDisplay(currentModelContent)
  if (
    collapseWhitespaceRuns(currentDisplay.content) !== collapseWhitespaceRuns(replayDisplay.content)
  ) {
    return false
  }

  return replayAttachmentsMatchCurrent(
    replayDisplay.attachments ?? [],
    currentAttachments,
  )
}

export function appendReplayedUserMessage(
  messages: UIMessage[],
  content: string,
  timestamp: number,
  messageUuid?: string,
): UIMessage[] {
  if (messageUuid) {
    const replayedMessageIndex = messages.findIndex((message) => (
      message.type === 'user_text' && message.transcriptMessageId === messageUuid
    ))
    if (replayedMessageIndex >= 0) {
      return confirmReplayedUserMessage(messages, replayedMessageIndex)
    }
  }

  // The replayed text carries server-appended image-metadata lines that the
  // optimistic message never had. Normalize them away (same as the history
  // mapping) so the dedupe below can match the already-rendered message instead
  // of appending the raw prompt — paths and all — as a duplicate bubble.
  const sanitized = stripGeneratedImageMetadataLines(content) || content.trim()
  const parsed = extractRestoredUserDisplay(sanitized)
  const displayContent = parsed.content.trim()
  if (!displayContent && !parsed.attachments?.length) return messages

  const modelContent = parsed.modelContent ?? sanitized
  if (!messageUuid) {
    const currentTurnUserIndex = findCurrentTurnUserMessageIndex(messages, modelContent, parsed)
    if (currentTurnUserIndex >= 0) {
      return confirmReplayedUserMessage(messages, currentTurnUserIndex)
    }
  }

  return [
    ...messages,
    {
      id: nextId(),
      type: 'user_text',
      content: displayContent,
      ...(messageUuid ? { transcriptMessageId: messageUuid } : {}),
      ...(parsed.modelContent ? { modelContent: parsed.modelContent } : {}),
      ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
      timestamp,
    },
  ]
}

function confirmReplayedUserMessage(messages: UIMessage[], messageIndex: number): UIMessage[] {
  const optimisticMessage = messages[messageIndex]
  if (optimisticMessage?.type !== 'user_text') return messages
  if (!optimisticMessage.pending && !optimisticMessage.optimisticQueued) return messages

  const {
    pending: _pending,
    optimisticQueued: _optimisticQueued,
    ...confirmedMessage
  } = optimisticMessage
  return [
    ...messages.slice(0, messageIndex),
    confirmedMessage,
    ...messages.slice(messageIndex + 1),
  ]
}

function appendOptimisticQueuedUserMessage(
  messages: UIMessage[],
  message: QueuedUserMessage,
  timestamp: number,
): UIMessage[] {
  const displayContent = message.displayContent.trim()
  const modelContent = message.content.trim()
  const attachments = mapQueuedDisplayAttachments(message.displayAttachments)
  if (!displayContent && !attachments) return messages

  return [
    ...messages,
    {
      id: nextId(),
      type: 'user_text',
      content: displayContent,
      transcriptMessageId: message.messageUuid,
      ...(modelContent && modelContent !== displayContent ? { modelContent } : {}),
      ...(attachments ? { attachments } : {}),
      timestamp,
      pending: true,
      optimisticQueued: true,
    },
  ]
}

function mapQueuedDisplayAttachments(attachments?: AttachmentRef[]): UIAttachment[] | undefined {
  if (!attachments?.length) return undefined
  return attachments.map((attachment) => ({
    type: attachment.type,
    name: attachment.name || attachment.path || attachment.mimeType || attachment.type,
    path: attachment.path,
    data: attachment.data,
    mimeType: attachment.mimeType,
    isDirectory: attachment.isDirectory,
    lineStart: attachment.lineStart,
    lineEnd: attachment.lineEnd,
    diffSide: attachment.diffSide,
    hunkId: attachment.hunkId,
    note: attachment.note,
    quote: attachment.quote,
    selectionNumber: attachment.selectionNumber,
  }))
}

function findCurrentTurnUserMessageIndex(
  messages: UIMessage[],
  modelContent: string,
  replayDisplay: RestoredUserDisplay,
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type !== 'user_text') {
      continue
    }
    return replayMatchesCurrentUserMessage(message, replayDisplay, modelContent) ? index : -1
  }
  return -1
}

function replaceQueuedMessageDisplayContent(
  message: QueuedUserMessage,
  nextDisplayContent: string,
): string {
  const currentModelContent = message.content.trim()
  const currentDisplayContent = message.displayContent.trim()
  if (!currentModelContent) return nextDisplayContent
  if (!currentDisplayContent) return `${currentModelContent}\n\n${nextDisplayContent}`
  if (currentModelContent === currentDisplayContent) return nextDisplayContent

  const displaySuffix = `\n\n${currentDisplayContent}`
  if (currentModelContent.endsWith(displaySuffix)) {
    return `${currentModelContent.slice(0, -currentDisplayContent.length)}${nextDisplayContent}`
  }
  if (currentModelContent.endsWith(currentDisplayContent)) {
    return `${currentModelContent.slice(0, -currentDisplayContent.length)}${nextDisplayContent}`
  }
  return `${currentModelContent}\n\n${nextDisplayContent}`
}

/**
 * Reconstruct agentTaskNotifications from history.
 *
 * During a live session, background agents report completion via system_notification
 * events (task_notification). These are NOT persisted in JSONL history. On reload,
 * we reconstruct them by correlating Agent tool_use names with <teammate-message>
 * teammate_ids found in subsequent user messages.
 */
export function reconstructAgentNotifications(messages: MessageEntry[]): Record<string, AgentTaskNotification> {
  const taskNotifications = messages
    .filter((message) => message.type === 'user')
    .map((message) => extractTaskNotification(message.content))
    .filter((notification): notification is AgentTaskNotification => notification !== null)

  // Step 1: Collect Agent tool_use blocks → map agent name to toolUseId
  const agentNameToToolUseId = new Map<string, string>()

  for (const msg of messages) {
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      for (const block of msg.content as AssistantHistoryBlock[]) {
        if (block.type === 'tool_use' && block.name === 'Agent' && block.id) {
          const input = block.input as Record<string, unknown> | undefined
          const name = input?.name as string | undefined
          // Keep first toolUseId per name (consistent with first-wins for teammateContent)
          if (name && !agentNameToToolUseId.has(name)) agentNameToToolUseId.set(name, block.id)
        }
      }
    }
  }

  if (agentNameToToolUseId.size === 0) {
    return agentNotificationRecordFromList(taskNotifications)
  }

  // Step 2: Extract <teammate-message> content by teammate_id
  // Skip lifecycle messages (shutdown_approved, idle_notification, etc.)
  // which overwrite actual review content if stored later in history
  const teammateContent = new Map<string, string>()
  for (const msg of messages) {
    if (msg.type !== 'user') continue
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? (msg.content as Array<{ type?: string; text?: string }>).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n')
        : ''
    if (!text.includes('<teammate-message')) continue
    for (const match of text.matchAll(TEAMMATE_CONTENT_REGEX)) {
      if (match[1] && match[2]) {
        const content = match[2].trim()
        // Skip lifecycle JSON messages (shutdown, idle, terminated notifications)
        if (content.startsWith('{') && content.endsWith('}')) {
          try {
            const parsed = JSON.parse(content) as Record<string, unknown>
            if (typeof parsed.type === 'string' && AGENT_LIFECYCLE_TYPES.has(parsed.type)) continue
          } catch { /* not JSON, keep it */ }
        }
        // Only store the first meaningful content per teammate (avoid overwrite by later lifecycle msgs)
        if (!teammateContent.has(match[1])) {
          teammateContent.set(match[1], content)
        }
      }
    }
  }

  // Step 3: Correlate and build notifications
  const notifications: Record<string, AgentTaskNotification> = {}
  for (const [name, toolUseId] of agentNameToToolUseId) {
    const content = teammateContent.get(name)
    if (content) {
      notifications[toolUseId] = {
        taskId: toolUseId,
        toolUseId,
        status: 'completed',
        summary: content,
      }
    }
  }

  for (const notification of taskNotifications) {
    notifications[notification.toolUseId] = notification
  }

  return notifications
}

export function mapHistoryMessagesToUiMessages(
  messages: MessageEntry[],
  options?: HistoryMappingOptions,
): UIMessage[] {
  const includeTeammateMessages = options?.includeTeammateMessages === true
  const uiMessages: UIMessage[] = []
  let pendingTaskNotificationResponse = false
  let pendingGoalCommand: { name: string; args: string } | null = null

  for (const msg of messages) {
    if (msg.type === 'user' && isTaskNotificationContent(msg.content)) {
      pendingTaskNotificationResponse = true
      continue
    }
    if (msg.type === 'user') {
      pendingTaskNotificationResponse = false
      const commandDisplayText = getCommandMetadataDisplayText(msg.content)
      if (commandDisplayText) {
        uiMessages.push({
          id: msg.id || nextId(),
          type: 'user_text',
          content: commandDisplayText,
          ...(msg.id ? { transcriptMessageId: msg.id } : {}),
          timestamp: new Date(msg.timestamp).getTime(),
        })
        continue
      }
      if (shouldHideCommandMetadataContent(msg.content)) {
        continue
      }
    }
    if (msg.type === 'assistant' && pendingTaskNotificationResponse) {
      pendingTaskNotificationResponse = false
      if (isSyntheticNoResponseAssistantContent(msg.content)) continue
    }

    const timestamp = new Date(msg.timestamp).getTime()
    if (msg.type === 'system' && typeof msg.content === 'string') {
      if (msg.content.trim() === 'Conversation compacted' || msg.content.trim() === 'Context compacted') {
        const compactMessages = appendOrUpdateTailCompactSummary(
          uiMessages,
          { title: 'Context compacted', phase: 'complete', ...(msg.id ? { boundaryId: msg.id } : {}) },
          timestamp,
        )
        uiMessages.splice(0, uiMessages.length, ...compactMessages)
        continue
      }

      const localCommand = parseGoalCommandFromLocalCommand(msg.content)
      if (localCommand) {
        pendingGoalCommand = localCommand
        if (localCommand.name === 'goal') {
          uiMessages.push({
            id: msg.id || nextId(),
            type: 'user_text',
            content: formatVisibleLocalCommand(localCommand),
            timestamp,
          })
        }
        continue
      }

      const localCommandOutput = extractLocalCommandOutputText(msg.content)
      if (localCommandOutput) {
        const goalEvent = parseGoalEventFromLocalCommandOutput(localCommandOutput, pendingGoalCommand)
        pendingGoalCommand = null
        if (goalEvent) {
          uiMessages.push({
            id: msg.id || nextId(),
            type: 'goal_event',
            ...goalEvent,
            timestamp,
          })
        }
        continue
      }
    }
    if (msg.type === 'user' && typeof msg.content === 'string') {
      const localCommandOutput = extractLocalCommandOutputText(msg.content)
      if (localCommandOutput && isCompactLocalCommandOutput(localCommandOutput)) {
        continue
      }

      const compactSummary = extractCompactSummaryContent(msg.content)
      if (compactSummary) {
        const compactMessages = appendOrUpdateTailCompactSummary(
          uiMessages,
          {
            title: 'Context compacted',
            phase: 'complete',
            summary: compactSummary,
          },
          timestamp,
        )
        uiMessages.splice(0, uiMessages.length, ...compactMessages)
        continue
      }

      if (isTeammateMessage(msg.content)) {
        if (!includeTeammateMessages) continue
        const teammateContents = extractVisibleTeammateMessageContents(msg.content)
        if (teammateContents.length === 0) continue
        uiMessages.push({
          id: msg.id || nextId(),
          type: 'user_text',
          content: teammateContents.join('\n\n'),
          ...(msg.id ? { transcriptMessageId: msg.id } : {}),
          timestamp,
        })
        continue
      }
      const parsed = extractRestoredUserDisplay(msg.content)
      uiMessages.push({
        id: msg.id || nextId(),
        type: 'user_text',
        content: parsed.content,
        ...(msg.id ? { transcriptMessageId: msg.id } : {}),
        ...(parsed.modelContent ? { modelContent: parsed.modelContent } : {}),
        ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
        timestamp,
      })
      continue
    }
    if (msg.type === 'assistant' && typeof msg.content === 'string') {
      if (!msg.content.trim()) continue
      uiMessages.push({
        id: msg.id || nextId(),
        type: 'assistant_text',
        content: msg.content,
        ...(msg.id ? { transcriptMessageId: msg.id } : {}),
        timestamp,
        model: msg.model,
      })
      continue
    }
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      for (const [blockIndex, block] of (msg.content as AssistantHistoryBlock[]).entries()) {
        if (block.type === 'thinking' && block.thinking) pushAssistantHistoryThinking(uiMessages, `${msg.id}-block-${blockIndex}`, block.thinking, timestamp)
        else if (block.type === 'text' && block.text) {
          pushAssistantHistoryText(uiMessages, block.text, timestamp, msg.model, msg.id || undefined)
        }
        else if (block.type === 'tool_use') uiMessages.push({ id: `${msg.id}-block-${blockIndex}`, type: 'tool_use', toolName: block.name ?? 'unknown', toolUseId: block.id ?? '', originalToolUseId: block.original_tool_use_id, input: block.input, timestamp, parentToolUseId: msg.parentToolUseId })
      }
      continue
    }
    if ((msg.type === 'user' || msg.type === 'tool_result') && Array.isArray(msg.content)) {
      const visibleTextParts: string[] = []
      const modelTextParts: string[] = []
      const attachments: UIAttachment[] = []
      const imageSourcePaths: string[] = []
      const hasImageBlock = (msg.content as UserHistoryBlock[]).some((block) => block.type === 'image')
      for (const [blockIndex, block] of (msg.content as UserHistoryBlock[]).entries()) {
        if (block.type === 'text' && block.text && isTeammateMessage(block.text)) {
          modelTextParts.push(block.text)
          if (!includeTeammateMessages) continue
          visibleTextParts.push(...extractVisibleTeammateMessageContents(block.text))
        } else if (block.type === 'text' && block.text) {
          modelTextParts.push(block.text)
          const imageSourcePath = hasImageBlock ? extractImageMetadataSourcePath(block.text) : undefined
          if (imageSourcePath) {
            imageSourcePaths.push(imageSourcePath)
          }
          if (!hasImageBlock || !isGeneratedImageMetadataText(block.text)) {
            visibleTextParts.push(block.text)
          }
        }
        else if (block.type === 'image') attachments.push(normalizeHistoryImageAttachment(block))
        else if (block.type === 'file') attachments.push({ type: 'file', name: block.name || 'file' })
        else if (block.type === 'tool_result') uiMessages.push({
          id: `${msg.id}-block-${blockIndex}`,
          type: 'tool_result',
          toolUseId: block.tool_use_id ?? '',
          originalToolUseId: block.original_tool_use_id,
          content: normalizeHistoryToolResultContent(block.content, msg.toolUseResult),
          isError: !!block.is_error,
          timestamp,
          parentToolUseId: msg.parentToolUseId,
        })
      }
      applyImageMetadataSourcePaths(attachments, imageSourcePaths)
      if (visibleTextParts.length > 0 || attachments.length > 0) {
        const visibleText = visibleTextParts.join('\n')
        const modelText = modelTextParts.join('\n')
        const visualSelectionDisplay =
          msg.type === 'user' && hasImageBlock
            ? parseVisualSelectionHistoryPrompt(modelText)
            : null
        if (visualSelectionDisplay) {
          applyVisualSelectionHistoryDisplay(attachments, visualSelectionDisplay)
        }
        const parsed = extractRestoredUserDisplay(visibleText)
        const userContent = visualSelectionDisplay
          ? visualSelectionDisplay.batch
            ? t('browser.selection.batchMessage', { count: visualSelectionDisplay.items.length })
            : ''
          : parsed.content
        const modelContent = visualSelectionDisplay || modelText !== visibleText ? modelText : parsed.modelContent
        const allAttachments = [...(parsed.attachments ?? []), ...attachments]
        uiMessages.push({
          id: msg.id || nextId(),
          type: 'user_text',
          content: userContent,
          ...(msg.id ? { transcriptMessageId: msg.id } : {}),
          ...(modelContent ? { modelContent } : {}),
          attachments: allAttachments.length > 0 ? allAttachments : undefined,
          timestamp,
        })
      }
    }
    if (msg.type === 'system' && msg.content && typeof msg.content === 'object') {
      const subtype = (msg.content as { subtype?: unknown }).subtype
      if (subtype === 'memory_saved') {
        const files = normalizeMemoryEventFiles(msg.content)
        if (files.length > 0) {
          uiMessages.push({
            id: msg.id || nextId(),
            type: 'memory_event',
            event: 'saved',
            files,
            message: typeof (msg.content as { message?: unknown }).message === 'string'
              ? (msg.content as { message: string }).message
              : undefined,
            teamCount: normalizeMemoryTeamCount(msg.content),
            timestamp,
          })
        }
      }
    }
  }
  return uiMessages
}

function extractLastTodoWriteFromHistory(messages: MessageEntry[]): Array<{ content: string; status: string; activeForm?: string }> | null {
  let foundIndex = -1
  let todos: Array<{ content: string; status: string; activeForm?: string }> | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.parentToolUseId) continue
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      const blocks = msg.content as AssistantHistoryBlock[]
      for (let j = blocks.length - 1; j >= 0; j--) {
        const block = blocks[j]!
        if (block.type === 'tool_use' && block.name === 'TodoWrite') {
          const input = block.input as { todos?: unknown } | undefined
          if (input && Array.isArray(input.todos)) {
            todos = input.todos as Array<{ content: string; status: string; activeForm?: string }>
            foundIndex = i
            break
          }
        }
      }
      if (todos) break
    }
  }
  if (!todos) return null
  const allDone = todos.every((t) => t.status === 'completed')
  if (allDone) {
    for (let i = foundIndex + 1; i < messages.length; i++) {
      if (messages[i]!.type === 'user' && !messages[i]!.parentToolUseId && messages[i]!.content) return null
    }
  }
  return todos
}

const TASK_RELATED_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList'])
installRendererDebugObservation(() => buildRendererDebugSnapshot(useChatStore.getState().sessions))

function hasUserMessagesAfterTaskCompletion(messages: MessageEntry[]): boolean {
  let lastTaskIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.parentToolUseId) continue
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      const blocks = msg.content as AssistantHistoryBlock[]
      if (blocks.some((b) => b.type === 'tool_use' && TASK_RELATED_TOOL_NAMES.has(b.name ?? ''))) { lastTaskIndex = i; break }
    }
  }
  if (lastTaskIndex < 0) return false
  for (let i = lastTaskIndex + 1; i < messages.length; i++) {
    if (messages[i]!.type === 'user' && !messages[i]!.parentToolUseId) return true
  }
  return false
}
