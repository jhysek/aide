import type { ProjectToolsContext, ReviewFile } from '@shared/projectTools'
import { reviewPatch } from '../orchestration/reviewContext'
import { page, type PageResult } from './paging'

const UUID_RE = /^[a-f0-9-]{36}$/i
const COMMIT_RE = /^[a-f0-9]{40,64}$/
const ALLOWED_ARGS = new Set(['kind', 'range', 'fileId', 'cursor'])

export function authorizedReview(ctx: ProjectToolsContext | null): boolean {
  if (!ctx || ctx.role !== 'reviewer' || !ctx.review) return false
  const r = ctx.review
  if (!UUID_RE.test(r.id) || r.cwd !== ctx.cwd) return false
  if (!COMMIT_RE.test(r.cumulative?.baseCommit ?? '') || !COMMIT_RE.test(r.cumulative?.headCommit ?? '')) return false
  if (!Array.isArray(r.files)) return false
  if (r.fix) {
    if (!COMMIT_RE.test(r.fix.baseCommit) || !COMMIT_RE.test(r.fix.headCommit) || !Array.isArray(r.fixFiles)) {
      return false
    }
  }
  return true
}

export const REVIEW_TOOL = {
  name: 'review_changes',
  title: 'Review changes',
  description: 'Retrieve captured review manifest or per-file patch pages by captured fileId (cumulative or fix range). Continue with cursor until complete.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['manifest', 'patch'] },
      range: { type: 'string', enum: ['cumulative', 'fix'] },
      fileId: { type: 'string' },
      cursor: { type: 'string' }
    },
    required: ['kind'],
    additionalProperties: false
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}

function formatFileHeader(
  reviewId: string,
  rangeName: 'cumulative' | 'fix',
  commits: { baseCommit: string; headCommit: string },
  file: ReviewFile
): string {
  const meta = {
    contextId: reviewId,
    range: rangeName,
    commits,
    file: {
      id: file.id,
      status: file.status,
      changeKind: file.changeKind,
      oldPath: file.oldPath,
      path: file.path,
      oldMode: file.oldMode,
      mode: file.mode,
      binary: file.binary,
      ...(file.insertions !== undefined ? { insertions: file.insertions } : {}),
      ...(file.deletions !== undefined ? { deletions: file.deletions } : {})
    }
  }
  return `File metadata:\n${JSON.stringify(meta, null, 2)}`
}

export async function reviewChanges(ctx: ProjectToolsContext | null, args: Record<string, unknown>): Promise<PageResult> {
  if (!authorizedReview(ctx)) {
    throw Error('review_changes requires an authorized reviewer context')
  }
  const review = ctx!.review!
  for (const key of Object.keys(args)) {
    if (!ALLOWED_ARGS.has(key)) throw Error(`Unsupported review_changes argument: ${key}`)
  }
  if (args.kind !== 'manifest' && args.kind !== 'patch') {
    throw Error('Pass kind="manifest" or kind="patch"')
  }
  const range = args.range ?? 'cumulative'
  if (range !== 'cumulative' && range !== 'fix') {
    throw Error('Invalid range: select "cumulative" or "fix"')
  }
  const selected = range === 'fix' ? review.fix : review.cumulative
  const files = range === 'fix' ? review.fixFiles : review.files
  if (!selected || !files) {
    throw Error('No compatible captured fix range is available; use range="cumulative"')
  }

  if (args.kind === 'manifest') {
    if (args.fileId !== undefined) throw Error('fileId is only valid for kind="patch"')
    const resource = `review_changes:${review.id}:${range}:${selected.baseCommit}:${selected.headCommit}:manifest`
    const manifest = {
      contextId: review.id,
      range,
      commits: selected,
      totalFiles: files.length,
      hasFixRange: !!review.fix,
      outstandingFindings: review.outstandingFindings,
      files
    }
    return page(resource, JSON.stringify(manifest, null, 2), args.cursor)
  }

  if (typeof args.fileId !== 'string' || !args.fileId) {
    throw Error('Select a captured fileId from the manifest')
  }
  const file = files.find((f) => f.id === args.fileId)
  if (!file) {
    throw Error(`Unknown captured fileId "${args.fileId}" for range "${range}"`)
  }
  const resource = `review_changes:${review.id}:${range}:${selected.baseCommit}:${selected.headCommit}:patch:${file.id}`
  const patch = await reviewPatch(review, range, file.id)
  const header = formatFileHeader(review.id, range, selected, file)
  const body = patch.trim().length
    ? `${header}\n\n${patch}`
    : `${header}\n\n(No textual patch; inspect captured status/mode/rename/binary metadata above.)`
  return page(resource, body, args.cursor)
}
