import type {
  AgentConfig,
  ApplyResult,
  AttachmentUpload,
  ChatApproval,
  ChatConversation,
  ChatMessage,
  ChatMode,
  ChatSchedule,
  ChatSnapshot,
  CopyResult,
  Column,
  ModelOption,
  DiffSummary,
  Project,
  RepoActionResult,
  RepoStatus,
  ProjectContextFiles,
  ProjectSettings,
  Run,
  RunEvent,
  SubscriptionUsage,
  Task,
  TaskMode,
  ProjectDocument,
  RoleDefaults
} from './types'
import type { PublicChatScheduleSpec } from './chatSchedule'

/** Request/response API exposed to the renderer as `window.aide`. */
export interface AideApi {
  openrouter: import('./openrouter').OpenRouterApi
  remoteAccess: import('./remoteAccess').RemoteAccessApi
  mcpAccess: import('./mcpAccess').McpAccessApi
  mcp: import('./mcp').McpApi
  grill: import('./grill').GrillApi
  subscriptions: import('./subscriptions').SubscriptionsApi
  backup: import('./backup').BackupApi
  workers: {
    get(): Promise<AgentConfig[]>
    set(workers: AgentConfig[]): Promise<AgentConfig[]>
    onChanged(cb: (workers: AgentConfig[]) => void): () => void
  }
  roleDefaults: {
    get(): Promise<RoleDefaults>
    set(defaults: RoleDefaults): Promise<RoleDefaults>
    onChanged(cb: (defaults: RoleDefaults) => void): () => void
  }
  projects: {
    list(): Promise<Project[]>
    /** Opens a folder picker; returns null when cancelled. */
    create(): Promise<Project | null>
    update(id: string, patch: { name?: string; settings?: ProjectSettings }): Promise<Project>
    remove(id: string): Promise<void>
    context(id: string): Promise<ProjectContextFiles>
    /** Initializes a git repo with a first commit in the project folder. */
    /** Files in the project folder (all repos + root, excluding git-ignored), ranked for `query`. Paths are relative to the project root; directories end with '/'. */
    searchFiles(projectId: string, query: string, limit?: number): Promise<string[]>
  }
  repos: {
    list(projectId: string): Promise<RepoStatus[]>
    rescan(projectId: string): Promise<RepoStatus[]>
    /** Hides or shows a repo in the Repos tab; returns the updated project. */
    setHidden(projectId: string, repoPath: string, hidden: boolean): Promise<Project>
    setScanDepth(projectId: string, depth: number): Promise<Project>
    status(projectId: string, repoPath: string): Promise<RepoStatus>
    diff(projectId: string, repoPath: string, opts: { file?: string; staged?: boolean; untracked?: boolean }): Promise<string>
    stage(projectId: string, repoPath: string, files: string[] | 'all'): Promise<void>
    unstage(projectId: string, repoPath: string, files: string[] | 'all'): Promise<void>
    commit(projectId: string, repoPath: string, message: string): Promise<RepoActionResult>
    push(projectId: string, repoPath: string): Promise<RepoActionResult>
    deploy(projectId: string, repoPath: string): Promise<RepoActionResult>
  }
  documents: {
    list(projectId: string): Promise<ProjectDocument[]>
    read(projectId: string, path: string): Promise<string>
    remove(projectId: string, path: string): Promise<void>
    reveal(projectId: string, path: string): Promise<void>
  }
  models(): Promise<ModelOption[]>
  usage(opts?: { force?: boolean }): Promise<SubscriptionUsage>
  keepAwake: {
    get(): Promise<{ enabled: boolean; supported: boolean; untilFinished: boolean }>
    set(enabled: boolean): Promise<{ enabled: boolean; supported: boolean; untilFinished: boolean }>
    setUntilFinished(enabled: boolean): Promise<{ enabled: boolean; supported: boolean; untilFinished: boolean }>
  }
  chat: {
    conversations(projectId: string): Promise<ChatConversation[]>
    createConversation(projectId: string, title?: string): Promise<ChatConversation>
    deleteConversation(projectId: string, conversationId: string): Promise<ChatSnapshot>
    history(projectId: string, conversationId?: string): Promise<ChatSnapshot>
    send(projectId: string, content: string, images?: AttachmentUpload[], conversationId?: string): Promise<ChatSnapshot>
    attachmentData(messageId: string, attachmentId: string): Promise<string>
    cancel(projectId: string, messageId: string): Promise<void>
    clear(projectId: string, conversationId?: string): Promise<ChatSnapshot>
    schedules(projectId: string): Promise<ChatSchedule[]>
    agentAvailability(projectId: string): Promise<{ available: boolean; reason?: string }>
    createSchedule(input: { projectId: string; title: string; prompt: string; spec: PublicChatScheduleSpec; mode: ChatMode }): Promise<ChatSchedule>
    updateSchedule(id: string, patch: { title?: string; prompt?: string; spec?: PublicChatScheduleSpec; mode?: ChatMode; status?: 'active' | 'paused' }): Promise<ChatSchedule>
    removeSchedule(id: string): Promise<void>
    runScheduleNow(id: string, conversationId?: string): Promise<ChatSnapshot>
    approvals(projectId: string): Promise<ChatApproval[]>
    approve(id: string, input?: { secret?: string }): Promise<ChatApproval>
    reject(id: string, note?: string): Promise<ChatApproval>
    undoTurn(messageId: string): Promise<ChatMessage>
    setViewState(projectId: string | null, conversationId?: string | null): Promise<void>
  }
  tasks: {
    list(projectId: string): Promise<Task[]>
    /** `title` may be empty; an AI then generates it from the description. */
    create(input: { projectId: string; title: string; description: string; images?: AttachmentUpload[]; mode?: TaskMode; skipReview?: boolean; direct?: boolean }): Promise<Task>
    update(id: string, patch: { title?: string; description?: string }): Promise<Task>
    remove(id: string): Promise<void>
    /** Moves a task to `column`; `orderedIds` is the full new order of that column. */
    move(id: string, column: Column, orderedIds: string[]): Promise<Task>
    start(id: string, opts?: { workerIndex?: number }): Promise<void>
    cancel(id: string): Promise<void>
    /** Sends the task back to the worker with a human comment and optional attachments. */
    requestChanges(id: string, comment: string, images?: AttachmentUpload[]): Promise<void>
    /** Sends guidance to a running task (delivered to the worker right away); falls back to requestChanges when idle. */
    steer(id: string, comment: string, images?: AttachmentUpload[]): Promise<void>
    addAttachments(id: string, images: AttachmentUpload[]): Promise<Task>
    removeAttachment(id: string, attachmentId: string): Promise<Task>
    /** Returns a `data:` URL of the attachment, for image thumbnails or on-demand document downloads. */
    attachmentData(id: string, attachmentId: string): Promise<string>
    diffSummary(id: string): Promise<DiffSummary>
    diff(id: string): Promise<string>
    apply(id: string, opts?: { stash?: boolean }): Promise<ApplyResult>
    conflicts(id: string): Promise<{ withMain: string[]; inWorktree: string[] }>
    copyToMain(id: string, opts?: { stash?: boolean }): Promise<CopyResult>
    /** Merges main into the worktree; 'agent' lets the last worker resolve conflicts. */
    resolveConflicts(id: string, mode: 'agent' | 'manual'): Promise<{ conflicts: string[] }>
    discard(id: string): Promise<void>
    runs(id: string): Promise<Run[]>
    events(runId: string): Promise<RunEvent[]>
  }
  terminal: {
    /** Ensures a PTY exists for `id`; returns its buffered output for replay. */
    ensure(id: string, cwd: string): Promise<string>
    write(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    kill(id: string): Promise<void>
  }
  on: {
    chatChanged(cb: (message: ChatMessage) => void): () => void
    chatConversationChanged(cb: (conversation: ChatConversation) => void): () => void
    chatConversationRemoved(cb: (payload: { projectId: string; conversationId: string }) => void): () => void
    chatScheduleChanged(cb: (schedule: ChatSchedule) => void): () => void
    chatScheduleRemoved(cb: (payload: { id: string; projectId: string }) => void): () => void
    chatApprovalChanged(cb: (approval: ChatApproval) => void): () => void
    openChat(cb: (payload: { projectId: string; conversationId?: string; approvalId?: string }) => void): () => void
    chatCleared(cb: (payload: { projectId: string; conversationId?: string | null }) => void): () => void
    taskChanged(cb: (task: Task) => void): () => void
    taskRemoved(cb: (payload: { id: string; projectId: string }) => void): () => void
    runEvent(cb: (payload: RunEvent & { taskId: string }) => void): () => void
    runChanged(cb: (run: Run) => void): () => void
    terminalData(cb: (payload: { id: string; data: string }) => void): () => void
    deployOutput(cb: (payload: { projectId: string; repoPath: string; data: string }) => void): () => void
    terminalExit(cb: (payload: { id: string; code: number }) => void): () => void
    keepAwakeChanged(cb: (state: { enabled: boolean; supported: boolean; untilFinished: boolean }) => void): () => void
  }
}

export const IPC = {
  openrouterConnection: 'openrouter:connection',
  openrouterSaveKey: 'openrouter:saveKey',
  openrouterRemoveKey: 'openrouter:removeKey',
  openrouterTest: 'openrouter:test',
  openrouterBudget: 'openrouter:budget',
  openrouterSetBudget: 'openrouter:setBudget',
  openrouterRefreshModels: 'openrouter:refreshModels',
  openrouterCatalog: 'openrouter:catalog',
  openrouterSetEnabledModels: 'openrouter:setEnabledModels',
  openrouterSetFallbackEnabled: 'openrouter:setFallbackEnabled',
  evOpenrouterChanged: 'openrouter:changed',
  mcpList: 'mcp:list',
  mcpSave: 'mcp:save',
  mcpDelete: 'mcp:delete',
  mcpLogin: 'mcp:login',
  mcpCancelLogin: 'mcp:cancelLogin',
  mcpLogout: 'mcp:logout',
  mcpTest: 'mcp:test',
  subscriptionsList: 'subscriptions:list',
  subscriptionsAdd: 'subscriptions:add',
  subscriptionsLogin: 'subscriptions:login',
  subscriptionsRemove: 'subscriptions:remove',
  subscriptionsSetActive: 'subscriptions:setActive',
  subscriptionsRename: 'subscriptions:rename',
  evSubscriptionsChanged: 'subscriptions:changed',
  backupCreate: 'backup:create',
  backupPickRestore: 'backup:pickRestore',
  backupApplyRestore: 'backup:applyRestore',
  backupCancelRestore: 'backup:cancelRestore',
  backupDataPath: 'backup:dataPath',
  workersGet: 'workers:get',
  workersSet: 'workers:set',
  evWorkersChanged: 'workers:changed',
  roleDefaultsGet: 'roleDefaults:get',
  roleDefaultsSet: 'roleDefaults:set',
  evRoleDefaultsChanged: 'roleDefaults:changed',
  evRemoteAccessStatus: 'remoteAccess:status',
  evRemoteAccessPairing: 'remoteAccess:pairing',
  evRemoteAccessDevices: 'remoteAccess:devices',
  evMcpAccessStatus: 'mcpAccess:status',
  projectsList: 'projects:list',
  projectsCreate: 'projects:create',
  projectsUpdate: 'projects:update',
  projectsRemove: 'projects:remove',
  projectsContext: 'projects:context',
  projectsSearchFiles: 'projects:searchFiles',
  reposList: 'repos:list',
  reposRescan: 'repos:rescan',
  reposSetHidden: 'repos:setHidden',
  reposSetScanDepth: 'repos:setScanDepth',
  reposStatus: 'repos:status',
  reposDiff: 'repos:diff',
  reposStage: 'repos:stage',
  reposUnstage: 'repos:unstage',
  reposCommit: 'repos:commit',
  reposPush: 'repos:push',
  reposDeploy: 'repos:deploy',
  documentsList: 'documents:list',
  documentsRead: 'documents:read',
  documentsRemove: 'documents:remove',
  documentsReveal: 'documents:reveal',
  models: 'models:list',
  usage: 'usage:get',
  keepAwakeGet: 'keepAwake:get',
  keepAwakeSet: 'keepAwake:set',
  keepAwakeSetUntilFinished: 'keepAwake:setUntilFinished',
  chatConversations: 'chat:conversations',
  chatCreateConversation: 'chat:createConversation',
  chatDeleteConversation: 'chat:deleteConversation',
  chatHistory: 'chat:history',
  chatSend: 'chat:send',
  chatAttachmentData: 'chat:attachmentData',
  chatCancel: 'chat:cancel',
  chatClear: 'chat:clear',
  chatSchedules: 'chat:schedules',
  chatAgentAvailability: 'chat:agentAvailability',
  chatScheduleCreate: 'chat:scheduleCreate',
  chatScheduleUpdate: 'chat:scheduleUpdate',
  chatScheduleRemove: 'chat:scheduleRemove',
  chatScheduleRun: 'chat:scheduleRun',
  chatApprovals: 'chat:approvals',
  chatApprove: 'chat:approve',
  chatReject: 'chat:reject',
  chatUndoTurn: 'chat:undoTurn',
  chatSetViewState: 'chat:setViewState',
  evChatChanged: 'ev:chatChanged',
  evChatConversationChanged: 'ev:chatConversationChanged',
  evChatConversationRemoved: 'ev:chatConversationRemoved',
  evChatScheduleChanged: 'ev:chatScheduleChanged',
  evChatScheduleRemoved: 'ev:chatScheduleRemoved',
  evChatApprovalChanged: 'ev:chatApprovalChanged',
  evOpenChat: 'ev:openChat',
  evChatCleared: 'ev:chatCleared',
  grillEligible: 'grill:eligible',
  grillNext: 'grill:next',
  grillCancel: 'grill:cancel',
  grillSave: 'grill:save',
  tasksList: 'tasks:list',
  tasksCreate: 'tasks:create',
  tasksUpdate: 'tasks:update',
  tasksRemove: 'tasks:remove',
  tasksMove: 'tasks:move',
  tasksStart: 'tasks:start',
  tasksCancel: 'tasks:cancel',
  tasksRequestChanges: 'tasks:requestChanges',
  tasksSteer: 'tasks:steer',
  tasksAddAttachments: 'tasks:addAttachments',
  tasksRemoveAttachment: 'tasks:removeAttachment',
  tasksAttachmentData: 'tasks:attachmentData',
  tasksDiffSummary: 'tasks:diffSummary',
  tasksDiff: 'tasks:diff',
  tasksApply: 'tasks:apply',
  tasksConflicts: 'tasks:conflicts',
  tasksCopyToMain: 'tasks:copyToMain',
  tasksResolveConflicts: 'tasks:resolveConflicts',
  tasksDiscard: 'tasks:discard',
  tasksRuns: 'tasks:runs',
  tasksEvents: 'tasks:events',
  terminalEnsure: 'terminal:ensure',
  terminalWrite: 'terminal:write',
  terminalResize: 'terminal:resize',
  terminalKill: 'terminal:kill',
  evTaskChanged: 'ev:taskChanged',
  evTaskRemoved: 'ev:taskRemoved',
  evRunEvent: 'ev:runEvent',
  evRunChanged: 'ev:runChanged',
  evTerminalData: 'ev:terminalData',
  evTerminalExit: 'ev:terminalExit',
  evDeployOutput: 'ev:deployOutput',
  evKeepAwakeChanged: 'ev:keepAwakeChanged'
} as const
