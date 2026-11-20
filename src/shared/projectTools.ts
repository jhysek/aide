/** Name of the built-in MCP server that serves project information to agents on demand. */
export const PROJECT_TOOLS_SERVER = 'aide_project'

/** Environment variable with the path of the run's JSON snapshot (see ProjectToolsContext). */
export const PROJECT_TOOLS_CONTEXT_ENV = 'AIDE_PROJECT_TOOLS_CONTEXT'

export const PROJECT_TOOL_NAMES = [
  'project_overview',
  'project_instructions',
  'repository_info',
  'list_docs',
  'read_file',
  'task_details'
] as const

/** Conditional reviewer-only tools advertised only when trusted review metadata is present. */
export const REVIEW_TOOL_NAMES = ['review_changes'] as const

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
  acceptanceCriteria?: string[]
  history: ProjectToolsHistoryEntry[]
  /** Total completed runs before applying the 10-entry snapshot retention cap, when known. */
  totalHistoryCount?: number
}

export interface ReviewRange {
  baseCommit: string
  headCommit: string
}

export type ReviewChangeKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechanged'
  | 'submodule'
  | 'other'

export interface ReviewFile {
  id: string
  status: string
  changeKind?: ReviewChangeKind
  oldPath: string
  path: string
  oldMode: string
  mode: string
  oldObject: string
  object: string
  binary: boolean
  insertions?: number
  deletions?: number
}

export interface ReviewContext {
  id: string
  cwd: string
  repo: string
  cumulative: ReviewRange
  files: ReviewFile[]
  previousReviewedHead?: string
  previousReviewedBase?: string
  fix?: ReviewRange
  fixFiles?: ReviewFile[]
  outstandingFindings: string[]
}

/**
 * The snapshot one agent run can read through the built-in project tools. It never contains
 * secrets: no MCP headers, OAuth tokens, subscription data or environment.
 */
export interface ProjectToolsContext {
  role?: string
  review?: ReviewContext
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
