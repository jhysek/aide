/** Desktop-local API. Never included in remote operations or snapshots. */
export interface OpenRouterConnection {
  hasKey: boolean
  secureStorage: boolean
  status: 'missing' | 'untested' | 'ok' | 'invalid' | 'unavailable'
  catalogStatus: 'ready' | 'unavailable'
  message?: string
}

export interface OpenRouterBudget {
  limitUsd: number | null
  spentUsd: number
  reservedUsd: number
  remainingUsd: number | null
  weekStartsAt: number
  resetsAt: number
  pendingRequests: number
  /** Unsettled requests from earlier weeks keep their original attribution. */
  priorReservedUsd: number
}

export interface OpenRouterApi {
  connection(): Promise<OpenRouterConnection>
  /** Omission preserves the key. Clearing requires removeKey(). */
  saveKey(input: { key?: string }): Promise<OpenRouterConnection>
  removeKey(): Promise<OpenRouterConnection>
  /** GET /key only; no paid completion. */
  test(): Promise<OpenRouterConnection>
  budget(): Promise<OpenRouterBudget>
  setBudget(input: { limitUsd: number | null }): Promise<OpenRouterBudget>
  refreshModels(): Promise<import('./types').ModelOption[]>
  /** Full cached catalog plus the IDs the user enabled for pickers. */
  catalog(): Promise<{ models: import('./types').ModelOption[]; enabled: string[]; tiers: Record<string, import('./types').Tier>; fallback: boolean }>
  setEnabledModels(input: { models: string[] }): Promise<{ enabled: string[] }>
  setModelTier(input: { model: string; tier: import('./types').Tier | null }): Promise<{ tiers: Record<string, import('./types').Tier> }>
  setFallbackEnabled(input: { enabled: boolean }): Promise<{ fallback: boolean }>
  onChanged(cb: () => void): () => void
}

export interface OpenRouterModelMetadata {
  contextLength: number
  maxCompletionTokens: number | null
  inputModalities: string[]
  outputModalities: string[]
  supportedParameters: string[]
  endpoints?: string[]
  /** USD per token, request, or image, as returned by the catalog. */
  reasoning?: { supportsMaxTokens: boolean; mandatory: boolean }
  pricing: Record<string, string>
}

/** Role requirements an OpenRouter model must meet on the Codex-backed route. */
export interface OpenRouterRequirements {
  structuredOutput?: boolean
  imageInput?: boolean
  imageGeneration?: boolean
}

/** Human-readable capability problems, shared by the renderer picker and main-process validation. */
export function openRouterIssues(meta: OpenRouterModelMetadata | undefined, req: OpenRouterRequirements = {}): string[] {
  if (!meta) return ['Not in your enabled OpenRouter models or the current catalog (unavailable or not loaded). Runs are refused until pricing is available.']
  const issues: string[] = []
  if (!meta.supportedParameters.includes('tools')) issues.push('No tool calling, which the coding runtime requires.')
  if (meta.outputModalities.some((m) => m !== 'text')) issues.push('Only text-output models are supported on this route.')
  if (req.structuredOutput && !meta.supportedParameters.includes('structured_outputs')) issues.push('No structured output, which this role requires.')
  if (req.imageInput && !meta.inputModalities.includes('image')) issues.push('Cannot read attached images.')
  if (req.imageGeneration) issues.push('Native image generation is unavailable through Codex; requested images will be reported as missing.')
  return issues
}
