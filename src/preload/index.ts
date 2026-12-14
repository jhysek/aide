import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type AideApi } from '@shared/api'

const invoke = (channel: string) => (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)

function subscribe<T>(channel: string) {
  return (cb: (payload: T) => void) => {
    const listener = (_e: IpcRendererEvent, payload: T) => cb(payload)
    ipcRenderer.on(channel, listener)
    return () => {
      ipcRenderer.removeListener(channel, listener)
    }
  }
}

const api: AideApi = {
  openrouter: {
    connection: invoke(IPC.openrouterConnection),
    saveKey: invoke(IPC.openrouterSaveKey),
    removeKey: invoke(IPC.openrouterRemoveKey),
    test: invoke(IPC.openrouterTest),
    budget: invoke(IPC.openrouterBudget),
    setBudget: invoke(IPC.openrouterSetBudget),
    refreshModels: invoke(IPC.openrouterRefreshModels),
    catalog: invoke(IPC.openrouterCatalog),
    setEnabledModels: invoke(IPC.openrouterSetEnabledModels),
    setFallbackEnabled: invoke(IPC.openrouterSetFallbackEnabled),
    onChanged: subscribe(IPC.evOpenrouterChanged)
  },
  mcp: {
    list: invoke(IPC.mcpList) as AideApi['mcp']['list'],
    save: invoke(IPC.mcpSave) as AideApi['mcp']['save'],
    delete: invoke(IPC.mcpDelete) as AideApi['mcp']['delete'],
    login: invoke(IPC.mcpLogin) as AideApi['mcp']['login'],
    cancelLogin: invoke(IPC.mcpCancelLogin) as AideApi['mcp']['cancelLogin'],
    logout: invoke(IPC.mcpLogout) as AideApi['mcp']['logout'],
    test: invoke(IPC.mcpTest) as AideApi['mcp']['test']
  },
  subscriptions: {
    list: invoke(IPC.subscriptionsList) as AideApi['subscriptions']['list'],
    add: invoke(IPC.subscriptionsAdd) as AideApi['subscriptions']['add'],
    login: invoke(IPC.subscriptionsLogin) as AideApi['subscriptions']['login'],
    remove: invoke(IPC.subscriptionsRemove) as AideApi['subscriptions']['remove'],
    setActive: invoke(IPC.subscriptionsSetActive) as AideApi['subscriptions']['setActive'],
    rename: invoke(IPC.subscriptionsRename) as AideApi['subscriptions']['rename'],
    onChanged: subscribe(IPC.evSubscriptionsChanged)
  },
  backup: {
    create: invoke(IPC.backupCreate) as AideApi['backup']['create'],
    pickRestore: invoke(IPC.backupPickRestore) as AideApi['backup']['pickRestore'],
    applyRestore: invoke(IPC.backupApplyRestore) as AideApi['backup']['applyRestore'],
    cancelRestore: invoke(IPC.backupCancelRestore) as AideApi['backup']['cancelRestore'],
    dataPath: invoke(IPC.backupDataPath) as AideApi['backup']['dataPath']
  },
  workers: {
    get: invoke(IPC.workersGet) as AideApi['workers']['get'],
    set: invoke(IPC.workersSet) as AideApi['workers']['set'],
    onChanged: subscribe(IPC.evWorkersChanged)
  },
  roleDefaults: {
    get: invoke(IPC.roleDefaultsGet) as AideApi['roleDefaults']['get'],
    set: invoke(IPC.roleDefaultsSet) as AideApi['roleDefaults']['set'],
    onChanged: subscribe(IPC.evRoleDefaultsChanged)
  },
  remoteAccess: {
    getSettings: invoke('remoteAccess.getSettings') as AideApi['remoteAccess']['getSettings'],
    setSettings: invoke('remoteAccess.setSettings') as AideApi['remoteAccess']['setSettings'],
    getStatus: invoke('remoteAccess.getStatus') as AideApi['remoteAccess']['getStatus'],
    retry: invoke('remoteAccess.retry') as AideApi['remoteAccess']['retry'],
    startPairing: invoke('remoteAccess.startPairing') as AideApi['remoteAccess']['startPairing'],
    cancelPairing: invoke('remoteAccess.cancelPairing') as AideApi['remoteAccess']['cancelPairing'],
    listDevices: invoke('remoteAccess.listDevices') as AideApi['remoteAccess']['listDevices'],
    renameDevice: invoke('remoteAccess.renameDevice') as AideApi['remoteAccess']['renameDevice'],
    removeDevice: invoke('remoteAccess.removeDevice') as AideApi['remoteAccess']['removeDevice'],
    resetIdentity: invoke('remoteAccess.resetIdentity') as AideApi['remoteAccess']['resetIdentity'],
    onStatus: subscribe(IPC.evRemoteAccessStatus),
    onPairing: subscribe(IPC.evRemoteAccessPairing),
    onDevices: subscribe(IPC.evRemoteAccessDevices)
  },
  mcpAccess: {
    getSettings: invoke('mcpAccess.getSettings') as AideApi['mcpAccess']['getSettings'],
    setSettings: invoke('mcpAccess.setSettings') as AideApi['mcpAccess']['setSettings'],
    getStatus: invoke('mcpAccess.getStatus') as AideApi['mcpAccess']['getStatus'],
    rotateToken: invoke('mcpAccess.rotateToken') as AideApi['mcpAccess']['rotateToken'],
    getAudit: invoke('mcpAccess.getAudit') as AideApi['mcpAccess']['getAudit'],
    onStatus: subscribe(IPC.evMcpAccessStatus)
  },
  projects: {
    list: invoke(IPC.projectsList) as AideApi['projects']['list'],
    create: invoke(IPC.projectsCreate) as AideApi['projects']['create'],
    update: invoke(IPC.projectsUpdate) as AideApi['projects']['update'],
    remove: invoke(IPC.projectsRemove) as AideApi['projects']['remove'],
    context: invoke(IPC.projectsContext) as AideApi['projects']['context'],
    searchFiles: invoke(IPC.projectsSearchFiles) as AideApi['projects']['searchFiles']
  },
  repos: {
    list: invoke(IPC.reposList) as AideApi['repos']['list'],
    rescan: invoke(IPC.reposRescan) as AideApi['repos']['rescan'],
    setHidden: invoke(IPC.reposSetHidden) as AideApi['repos']['setHidden'],
    setScanDepth: invoke(IPC.reposSetScanDepth) as AideApi['repos']['setScanDepth'],
    status: invoke(IPC.reposStatus) as AideApi['repos']['status'],
    diff: invoke(IPC.reposDiff) as AideApi['repos']['diff'],
    stage: invoke(IPC.reposStage) as AideApi['repos']['stage'],
    unstage: invoke(IPC.reposUnstage) as AideApi['repos']['unstage'],
    commit: invoke(IPC.reposCommit) as AideApi['repos']['commit'],
    push: invoke(IPC.reposPush) as AideApi['repos']['push'],
    deploy: invoke(IPC.reposDeploy) as AideApi['repos']['deploy']
  },
  documents: {
    list: invoke(IPC.documentsList) as AideApi['documents']['list'],
    read: invoke(IPC.documentsRead) as AideApi['documents']['read'],
    remove: invoke(IPC.documentsRemove) as AideApi['documents']['remove'],
    reveal: invoke(IPC.documentsReveal) as AideApi['documents']['reveal']
  },
  models: invoke(IPC.models) as AideApi['models'],
  usage: invoke(IPC.usage) as AideApi['usage'],
  keepAwake: {
    get: invoke(IPC.keepAwakeGet) as AideApi['keepAwake']['get'],
    set: invoke(IPC.keepAwakeSet) as AideApi['keepAwake']['set'],
    setUntilFinished: invoke(IPC.keepAwakeSetUntilFinished) as AideApi['keepAwake']['setUntilFinished']
  },
  grill: {
    eligible: invoke(IPC.grillEligible) as AideApi['grill']['eligible'],
    next: invoke(IPC.grillNext) as AideApi['grill']['next'],
    cancel: invoke(IPC.grillCancel) as AideApi['grill']['cancel'],
    save: invoke(IPC.grillSave) as AideApi['grill']['save']
  },
  chat: {
    conversations: invoke(IPC.chatConversations) as AideApi['chat']['conversations'],
    createConversation: invoke(IPC.chatCreateConversation) as AideApi['chat']['createConversation'],
    deleteConversation: invoke(IPC.chatDeleteConversation) as AideApi['chat']['deleteConversation'],
    history: invoke(IPC.chatHistory) as AideApi['chat']['history'],
    send: invoke(IPC.chatSend) as AideApi['chat']['send'],
    attachmentData: invoke(IPC.chatAttachmentData) as AideApi['chat']['attachmentData'],
    cancel: invoke(IPC.chatCancel) as AideApi['chat']['cancel'],
    clear: invoke(IPC.chatClear) as AideApi['chat']['clear'],
    schedules: invoke(IPC.chatSchedules) as AideApi['chat']['schedules'],
    agentAvailability: invoke(IPC.chatAgentAvailability) as AideApi['chat']['agentAvailability'],
    createSchedule: invoke(IPC.chatScheduleCreate) as AideApi['chat']['createSchedule'],
    updateSchedule: invoke(IPC.chatScheduleUpdate) as AideApi['chat']['updateSchedule'],
    removeSchedule: invoke(IPC.chatScheduleRemove) as AideApi['chat']['removeSchedule'],
    runScheduleNow: invoke(IPC.chatScheduleRun) as AideApi['chat']['runScheduleNow'],
    approvals: invoke(IPC.chatApprovals) as AideApi['chat']['approvals'],
    approve: invoke(IPC.chatApprove) as AideApi['chat']['approve'],
    reject: invoke(IPC.chatReject) as AideApi['chat']['reject'],
    undoTurn: invoke(IPC.chatUndoTurn) as AideApi['chat']['undoTurn'],
    setViewState: invoke(IPC.chatSetViewState) as AideApi['chat']['setViewState']
  },
  tasks: {
    list: invoke(IPC.tasksList) as AideApi['tasks']['list'],
    create: invoke(IPC.tasksCreate) as AideApi['tasks']['create'],
    update: invoke(IPC.tasksUpdate) as AideApi['tasks']['update'],
    remove: invoke(IPC.tasksRemove) as AideApi['tasks']['remove'],
    move: invoke(IPC.tasksMove) as AideApi['tasks']['move'],
    start: invoke(IPC.tasksStart) as AideApi['tasks']['start'],
    cancel: invoke(IPC.tasksCancel) as AideApi['tasks']['cancel'],
    requestChanges: invoke(IPC.tasksRequestChanges) as AideApi['tasks']['requestChanges'],
    steer: invoke(IPC.tasksSteer) as AideApi['tasks']['steer'],
    addAttachments: invoke(IPC.tasksAddAttachments) as AideApi['tasks']['addAttachments'],
    removeAttachment: invoke(IPC.tasksRemoveAttachment) as AideApi['tasks']['removeAttachment'],
    attachmentData: invoke(IPC.tasksAttachmentData) as AideApi['tasks']['attachmentData'],
    diffSummary: invoke(IPC.tasksDiffSummary) as AideApi['tasks']['diffSummary'],
    diff: invoke(IPC.tasksDiff) as AideApi['tasks']['diff'],
    apply: invoke(IPC.tasksApply) as AideApi['tasks']['apply'],
    conflicts: invoke(IPC.tasksConflicts) as AideApi['tasks']['conflicts'],
    copyToMain: invoke(IPC.tasksCopyToMain) as AideApi['tasks']['copyToMain'],
    resolveConflicts: invoke(IPC.tasksResolveConflicts) as AideApi['tasks']['resolveConflicts'],
    discard: invoke(IPC.tasksDiscard) as AideApi['tasks']['discard'],
    runs: invoke(IPC.tasksRuns) as AideApi['tasks']['runs'],
    events: invoke(IPC.tasksEvents) as AideApi['tasks']['events']
  },
  terminal: {
    ensure: invoke(IPC.terminalEnsure) as AideApi['terminal']['ensure'],
    write: (id, data) => ipcRenderer.send(IPC.terminalWrite, id, data),
    resize: (id, cols, rows) => ipcRenderer.send(IPC.terminalResize, id, cols, rows),
    kill: invoke(IPC.terminalKill) as AideApi['terminal']['kill']
  },
  on: {
    chatChanged: subscribe(IPC.evChatChanged),
    chatConversationChanged: subscribe(IPC.evChatConversationChanged),
    chatConversationRemoved: subscribe(IPC.evChatConversationRemoved),
    chatScheduleChanged: subscribe(IPC.evChatScheduleChanged),
    chatScheduleRemoved: subscribe(IPC.evChatScheduleRemoved),
    chatApprovalChanged: subscribe(IPC.evChatApprovalChanged),
    openChat: subscribe(IPC.evOpenChat),
    chatCleared: subscribe(IPC.evChatCleared),
    taskChanged: subscribe(IPC.evTaskChanged),
    taskRemoved: subscribe(IPC.evTaskRemoved),
    runEvent: subscribe(IPC.evRunEvent),
    runChanged: subscribe(IPC.evRunChanged),
    terminalData: subscribe(IPC.evTerminalData),
    terminalExit: subscribe(IPC.evTerminalExit),
    deployOutput: subscribe(IPC.evDeployOutput),
    keepAwakeChanged: subscribe(IPC.evKeepAwakeChanged)
  }
}

contextBridge.exposeInMainWorld('aide', api)
