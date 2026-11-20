/** Name of the built-in MCP server that serves project information to agents on demand. */
export const PROJECT_TOOLS_SERVER = 'aide_project'

/** Environment variable with the path of the run's JSON snapshot (see ProjectToolsContext). */
export const PROJECT_TOOLS_CONTEXT_ENV = 'AIDE_PROJECT_TOOLS_CONTEXT'

export const PROJECT_TOOL_NAMES = ['project_overview', 'project_instructions', 'repository_info', 'list_docs', 'read_file', 'task_details'] as const

export interface ProjectToolsRepo {
  /** Relative to the project folder ('.' = the project folder itself). */
  path: string
  branch: string | null
  origin: string | null
  manifests: string[]
  /** User-written description from the project settings. */
  description: string
  /** The repository has no commits yet. */
  isNew?: boolean
  hidden: false
}

export interface ProjectToolsHistoryEntry {
  role: string
  summary: string
  verdict?: string
  comments?: string[]
}

export interface ProjectToolsTask {
  id: string
  title: string
  description: string
  attachments: string[]
  parentTitle?: string
  parentDescription?: string
  planInstructions?: string
  history: ProjectToolsHistoryEntry[]
}

/**
 * The snapshot one agent run can read through the built-in project tools. It never contains
 * secrets: no MCP headers, OAuth tokens, subscription data or environment.
 */
export interface ProjectToolsContext {
  projectName: string
  /** Absolute path of the project folder. */
  projectPath: string
  isGitRepo: boolean
  kind: 'single' | 'multi'
  repos: ProjectToolsRepo[]
  /** Names only; hidden repositories are never readable through the tools. */
  hiddenRepos: string[]
  /** task.repo, '@workspace', or null (project folder / not yet chosen). */
  currentRepo: string | null
  /** Absolute worktree or project path of this run. */
  cwd: string
  task?: ProjectToolsTask
}
