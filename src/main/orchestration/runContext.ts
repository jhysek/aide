import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { AgentConfig, AttemptMetrics, ProjectSettings, Provider, TaskAttachment, Tier } from '@shared/types'
import { PROJECT_TOOLS_SERVER, type ProjectToolsContext } from '@shared/projectTools'
import type { AdapterCapabilities, AgentRunOptions, LaunchProfile } from '../agents/types'
import { canonicalPath } from '../git/paths'

export const PROMPT_VERSION = 'context-2'

export const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Explicit verified capabilities and limitations per adapter provider. */
export function adapterCapabilities(provider: Provider): AdapterCapabilities {
  switch (provider) {
    case 'claude':
      return {
        provider,
        perRunMcp: true,
        projectTools: true,
        readOnlyEnforcement: 'tools-dontAsk',
        webSearchControl: 'explicit',
        skipProjectDocs: false,
        codexAppsControl: 'unsupported',
        referenceAccess: 'add-dir',
        noToolsMode: true,
        ephemeralSession: true
      }
    case 'codex':
      return {
        provider,
        perRunMcp: true,
        projectTools: true,
        readOnlyEnforcement: 'sandbox-read-only',
        webSearchControl: 'explicit',
        skipProjectDocs: true,
        codexAppsControl: 'optional',
        referenceAccess: 'read-only-fs',
        noToolsMode: false,
        ephemeralSession: true
      }
    case 'openrouter':
      return {
        provider,
        perRunMcp: true,
        projectTools: true,
        readOnlyEnforcement: 'api-tools-only',
        webSearchControl: 'forced-off',
        skipProjectDocs: true,
        codexAppsControl: 'forced-off',
        referenceAccess: 'read-only-fs',
        noToolsMode: true,
        ephemeralSession: true
      }
    case 'gemini':
      return {
        provider,
        perRunMcp: false,
        projectTools: false,
        readOnlyEnforcement: 'settings-and-seatbelt',
        webSearchControl: 'unsupported',
        skipProjectDocs: false,
        codexAppsControl: 'unsupported',
        referenceAccess: 'add-dir',
        noToolsMode: false,
        ephemeralSession: false
      }
    case 'cursor':
      return {
        provider,
        perRunMcp: false,
        projectTools: false,
        readOnlyEnforcement: 'mode-ask-and-seatbelt',
        webSearchControl: 'unsupported',
        skipProjectDocs: false,
        codexAppsControl: 'unsupported',
        referenceAccess: 'add-dir',
        noToolsMode: false,
        ephemeralSession: false
      }
  }
}

export const supportsProjectTools = (provider: Provider): boolean =>
  adapterCapabilities(provider).projectTools

export const effectiveTools = (
  provider: Provider,
  snapshotReady: boolean,
  servers: { name: string }[]
): boolean =>
  supportsProjectTools(provider) &&
  snapshotReady &&
  servers.some((s) => s.name === PROJECT_TOOLS_SERVER)

export interface ResolvedLaunchPolicy {
  profile: LaunchProfile
  capabilities: AdapterCapabilities
  readOnly: boolean
  webSearch?: boolean
  skipProjectDocs?: boolean
  codexApps?: boolean
  imageGeneration?: boolean
  effort?: AgentRunOptions['effort']
}

function workerEffort(tier?: Tier): NonNullable<AgentRunOptions['effort']> {
  switch (tier) {
    case 'trivial':
      return 'low'
    case 'hard':
      return 'high'
    case 'light':
    case 'standard':
    default:
      return 'medium'
  }
}

/** Resolves explicit adapter launch options for a profile while honoring provider capability limits. */
export function resolveLaunchPolicy(
  provider: Provider,
  profile: LaunchProfile,
  opts: {
    useTools?: boolean
    codexApps?: ProjectSettings['codexApps']
    webSearch?: boolean
    tier?: Tier
    effort?: AgentRunOptions['effort']
  } = {}
): ResolvedLaunchPolicy {
  const capabilities = adapterCapabilities(provider)
  const codexApps = provider === 'openrouter'
    ? false
    : profile === 'title' || profile === 'agent'
      ? false
      : opts.codexApps

  switch (profile) {
    case 'title':
      return {
        profile,
        capabilities,
        readOnly: true,
        webSearch: false,
        skipProjectDocs: true,
        codexApps: false,
        effort: opts.effort ?? 'low'
      }
    case 'chat':
      return {
        profile,
        capabilities,
        readOnly: true,
        webSearch: opts.webSearch ?? true,
        ...(opts.useTools ? { skipProjectDocs: true } : {}),
        codexApps,
        effort: opts.effort ?? 'medium'
      }
    case 'agent':
      return {
        profile,
        capabilities,
        readOnly: false,
        webSearch: capabilities.webSearchControl === 'explicit' ? (opts.webSearch ?? true) : false,
        ...(opts.useTools && capabilities.projectTools ? { skipProjectDocs: true } : {}),
        codexApps: false,
        effort: opts.effort ?? 'high'
      }
    case 'read-only':
      return {
        profile,
        capabilities,
        readOnly: true,
        webSearch: opts.webSearch ?? true,
        ...(opts.useTools ? { skipProjectDocs: true } : {}),
        codexApps,
        effort: opts.effort ?? 'high'
      }
    case 'image':
      return {
        profile,
        capabilities,
        readOnly: false,
        imageGeneration: true,
        ...(opts.useTools ? { skipProjectDocs: true } : {}),
        codexApps,
        ...(opts.effort ? { effort: opts.effort } : {})
      }
    case 'worker':
      return {
        profile,
        capabilities,
        readOnly: false,
        webSearch: opts.webSearch ?? true,
        ...(opts.useTools ? { skipProjectDocs: true } : {}),
        codexApps,
        effort: opts.effort ?? workerEffort(opts.tier)
      }
  }
}

export interface PreparedContext<TMcp extends { name: string }> {
  capabilities: AdapterCapabilities
  useTools: boolean
  contextMode: 'project-tools' | 'inline'
  snapshotFailed: boolean
  snapshotError?: string
  snapshot: ProjectToolsContext | null
  mcpServers: TMcp[]
  mcpSkipped: string[]
  mcpAgentAllowed: string[]
  cleanup: () => void
}

/**
 * Testable capability + snapshot + MCP preparation helper (no CLI spawning required).
 * Order: capabilities -> optional project-tools snapshot -> MCP resolution -> effective strategy.
 */
export async function prepareEffectiveContext<TMcp extends { name: string }>(opts: {
  provider: Provider
  wantProjectTools: boolean
  getScript: () => string | null
  createSnapshot: () => Promise<{ snapshot: ProjectToolsContext; file: string; cleanup: () => void }>
  resolveMcp: (projectTools?: { file: string; script: string }) => Promise<{ servers: TMcp[]; skipped: string[]; agentAllowed?: string[] }>
}): Promise<PreparedContext<TMcp>> {
  const capabilities = adapterCapabilities(opts.provider)
  let snapshot: ProjectToolsContext | null = null
  let toolsHandle: { file: string; cleanup: () => void } | null = null
  let snapshotFailed = false
  let snapshotError: string | undefined

  const script = opts.wantProjectTools && capabilities.projectTools ? opts.getScript() : null
  if (script) {
    try {
      const prepared = await opts.createSnapshot()
      snapshot = prepared.snapshot
      toolsHandle = { file: prepared.file, cleanup: prepared.cleanup }
    } catch (error) {
      snapshotFailed = true
      snapshotError = error instanceof Error ? error.message : String(error)
    }
  }

  let mcp: { servers: TMcp[]; skipped: string[]; agentAllowed?: string[] }
  try {
    mcp = await opts.resolveMcp(toolsHandle && script ? { file: toolsHandle.file, script } : undefined)
  } catch (error) {
    toolsHandle?.cleanup()
    throw error
  }

  const useTools = effectiveTools(opts.provider, !!toolsHandle, mcp.servers)
  if (!useTools && toolsHandle) {
    toolsHandle.cleanup()
    toolsHandle = null
    snapshot = null
  }
  return {
    capabilities,
    useTools,
    contextMode: useTools ? 'project-tools' : 'inline',
    snapshotFailed,
    snapshotError,
    snapshot,
    mcpServers: mcp.servers,
    mcpSkipped: mcp.skipped,
    mcpAgentAllowed: mcp.agentAllowed ?? [],
    cleanup: () => toolsHandle?.cleanup()
  }
}

export function compatibleDelivery(previous: AttemptMetrics | undefined, contextDigest: string): boolean {
  return (
    previous?.deliveryConfirmed === true &&
    previous.promptVersion === PROMPT_VERSION &&
    previous.contextDigest === contextDigest
  )
}

export interface ImageFingerprint {
  id: string
  fingerprint: string
}

/**
 * Computes compact identity + content fingerprints for existing image files without storing
 * file paths or image bytes in metrics.
 */
export function imageFingerprints(paths: string[], attachments: TaskAttachment[] = []): ImageFingerprint[] {
  const idByPath = new Map<string, string>()
  for (const att of attachments) {
    try { idByPath.set(canonicalPath(att.path), att.id) } catch { idByPath.set(att.path, att.id) }
  }
  const seen = new Set<string>()
  const out: ImageFingerprint[] = []
  for (const path of paths) {
    if (!existsSync(path)) continue
    let canon = path
    try { canon = canonicalPath(path) } catch { /* keep raw */ }
    const id = idByPath.get(canon) ?? idByPath.get(path) ?? digest(canon)
    if (seen.has(id)) continue
    seen.add(id)
    const fingerprint = createHash('sha256').update(readFileSync(path)).digest('hex')
    out.push({ id, fingerprint })
  }
  return out
}

export function newImages(
  paths: string[],
  all: ImageFingerprint[],
  confirmed: AttemptMetrics['confirmedImages'],
  attachments: TaskAttachment[] = []
): string[] {
  const idByPath = new Map<string, string>()
  for (const att of attachments) {
    try { idByPath.set(canonicalPath(att.path), att.id) } catch { idByPath.set(att.path, att.id) }
  }
  const byId = new Map(all.map((i) => [i.id, i.fingerprint]))
  const seen = new Set<string>()
  const result: string[] = []
  for (const path of paths) {
    if (!existsSync(path)) continue
    let canon = path
    try { canon = canonicalPath(path) } catch { /* keep raw */ }
    const id = idByPath.get(canon) ?? idByPath.get(path) ?? digest(canon)
    if (seen.has(id)) continue
    seen.add(id)
    const fp = byId.get(id)
    if (!fp) continue
    if (!confirmed?.some((c) => c.id === id && c.fingerprint === fp)) {
      result.push(path)
    }
  }
  return result
}

/**
 * Reviewer reuse stays disabled by default until repeated actual usage and defect-detection
 * evaluations qualify a specific runtime.
 */
export const REVIEWER_REUSE_ENABLED = false
export const REVIEWER_REUSE_BY_PROVIDER: Readonly<Record<Provider, boolean>> = {
  claude: false,
  codex: false,
  gemini: false,
  cursor: false,
  openrouter: false
}

export function canReuseReviewer(opts: {
  enabled: boolean
  reused: number
  previous?: AgentConfig
  current: AgentConfig
  sessionId?: string | null
  workerSessionId?: string | null
  compatible: boolean
  validFixRange: boolean
}): boolean {
  return (
    opts.enabled &&
    opts.reused < 1 &&
    !!opts.sessionId &&
    opts.sessionId !== opts.workerSessionId &&
    opts.compatible &&
    opts.validFixRange &&
    opts.previous?.provider === opts.current.provider &&
    opts.previous.model === opts.current.model
  )
}
