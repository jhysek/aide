import type { AgentBridgeResponse, AgentToolName } from '@shared/agentTools'

export interface BridgeSession {
  projectId: string
  messageId: string
  mode: 'agent'
  depth: number
  counters: Partial<Record<AgentToolName, number>>
  authorize(): void
}

export interface AgentBridgeLease {
  url: string
  token: string
  revoke(): void
}

export type AgentToolHandler = (session: BridgeSession, name: AgentToolName, args: unknown) => Promise<unknown>
export type AgentBridgeErrorCode = Extract<AgentBridgeResponse, { ok: false }>['error']['code']

export class AgentToolError extends Error {
  constructor(readonly code: AgentBridgeErrorCode, message: string) { super(message) }
}
