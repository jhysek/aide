import { getDeployCommand } from './deployCommands'
import { WORKSPACE_TARGET } from './types'

export interface ApplyFollowUp {
  /** Repository path accepted by the repos service, or null when push/deploy are not offered. */
  repoPath: string | null
  canPush: boolean
  canDeploy: boolean
}

/** Which follow-up actions (push / deploy) to offer after a task was applied to main. */
export function applyFollowUp(
  taskRepo: string | null | undefined,
  settings: { repos?: string[]; deployCommands?: Record<string, string> } | undefined
): ApplyFollowUp {
  const none = { repoPath: null, canPush: false, canDeploy: false }
  if (taskRepo === WORKSPACE_TARGET) return none
  const repoPath = taskRepo || '.'
  if (!settings?.repos?.includes(repoPath)) return none
  return { repoPath, canPush: true, canDeploy: !!getDeployCommand(settings.deployCommands, repoPath).trim() }
}
