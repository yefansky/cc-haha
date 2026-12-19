import { api, type ApiRequestOptions } from './client'
import type { FileResolutionRequest, FileResolutionResult } from '../lib/assistantFileResolution'
import type { SlashCommandOption } from '../types/slashCommand'
import type { AgentTaskNotification } from '../types/chat'
import type { LocalIndexStatus, SessionListItem, MessageEntry } from '../types/session'
import type { PermissionMode } from '../types/settings'
import type { TraceCallRecord, TraceRawBody, TraceSession } from '../types/trace'

export type TraceDiagnosticBundle = {
  file: string
  directory: string
  workDir: string
  prompt: string
  source: {
    sessionId: string
    callId: string
    rawRequestFile: string | null
    comparisonRawRequestFile: string | null
  }
}

export type SessionsResponse = {
  sessions: SessionListItem[]
  total: number
  index?: LocalIndexStatus
}
export type PetSessionRuntimeStatus = 'waiting' | 'failed' | 'review' | 'running' | 'idle'
export type SessionChatStatusResponse = {
  state: 'idle' | 'thinking' | 'compacting' | 'tool_executing'
  activityState: PetSessionRuntimeStatus
}
type MessagesResponse = {
  revision?: number
  compactCount?: number
  messages: MessageEntry[]
  taskNotifications?: AgentTaskNotification[]
  /** Number of parseable root transcript entries before the UI projection filters. */
  transcriptMessageCount?: number
  /** Present when the client requested a byte-budget page. */
  hasMoreBefore?: boolean
  nextBeforeId?: string | null
}
type CreateSessionResponse = { sessionId: string; workDir?: string }
export type BatchDeleteSessionsResponse = {
  ok: boolean
  successes: string[]
  failures: Array<{
    sessionId: string
    message: string
    code?: string
  }>
}
export type SessionGitWorktreeInfo = {
  enabled: boolean
  path: string | null
  plannedPath: string | null
  sourceWorkDir: string | null
  slug: string | null
  branch: string | null
}
export type SessionGitInfo = {
  branch: string | null
  repoName: string | null
  workDir: string
  changedFiles: number
  worktree: SessionGitWorktreeInfo | null
}
export type CreateSessionRepositoryOptions = {
  branch?: string | null
  worktree?: boolean
}
export type CreateSessionRequest = {
  workDir?: string
  repository?: CreateSessionRepositoryOptions
  permissionMode?: PermissionMode
}
export type BranchSessionRequest = {
  targetMessageId: string
  title?: string
}
export type BranchSessionResponse = {
  sessionId: string
  title: string
  workDir: string | null
  sourceSessionId: string
  targetMessageId: string
}
export type RepositoryBranchInfo = {
  name: string
  current: boolean
  local: boolean
  remote: boolean
  remoteRef?: string
  checkedOut: boolean
  worktreePath?: string
  /** Commit the branch points at; absent on servers predating the field. */
  commit?: string
}
export type RepositoryWorktreeInfo = {
  path: string
  branch: string | null
  current: boolean
}
export type RepositoryContextResult = {
  state: 'ok' | 'not_git_repo' | 'missing_workdir' | 'error'
  workDir: string
  repoRoot: string | null
  repoName: string | null
  currentBranch: string | null
  defaultBranch: string | null
  /** Commit `HEAD` resolves to; absent on servers predating the field. */
  headCommit?: string | null
  dirty: boolean
  branches: RepositoryBranchInfo[]
  worktrees: RepositoryWorktreeInfo[]
  error?: string
}
export type CreateRepositoryBranchRequest = {
  workDir: string
  name: string
  /** Branch the new one starts from, as named in `branches`. Defaults to HEAD. */
  from?: string | null
}
export type CreateRepositoryBranchResult = {
  branch: string
  baseRef: string
  context: RepositoryContextResult
}
export type HistoryCutMetadata = {
  revision?: number
  compactCount?: number
  removedToolUseIds?: string[]
  removedTaskIds?: string[]
}

export type SessionRewindResponse = HistoryCutMetadata & {
  target: {
    targetUserMessageId: string
    userMessageIndex: number
    userMessageCount: number
  }
  conversation: {
    messagesRemoved: number
    removedMessageIds?: string[]
  }
  code: {
    available: boolean
    reason?: string
    filesChanged: string[]
    insertions: number
    deletions: number
  }
  restoreAvailable?: boolean
  /**
   * Tool names whose file effects the checkpoint could not capture (a writing
   * shell command, a tool with no change extractor). Undo still works and still
   * restores every file it lists — these are the changes it will leave behind.
   */
  unverifiedChangeSources?: string[]
  /** What the executed rewind touched. Absent on dry-run previews. */
  mode?: SessionRewindMode
}

/** Response for editing a sent prompt; it never restores or inspects files. */
export type SessionMessageReplacementResponse = HistoryCutMetadata & {
  target: {
    targetUserMessageId: string
    userMessageIndex: number
    userMessageCount: number
  }
  conversation: {
    messagesRemoved: number
    removedMessageIds: string[]
  }
  mode: 'edit'
}

/**
 * `both` restores files and trims the transcript; `files` restores files while
 * preserving the transcript; `conversation` only trims.
 */
export type SessionRewindMode = 'both' | 'conversation' | 'files'

export type RecentProject = {
  projectPath: string
  realPath: string
  projectName: string
  isGit: boolean
  repoName: string | null
  branch: string | null
  modifiedAt: string
  sessionCount: number
}

export type SessionUsageSnapshot = {
  source?: 'current_process' | 'transcript'
  totalCostUSD: number
  costDisplay: string
  hasUnknownModelCost: boolean
  totalAPIDuration: number
  totalDuration: number
  totalLinesAdded: number
  totalLinesRemoved: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadInputTokens: number
  totalCacheCreationInputTokens: number
  totalWebSearchRequests: number
  models: Array<{
    model: string
    displayName: string
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
    webSearchRequests: number
    costUSD: number
    costDisplay: string
    contextWindow: number
    maxOutputTokens: number
  }>
}

export type SessionContextSnapshot = {
  categories: Array<{
    name: string
    tokens: number
    color: string
    isDeferred?: boolean
  }>
  totalTokens: number
  maxTokens: number
  rawMaxTokens: number
  percentage: number
  gridRows: Array<Array<{
    color: string
    isFilled: boolean
    categoryName: string
    tokens: number
    percentage: number
    squareFullness: number
  }>>
  model: string
  memoryFiles: Array<{ path: string; type: string; tokens: number }>
  mcpTools: Array<{ name: string; serverName: string; tokens: number; isLoaded?: boolean }>
  deferredBuiltinTools?: Array<{ name: string; tokens: number; isLoaded: boolean }>
  systemTools?: Array<{ name: string; tokens: number }>
  systemPromptSections?: Array<{ name: string; tokens: number }>
  agents: Array<{ agentType: string; source: string; tokens: number }>
  slashCommands?: {
    totalCommands: number
    includedCommands: number
    tokens: number
  }
  skills?: {
    totalSkills: number
    includedSkills: number
    tokens: number
    skillFrontmatter: Array<{ name: string; source: string; tokens: number }>
  }
  messageBreakdown?: {
    toolCallTokens: number
    toolResultTokens: number
    attachmentTokens: number
    assistantMessageTokens: number
    userMessageTokens: number
    toolCallsByType: Array<{ name: string; callTokens: number; resultTokens: number }>
    attachmentsByType: Array<{ name: string; tokens: number }>
  }
  apiUsage?: {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
  } | null
}

export type SessionContextStatus = {
  source: 'live' | 'transcript' | 'none'
  freshness: 'fresh' | 'stale' | 'estimated' | 'pending' | 'unavailable'
  refreshing: boolean
}

export type SessionInspectionResponse = {
  active: boolean
  status: {
    sessionId: string
    workDir: string
    permissionMode: string
    version?: string
    cwd?: string
    model?: string
    apiKeySource?: string
    outputStyle?: string
    tools?: string[]
    mcpServers?: Array<{ name: string; status: string }>
    slashCommandCount?: number
    skillCount?: number
  }
  usage?: SessionUsageSnapshot
  context?: SessionContextSnapshot
  contextEstimate?: SessionContextSnapshot
  contextStatus?: SessionContextStatus
  errors?: Record<string, string>
}

export type WorkspaceFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'copied'
  | 'type_changed'
  | 'unknown'

export type WorkspaceChangedFile = {
  path: string
  oldPath?: string
  status: WorkspaceFileStatus
  additions: number
  deletions: number
  statsUnavailable?: boolean
  isDirectory?: boolean
  isSymlink?: boolean
}
export type CopySessionResponse = Pick<BranchSessionResponse, 'sessionId' | 'title' | 'workDir' | 'sourceSessionId'>

export type WorkspaceStatusResult = {
  vcs?: 'svn'
  state: 'ok' | 'not_git_repo' | 'missing_workdir' | 'error'
  workDir: string
  repoName: string | null
  branch: string | null
  isGitRepo: boolean
  changedFiles: WorkspaceChangedFile[]
  error?: string
}

export type WorkspaceReadFileResult = {
  state: 'ok' | 'binary' | 'too_large' | 'missing' | 'error'
  path: string
  previewType?: 'text' | 'image'
  content?: string
  dataUrl?: string
  mimeType?: string
  language: string
  size: number
  truncated?: boolean
  readBytes?: number
  encoding?: WorkspaceTextEncoding
  error?: string
}

export type WorkspaceTextEncoding = 'auto' | 'utf8' | 'gbk'
export type WorkspaceComparisonEncodings = {
  left: WorkspaceTextEncoding
  right: WorkspaceTextEncoding
}

export type WorkspaceTreeEntry = {
  name: string
  path: string
  isDirectory: boolean
  isSymlink?: boolean
}

export type WorkspaceTreeResult = {
  state: 'ok' | 'missing' | 'error'
  path: string
  entries: WorkspaceTreeEntry[]
  error?: string
}

export type WorkspaceSearchResult = {
  state: 'ok'
  query: string
  truncated: boolean
  entries: WorkspaceTreeEntry[]
}

export type WorkspaceDiffResult = {
  state: 'ok' | 'missing' | 'not_git_repo' | 'error'
  path: string
  diff?: string
  comparison?: WorkspaceComparison
  error?: string
  encoding?: WorkspaceTextEncoding
}

export type WorkspaceComparisonSourceKind =
  | 'git_head'
  | 'svn_base'
  | 'session_baseline'
  | 'working_tree'
  | 'empty'

export type WorkspaceComparisonSide = {
  source: {
    kind: WorkspaceComparisonSourceKind
    path: string
    revision: string
  }
  exists: boolean
  state: 'ok' | 'missing' | 'binary' | 'undecodable' | 'too_large' | 'unavailable'
  content?: string
  contentFingerprint?: string
  size?: number
  requestedEncoding: WorkspaceTextEncoding
  actualEncoding?: Exclude<WorkspaceTextEncoding, 'auto'>
  bom: 'utf8' | 'none' | 'unknown'
  lineEnding: 'lf' | 'crlf' | 'cr' | 'mixed' | 'none' | 'unknown'
  writable: boolean
  readOnlyReason?: string
  error?: string
}

export type WorkspaceComparison = {
  schemaVersion: 1
  left: WorkspaceComparisonSide
  right: WorkspaceComparisonSide
}

export type WorkspaceWriteResult = {
  state: 'ok' | 'conflict' | 'missing' | 'binary' | 'error'
  path: string
  content?: string
  size?: number
  contentFingerprint?: string
  actualEncoding?: Exclude<WorkspaceTextEncoding, 'auto'>
  bom?: 'utf8' | 'none'
  lineEnding?: WorkspaceComparisonSide['lineEnding']
  error?: string
}

export type WorkspaceWriteRequest = {
  path: string
  expectedContent: string | null
  content: string | null
  expectedFingerprint?: string | null
  encoding?: Exclude<WorkspaceTextEncoding, 'auto'>
  bom?: 'utf8' | 'none'
  lineEnding?: WorkspaceComparisonSide['lineEnding']
}

export type SessionTurnCheckpoint = {
  /** Script-reported outputs without an implied restore baseline. */
  reportedFiles?: string[]
  target: SessionRewindResponse['target']
  conversation?: SessionRewindResponse['conversation']
  code: SessionRewindResponse['code']
  workDir?: string
  restoreAvailable?: boolean
  unverifiedChangeSources?: string[]
  createdAt?: string
  prompt?: string
}

export type SessionTurnCheckpointsResponse = {
  checkpoints: SessionTurnCheckpoint[]
}

export type TurnCheckpointDiffResult = WorkspaceDiffResult & {
  target?: SessionRewindResponse['target']
  workDir?: string
}

function buildWorkspacePath(
  sessionId: string,
  resource: 'status' | 'tree' | 'file' | 'diff' | 'svn-commit',
  workspacePath?: string,
  encoding?: WorkspaceTextEncoding,
  comparisonEncodings?: WorkspaceComparisonEncodings,
) {
  const query = new URLSearchParams()
  if (typeof workspacePath === 'string' && workspacePath.length > 0) {
    query.set('path', workspacePath)
  }
  if (encoding && encoding !== 'auto') query.set('encoding', encoding)
  if (comparisonEncodings) {
    query.set('leftEncoding', comparisonEncodings.left)
    query.set('rightEncoding', comparisonEncodings.right)
  }

  const qs = query.toString()
  return `/api/sessions/${sessionId}/workspace/${resource}${qs ? `?${qs}` : ''}`
}

export const sessionsApi = {
  list(params?: { project?: string; limit?: number; offset?: number }) {
    const query = new URLSearchParams()
    if (params?.project) query.set('project', params.project)
    if (params?.limit) query.set('limit', String(params.limit))
    if (params?.offset) query.set('offset', String(params.offset))
    const qs = query.toString()
    return api.get<SessionsResponse>(`/api/sessions${qs ? `?${qs}` : ''}`)
  },

  getMessages(
    sessionId: string,
    params?: { maxBytes?: number; beforeId?: string },
  ) {
    const query = new URLSearchParams()
    if (params?.maxBytes !== undefined) query.set('maxBytes', String(params.maxBytes))
    if (params?.beforeId) query.set('beforeId', params.beforeId)
    const qs = query.toString()
    return api.get<MessagesResponse>(
      `/api/sessions/${sessionId}/messages${qs ? `?${qs}` : ''}`,
    )
  },

  getChatStatus(sessionId: string, signal?: AbortSignal) {
    return api.get<SessionChatStatusResponse>(`/api/sessions/${sessionId}/chat/status`, { signal })
  },

  getTrace(sessionId: string) {
    return api.get<TraceSession>(`/api/sessions/${sessionId}/trace`)
  },

  getTraceCall(sessionId: string, callId: string) {
    return api.get<{ call: TraceCallRecord }>(`/api/sessions/${sessionId}/trace/calls/${callId}`)
  },

  getTraceRawBody(sessionId: string, callId: string, direction: 'request' | 'response') {
    return api.get<TraceRawBody>(
      `/api/sessions/${sessionId}/trace/calls/${callId}/raw?direction=${direction}`,
    )
  },

  createTraceDiagnosticBundle(
    sessionId: string,
    callId: string,
    body: { question: string; comparisonCallId?: string },
  ) {
    return api.post<TraceDiagnosticBundle>(
      `/api/sessions/${sessionId}/trace/calls/${callId}/diagnostic-bundle`,
      body,
    )
  },

  create(input?: string | CreateSessionRequest) {
    const body = typeof input === 'string'
      ? (input ? { workDir: input } : {})
      : (input ?? {})
    return api.post<CreateSessionResponse>('/api/sessions', body)
  },

  branch(sessionId: string, body: BranchSessionRequest) {
    return api.post<BranchSessionResponse>(`/api/sessions/${sessionId}/branch`, body)
  },

  copy(sessionId: string) {
    return api.post<CopySessionResponse>(`/api/sessions/${sessionId}/copy`)
  },

  delete(sessionId: string) {
    return api.delete<{ ok: true }>(`/api/sessions/${sessionId}`)
  },

  batchDelete(sessionIds: string[]) {
    return api.post<BatchDeleteSessionsResponse>('/api/sessions/batch-delete', { sessionIds })
  },

  rename(sessionId: string, title: string) {
    return api.patch<{ ok: true }>(`/api/sessions/${sessionId}`, { title })
  },

  getRecentProjects(limit?: number) {
    const query = typeof limit === 'number' ? `?limit=${limit}` : ''
    return api.get<{ projects: RecentProject[] }>(`/api/sessions/recent-projects${query}`)
  },

  getRepositoryContext(workDir: string) {
    const query = new URLSearchParams({ workDir })
    return api.get<RepositoryContextResult>(`/api/sessions/repository-context?${query.toString()}`)
  },

  createRepositoryBranch(body: CreateRepositoryBranchRequest) {
    return api.post<CreateRepositoryBranchResult>('/api/sessions/repository-branch', body)
  },

  getGitInfo(sessionId: string) {
    return api.get<SessionGitInfo>(`/api/sessions/${sessionId}/git-info`)
  },

  getSlashCommands(sessionId: string) {
    return api.get<{ commands: SlashCommandOption[] }>(`/api/sessions/${sessionId}/slash-commands`)
  },

  getInspection(sessionId: string, options?: { includeContext?: boolean; timeout?: number; contextOnly?: boolean }) {
    const query = new URLSearchParams()
    if (options?.includeContext !== undefined) {
      query.set('includeContext', options.includeContext ? '1' : '0')
    }
    if (options?.contextOnly) {
      query.set('contextOnly', '1')
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return api.get<SessionInspectionResponse>(`/api/sessions/${sessionId}/inspection${suffix}`, {
      timeout: options?.timeout ?? (options?.includeContext ? 45_000 : 25_000),
    })
  },

  getWorkspaceStatus(sessionId: string) {
    return api.get<WorkspaceStatusResult>(buildWorkspacePath(sessionId, 'status'))
  },

  getWorkspaceTree(sessionId: string, workspacePath = '') {
    return api.get<WorkspaceTreeResult>(buildWorkspacePath(sessionId, 'tree', workspacePath))
  },

  registerWorkspaceRoot(sessionId: string, path: string) {
    return api.post<{ path: string }>(`/api/sessions/${sessionId}/workspace/roots`, { path })
  },

  searchWorkspace(sessionId: string, query: string) {
    const params = new URLSearchParams({ query })
    return api.get<WorkspaceSearchResult>(`/api/sessions/${sessionId}/workspace/search?${params}`)
  },

  getWorkspaceFile(sessionId: string, workspacePath: string, encoding: WorkspaceTextEncoding = 'auto', options?: ApiRequestOptions) {
    return api.get<WorkspaceReadFileResult>(buildWorkspacePath(sessionId, 'file', workspacePath, encoding), options)
  },

  revalidateWorkspacePreview(sessionId: string, path: string, hash: string, encoding: WorkspaceTextEncoding = 'auto', signal?: AbortSignal) {
    return api.get<WorkspaceReadFileResult | { state: 'unchanged' }>(
      buildWorkspacePath(sessionId, 'file', path, encoding) + '&preview_hash=' + encodeURIComponent(hash),
      { signal },
    )
  },

  writeWorkspaceFile(
    sessionId: string,
    body: WorkspaceWriteRequest,
  ) {
    return api.put<WorkspaceWriteResult>(`/api/sessions/${sessionId}/workspace/file`, body)
  },

  resolveFileReference(sessionId: string, request: FileResolutionRequest, options?: ApiRequestOptions) {
    return api.post<FileResolutionResult>(`/api/sessions/${sessionId}/workspace/resolve-file-reference`, request, options)
  },

  commitWorkspaceSvn(sessionId: string, message: string) {
    return api.post<{ state: 'ok' | 'no_changes' | 'error'; output?: string; error?: string }>(
      buildWorkspacePath(sessionId, 'svn-commit'), { message },
    )
  },

  grantWorkspaceFileWriteAccess(sessionId: string, path: string) {
    return api.post<{ path: string }>(`/api/sessions/${sessionId}/workspace/file/write-access`, { path })
  },

  revertWorkspaceFile(sessionId: string, body: { path: string; expectedContent: string | null }) {
    return api.post<WorkspaceWriteResult>(`/api/sessions/${sessionId}/workspace/file/revert`, body)
  },

  getWorkspaceDiff(
    sessionId: string,
    workspacePath: string,
    encoding: WorkspaceTextEncoding = 'auto',
    comparisonEncodings?: WorkspaceComparisonEncodings,
  ) {
    return api.get<WorkspaceDiffResult>(buildWorkspacePath(
      sessionId,
      'diff',
      workspacePath,
      encoding,
      comparisonEncodings,
    ))
  },

  getTurnCheckpoints(sessionId: string) {
    return api.get<SessionTurnCheckpointsResponse>(`/api/sessions/${sessionId}/turn-checkpoints`)
  },

  getTurnCheckpointDiff(
    sessionId: string,
    targetUserMessageId: string,
    workspacePath: string,
    userMessageIndex?: number,
  ) {
    const query = new URLSearchParams()
    query.set('targetUserMessageId', targetUserMessageId)
    if (Number.isInteger(userMessageIndex)) {
      query.set('userMessageIndex', String(userMessageIndex))
    }
    query.set('path', workspacePath)
    return api.get<TurnCheckpointDiffResult>(
      `/api/sessions/${sessionId}/turn-checkpoints/diff?${query.toString()}`,
    )
  },

  rewind(sessionId: string, body: {
    operationId?: string
    expectedRevision?: number
    targetUserMessageId?: string
    userMessageIndex?: number
    expectedContent?: string
    dryRun?: boolean
    mode?: SessionRewindMode
    paths?: string[]
  }) {
    return api.post<SessionRewindResponse>(`/api/sessions/${sessionId}/rewind`, body, {
      timeout: 60_000,
    })
  },

  replaceMessage(sessionId: string, body: {
    operationId?: string
    expectedRevision?: number
    replacementMessageUuid?: string
    targetUserMessageId: string
    expectedContent?: string
  }) {
    return api.post<SessionMessageReplacementResponse>(
      `/api/sessions/${sessionId}/replace-message`,
      body,
      { timeout: 60_000 },
    )
  },
}
