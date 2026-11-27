import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, CheckCircle2, Clock, LoaderCircle, RefreshCw, ShieldCheck, X, XCircle } from 'lucide-react'
import type { ChatApproval, ChatApprovalAction, ChatApprovalStatus } from '@shared/types'
import { Button, Input } from '@/components/ui'
import { cn } from '@/lib/cn'
import type { ApprovalActionState } from './state'

const ACTION_LABEL: Record<ChatApprovalAction['kind'], string> = {
  command: 'Command',
  repo_commit: 'Git commit',
  repo_push: 'Git push',
  repo_deploy: 'Deploy',
  task_apply: 'Apply task',
  task_copy_to_main: 'Copy to main',
  task_discard: 'Discard task',
  task_remove: 'Remove task',
  schedule_activate: 'Activate schedule',
  mcp_add: 'Add MCP server',
  mcp_enable: 'Enable MCP server',
  mcp_disable: 'Disable MCP server'
}

const STATUS_META: Record<ChatApprovalStatus, { label: string; cls: string }> = {
  pending: { label: 'Pending approval', cls: 'border-waiting/40 bg-waiting/15 text-waiting' },
  approved: { label: 'Approved · Waiting for executor', cls: 'border-accent/40 bg-accent/15 text-accent' },
  running: { label: 'Running', cls: 'border-running/40 bg-running/15 text-running' },
  succeeded: { label: 'Succeeded', cls: 'border-success/40 bg-success/15 text-success' },
  failed: { label: 'Failed', cls: 'border-failed/40 bg-failed/15 text-failed' },
  rejected: { label: 'Rejected', cls: 'border-line bg-white/[0.04] text-muted' },
  stale: { label: 'Stale', cls: 'border-waiting/35 bg-waiting/10 text-waiting' },
  expired: { label: 'Expired', cls: 'border-line bg-white/[0.04] text-muted' }
}

export interface ChatApprovalCardProps {
  approval: ChatApproval
  pendingAction?: ApprovalActionState
  reloading?: boolean
  highlighted?: boolean
  orphaned?: boolean
  onApprove: (id: string, input?: { secret?: string }) => void
  onReject: (id: string, note?: string) => void
  onReload: (id: string) => void
}

export function ChatApprovalCard({
  approval,
  pendingAction,
  reloading = false,
  highlighted = false,
  orphaned = false,
  onApprove,
  onReject,
  onReload
}: ChatApprovalCardProps) {
  const [rejectingNoteOpen, setRejectingNoteOpen] = useState(false)
  const [rejectNote, setRejectNote] = useState('')
  const [secret, setSecret] = useState('')
  // Synchronous click lock prevents double-invocation within the same render frame.
  const lockedRef = useRef(false)
  useEffect(() => {
    if (!pendingAction?.submitting) lockedRef.current = false
  }, [pendingAction?.submitting, approval.status, approval.revision])

  const statusMeta = STATUS_META[approval.status]
  const actionSubmitting = !!pendingAction?.submitting
  const uncertain = !!pendingAction?.uncertain
  const decisionDisabled = approval.status !== 'pending' || actionSubmitting || uncertain || reloading
  const requiresSecret =
    approval.action.kind === 'mcp_add' &&
    (approval.action.auth.kind === 'bearer' || approval.action.auth.kind === 'header')
  const showsAgentWarning =
    (approval.action.kind === 'mcp_add' || approval.action.kind === 'mcp_enable') &&
    approval.action.allowAgent
  const approveDisabled = decisionDisabled || (requiresSecret && !secret.trim())

  function handleApprove() {
    if (approveDisabled || lockedRef.current) return
    lockedRef.current = true
    if (requiresSecret) {
      const value = secret.trim()
      setSecret('')
      onApprove(approval.id, { secret: value })
      return
    }
    onApprove(approval.id)
  }

  function handleReject() {
    if (decisionDisabled || lockedRef.current) return
    lockedRef.current = true
    onReject(approval.id, rejectNote.trim() || undefined)
    setRejectingNoteOpen(false)
    setRejectNote('')
  }

  return (
    <section
      id={`approval-card-${approval.id}`}
      data-approval-id={approval.id}
      data-approval-status={approval.status}
      aria-label={`Approval: ${approval.title}`}
      className={cn(
        'rounded-xl border px-3.5 py-3 text-[12px] transition-shadow',
        approval.status === 'pending'
          ? 'border-waiting/35 bg-waiting/[0.04]'
          : approval.status === 'running' || approval.status === 'approved'
            ? 'border-accent/35 bg-accent/[0.04]'
            : approval.status === 'failed'
              ? 'border-failed/30 bg-failed/[0.04]'
              : 'border-line bg-black/20',
        highlighted && 'ring-2 ring-accent/70'
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-md border border-line bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
          {ACTION_LABEL[approval.action.kind]}
        </span>
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{approval.title}</h3>
        {orphaned && (
          <span className="rounded-md border border-line bg-white/[0.04] px-1.5 py-0.5 text-[10.5px] text-muted">
            From cleared chat
          </span>
        )}
        <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium', statusMeta.cls)}>
          {approval.status === 'running' && <LoaderCircle size={11} className="animate-spin" />}
          {approval.status === 'approved' && <Clock size={11} />}
          {approval.status === 'succeeded' && <CheckCircle2 size={11} />}
          {approval.status === 'failed' && <XCircle size={11} />}
          {approval.status === 'stale' && <AlertTriangle size={11} />}
          {statusMeta.label}
        </span>
      </div>

      {/* Separated aIDE-verified preview vs quoted agent rationale */}
      <div className="mt-2.5 space-y-2">
        <div data-section="aide-preview" className="rounded-lg border border-line bg-black/35 p-2.5">
          <div className="mb-1 flex items-center justify-between gap-2 text-[10.5px] text-muted">
            <span className="inline-flex items-center gap-1 font-medium text-fg">
              <ShieldCheck size={12} className="text-accent" /> aIDE preview
            </span>
            <span className="text-faint">Computed by aIDE</span>
          </div>
          <pre className="selectable max-h-56 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-fg/90">
            {approval.preview}
          </pre>
        </div>

        <div data-section="agent-reason" className="rounded-lg border border-line/70 bg-white/[0.02] px-2.5 py-2">
          <div className="mb-1 flex items-center justify-between gap-2 text-[10.5px] text-faint">
            <span className="font-medium text-muted">Agent&apos;s reason</span>
            <span>Quoted from agent</span>
          </div>
          <blockquote className="selectable m-0 border-l-2 border-line-strong pl-2.5 text-[12px] leading-relaxed whitespace-pre-wrap break-words text-muted">
            {approval.reason}
          </blockquote>
        </div>
      </div>

      {approval.status === 'pending' && (
        <div className="mt-3 space-y-2">
          {pendingAction?.error && (
            <div role="alert" className="rounded-lg border border-failed/35 bg-failed/10 px-2.5 py-2 text-[11.5px] text-failed">
              <p className="font-medium">Could not confirm decision: {pendingAction.error}</p>
              <p className="mt-1 text-failed/90">
                To avoid executing this action twice, Approve and Reject stay disabled until you reload the card&apos;s current status.
              </p>
              <div className="mt-2">
                <Button size="sm" variant="secondary" disabled={reloading} onClick={() => onReload(approval.id)}>
                  <RefreshCw size={12} className={reloading ? 'animate-spin' : undefined} />
                  {reloading ? 'Reloading…' : 'Reload status'}
                </Button>
              </div>
            </div>
          )}

          {showsAgentWarning && (
            <div role="note" className="flex items-start gap-2 rounded-lg border border-waiting/35 bg-waiting/10 px-2.5 py-2 text-[11.5px] text-waiting">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>MCP tools can read and write external services without aIDE approval. Only enable Agent mode access for servers you trust.</span>
            </div>
          )}

          {requiresSecret && approval.action.kind === 'mcp_add' && (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-muted" htmlFor={`approval-secret-${approval.id}`}>
                Token for {approval.action.name}
                {approval.action.auth.kind === 'header' ? ` (${approval.action.auth.headerName})` : ''}
              </label>
              <Input
                id={`approval-secret-${approval.id}`}
                type="password"
                autoComplete="new-password"
                maxLength={8192}
                disabled={decisionDisabled}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder="Paste token (stored encrypted; never shown to the agent)"
                aria-label={`Token for ${approval.action.name}`}
                className="h-8 text-[12px]"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !approveDisabled) {
                    e.preventDefault()
                    handleApprove()
                  }
                }}
              />
            </div>
          )}

          {rejectingNoteOpen && !decisionDisabled && (
            <div className="flex items-center gap-2">
              <Input
                value={rejectNote}
                maxLength={4000}
                onChange={(e) => setRejectNote(e.target.value)}
                placeholder="Optional note for rejecting…"
                aria-label="Rejection note"
                className="h-8 text-[12px]"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleReject()
                  }
                }}
              />
              <Button size="sm" variant="danger" disabled={decisionDisabled} onClick={handleReject}>
                Confirm reject
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setRejectingNoteOpen(false); setRejectNote('') }}>
                Cancel
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-faint">
              Expires {new Date(approval.expiresAt).toLocaleString()}
              {approval.continueAfter ? ' · Agent continues after execution' : ''}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={decisionDisabled}
                onClick={() => (rejectingNoteOpen ? handleReject() : setRejectingNoteOpen(true))}
              >
                <X size={12} />
                {actionSubmitting && pendingAction?.kind === 'reject' ? 'Rejecting…' : 'Reject'}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={approveDisabled}
                onClick={handleApprove}
              >
                <Check size={12} />
                {actionSubmitting && pendingAction?.kind === 'approve' ? 'Approving…' : 'Approve'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {approval.status === 'approved' && (
        <div role="status" className="mt-2.5 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/10 px-2.5 py-2 text-[11.5px] text-fg">
          <Clock size={13} className="shrink-0 text-accent" />
          <span>Decision accepted. Waiting for the aIDE executor to re-verify state and run this action.</span>
        </div>
      )}

      {approval.status === 'running' && (
        <div role="status" className="mt-2.5 space-y-1.5 rounded-lg border border-running/25 bg-running/10 px-2.5 py-2">
          <div className="flex items-center gap-2 text-[11.5px] text-fg">
            <LoaderCircle size={13} className="shrink-0 animate-spin text-running" />
            <span>aIDE is executing this approved action…</span>
          </div>
          <pre className="selectable max-h-48 overflow-auto rounded border border-line bg-black/40 p-2 font-mono text-[11px] whitespace-pre-wrap break-words text-muted">
            {approval.result || 'Waiting for command output…'}
          </pre>
        </div>
      )}

      {approval.status === 'succeeded' && (
        <div className="mt-2.5 space-y-1.5">
          <p className="text-[11.5px] text-success">
            Executed by aIDE.{approval.continueAfter ? ' Follow-up continuation queued.' : ''}
          </p>
          {approval.result && (
            <pre className="selectable max-h-48 overflow-auto rounded-lg border border-line bg-black/35 p-2 font-mono text-[11px] whitespace-pre-wrap break-words text-muted">
              {approval.result}
            </pre>
          )}
        </div>
      )}

      {approval.status === 'failed' && (
        <div className="mt-2.5 space-y-1.5">
          <p role="status" className="text-[11.5px] text-failed">
            Execution failed.
            {approval.result?.includes('Interrupted') ? ' Interrupted actions are never retried automatically.' : ''}
          </p>
          {approval.result && (
            <pre className="selectable max-h-48 overflow-auto rounded-lg border border-failed/25 bg-black/35 p-2 font-mono text-[11px] whitespace-pre-wrap break-words text-failed/90">
              {approval.result}
            </pre>
          )}
        </div>
      )}

      {approval.status === 'rejected' && (
        <div className="mt-2.5 text-[11.5px] text-muted">
          <p>Rejected by you. Action was not executed.</p>
          {approval.result && <p className="mt-1 text-faint">Note: {approval.result}</p>}
        </div>
      )}

      {approval.status === 'stale' && (
        <div role="status" className="mt-2.5 rounded-lg border border-waiting/25 bg-waiting/10 px-2.5 py-2 text-[11.5px] text-waiting">
          <p>
            Stale — the repository, task, or schedule changed before execution, so aIDE did not run this action. Ask the agent to request a fresh approval if still needed.
          </p>
          {approval.result && <p className="mt-1 font-mono text-[11px] text-waiting/90">{approval.result}</p>}
        </div>
      )}

      {approval.status === 'expired' && (
        <div role="status" className="mt-2.5 rounded-lg border border-line bg-white/[0.03] px-2.5 py-2 text-[11.5px] text-muted">
          Expired — this approval request timed out after 72 hours without a decision and was not executed.
        </div>
      )}
    </section>
  )
}
