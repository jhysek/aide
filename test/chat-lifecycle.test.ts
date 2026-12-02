import { afterEach, expect, it, vi } from 'vitest'

const lifecycle = vi.hoisted(() => {
  let shellsDone!: () => void
  let gatewayDone!: () => void
  return {
    shells: new Promise<void>((resolve) => { shellsDone = resolve }), finishShells: () => shellsDone(),
    gateway: new Promise<void>((resolve) => { gatewayDone = resolve }), finishGateway: () => gatewayDone(),
    on: vi.fn(), quit: vi.fn(), stopOperations: vi.fn(), stopScheduler: vi.fn(), startScheduler: vi.fn(),
    recoverMessages: vi.fn(), recoverPlans: vi.fn(), cancelShells: vi.fn(), cancelChats: vi.fn(), cancelTasks: vi.fn(),
    applyRestore: vi.fn(), initDb: vi.fn()
  }
})

vi.mock('electron', () => ({
  app: { setName: vi.fn(), setPath: vi.fn(), getPath: () => '/tmp/aide-lifecycle-test', commandLine: { appendSwitch: vi.fn() },
    getVersion: () => '0.0.0', whenReady: () => Promise.resolve(), on: lifecycle.on, quit: lifecycle.quit },
  BrowserWindow: class {
    static getAllWindows() { return [] }
    webContents = { setWindowOpenHandler: vi.fn() }
    on = vi.fn()
    once = vi.fn()
    loadURL = vi.fn()
    loadFile = vi.fn()
  },
  safeStorage: {}, shell: {}
}))
vi.mock('../src/main/openrouter/catalog', () => ({ refreshCatalog: vi.fn() }))
vi.mock('../src/main/openrouter/ledger', () => ({ reconcile: vi.fn() }))
vi.mock('../src/main/openrouter/client', () => ({ openRouterClient: { close: () => lifecycle.gateway } }))
vi.mock('../src/main/remote/relay', () => ({ startRemoteAccess: vi.fn(), stopRemoteAccess: vi.fn() }))
vi.mock('../src/main/mcpServer', () => ({ startMcpAccess: vi.fn(), stopMcpAccess: vi.fn() }))
vi.mock('../src/main/mcp/registry', () => ({ configureMcpStorage: vi.fn() }))
vi.mock('../src/main/mcp/oauth', () => ({ configureMcpOAuth: vi.fn(), getMcpOAuth: () => ({ cancelAll: vi.fn() }) }))
vi.mock('../src/main/attachments', () => ({ initAttachments: vi.fn() }))
vi.mock('../src/main/subscriptions/store', () => ({ configureSubscriptions: vi.fn() }))
vi.mock('../src/main/db', () => ({ initDb: lifecycle.initDb, getDb: vi.fn() }))
vi.mock('../src/main/backup', () => ({ applyPendingRestore: lifecycle.applyRestore, sweepBackupLeftovers: vi.fn(), configureBackup: vi.fn() }))
vi.mock('../src/main/env', () => ({ loadShellPath: vi.fn() }))
vi.mock('../src/main/ipc', () => ({ registerIpc: vi.fn() }))
vi.mock('../src/main/repo', () => ({ recoverStaleChatTurns: lifecycle.recoverMessages, recoverStaleRuns: vi.fn() }))
vi.mock('../src/main/chat/service', () => ({ cancelAllChats: lifecycle.cancelChats, configureChatRuntime: vi.fn() }))
vi.mock('../src/main/chat/approvals', () => ({ recoverApprovals: vi.fn() }))
vi.mock('../src/main/chat/checkpoint', () => ({ pruneCheckpoints: vi.fn(async () => ({ errors: [] })) }))
vi.mock('../src/main/chat/scheduler', () => ({
  ChatScheduler: class { start = lifecycle.startScheduler; stop = lifecycle.stopScheduler },
  recoverScheduledTurns: lifecycle.recoverPlans, settleScheduledTurn: vi.fn()
}))
vi.mock('../src/main/chat/notifications', () => ({
  notifyChatBudget: vi.fn(), notifyChatAgentUnavailable: vi.fn(), notifyChatResult: vi.fn(), notifyChatUser: vi.fn(), startChatNotifications: vi.fn(), stopChatNotifications: vi.fn()
}))
vi.mock('../src/main/chat/shell', () => ({ cancelAllShells: lifecycle.cancelShells.mockImplementation(() => lifecycle.shells) }))
vi.mock('../src/main/services/operationContext', () => ({ stopNewOperations: lifecycle.stopOperations, operationsStopping: () => false }))
vi.mock('../src/main/orchestration/pipeline', () => ({ cancelAll: lifecycle.cancelTasks }))
vi.mock('../src/main/sleepGuard', () => ({ stopKeepAwake: vi.fn() }))
vi.mock('../src/main/power/keepAwake', () => ({ stopKeepAwake: vi.fn() }))
vi.mock('../src/main/terminal/ptyManager', () => ({ killAllTerminals: vi.fn() }))

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('recovers plan statuses before scheduling and defers quit until shell cleanup completes', async () => {
  vi.useFakeTimers()
  await import('../src/main/index')
  await vi.waitFor(() => expect(lifecycle.startScheduler).toHaveBeenCalledOnce())
  // A pending backup restore is swapped in before the database is opened.
  expect(lifecycle.applyRestore.mock.invocationCallOrder[0]).toBeLessThan(lifecycle.initDb.mock.invocationCallOrder[0])
  expect(lifecycle.recoverMessages.mock.invocationCallOrder[0]).toBeLessThan(lifecycle.recoverPlans.mock.invocationCallOrder[0])
  expect(lifecycle.recoverPlans.mock.invocationCallOrder[0]).toBeLessThan(lifecycle.startScheduler.mock.invocationCallOrder[0])
  const quit = lifecycle.on.mock.calls.find(([name]) => name === 'before-quit')![1]
  const event = { preventDefault: vi.fn() }
  quit(event)
  quit(event)
  expect(event.preventDefault).toHaveBeenCalledTimes(2)
  expect(lifecycle.cancelShells).toHaveBeenCalledOnce()
  expect(lifecycle.stopOperations.mock.invocationCallOrder[0]).toBeLessThan(lifecycle.cancelChats.mock.invocationCallOrder[0])
  expect(lifecycle.stopScheduler.mock.invocationCallOrder[0]).toBeLessThan(lifecycle.cancelTasks.mock.invocationCallOrder[0])
  lifecycle.finishGateway()
  await Promise.resolve()
  expect(lifecycle.quit).not.toHaveBeenCalled()
  lifecycle.finishShells()
  await vi.waitFor(() => expect(lifecycle.quit).toHaveBeenCalledOnce())
  const finalEvent = { preventDefault: vi.fn() }
  quit(finalEvent)
  expect(finalEvent.preventDefault).not.toHaveBeenCalled()
  expect(lifecycle.cancelShells).toHaveBeenCalledOnce()
})
