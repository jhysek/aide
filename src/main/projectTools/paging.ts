import { createHash } from 'node:crypto'

export const PAGE_CHARS = 40_000

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

interface CursorPayload {
  resource: string
  version: string
  position: number
}

export interface PageMetadata {
  resource: string
  start: number
  end: number
  totalChars: number
  complete: boolean
  omissions: string[]
  next: { position: number; cursor: string; line?: number } | null
  extra?: Record<string, unknown>
}

export interface PageResult {
  content: { type: 'text'; text: string }[]
  structuredContent: PageMetadata & { content: string }
}

/**
 * Validates a continuation cursor against the exact resource identifier and body content hash.
 * Cursors cannot select paths, revisions, or commands; stale or cross-resource cursors fail visibly.
 */
export function cursorPosition(cursor: unknown, resource: string, body: string): number | undefined {
  if (cursor === undefined) return undefined
  if (typeof cursor !== 'string' || !cursor.length || cursor.length > 1000) {
    throw Error('Invalid continuation cursor')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw Error('Invalid continuation cursor')
  }
  const c = parsed as Partial<CursorPayload> | null
  if (
    !c ||
    typeof c !== 'object' ||
    c.resource !== sha256(resource) ||
    c.version !== sha256(body) ||
    typeof c.position !== 'number' ||
    !Number.isSafeInteger(c.position) ||
    c.position < 0 ||
    c.position >= body.length
  ) {
    throw Error('Stale or cross-resource continuation cursor')
  }
  return c.position
}

function encodeCursor(resource: string, body: string, position: number): string {
  return Buffer.from(
    JSON.stringify({ resource: sha256(resource), version: sha256(body), position }),
    'utf8'
  ).toString('base64url')
}

export interface PageOptions {
  start?: number
  end?: number
  omissions?: string[]
  nextLineFor?: (position: number) => number | undefined
  extraFor?: (start: number, end: number, complete: boolean) => Record<string, unknown> | undefined
  /** Static header, or one rendered for the exact emitted range. */
  header?: string | ((start: number, end: number) => string)
  budget?: number
}

/**
 * Emits a bounded page of `body` whose complete rendered text (including header and `<paging>`
 * metadata) fits strictly within `budget` (default `PAGE_CHARS = 40_000`), preserving lossless
 * continuation via a validated, resource-scoped cursor.
 */
export function page(resource: string, body: string, cursor?: unknown, opts: PageOptions = {}): PageResult {
  const budget = opts.budget ?? PAGE_CHARS
  const start = cursorPosition(cursor, resource, body) ?? (opts.start ?? 0)
  const requestedEnd = Math.min(body.length, Math.max(start, opts.end ?? body.length))
  const headerFor = (endPos: number) => typeof opts.header === 'function' ? opts.header(start, endPos) : (opts.header ?? resource)

  const build = (endPos: number) => {
    const complete = endPos >= body.length
    const nextLine = complete ? undefined : opts.nextLineFor?.(endPos)
    const next = complete
      ? null
      : {
          position: endPos,
          cursor: encodeCursor(resource, body, endPos),
          ...(nextLine !== undefined ? { line: nextLine } : {})
        }
    const baseOmissions = [...(opts.omissions ?? [])]
    if (!complete) {
      baseOmissions.push(
        `remaining ${body.length - endPos} characters; continue with cursor${nextLine !== undefined ? ` (or offset=${nextLine})` : ''}`
      )
    }
    const extra = opts.extraFor?.(start, endPos, complete)
    const meta: PageMetadata = {
      resource,
      start,
      end: endPos,
      totalChars: body.length,
      complete,
      omissions: baseOmissions,
      next,
      ...(extra ? { extra } : {})
    }
    const slice = body.slice(start, endPos)
    const text = `${headerFor(endPos)}\n\n${slice}\n\n<paging>${JSON.stringify(meta)}</paging>`
    return { meta, slice, text }
  }

  let candidate = build(requestedEnd)
  if (candidate.text.length > budget) {
    // Shrink slice to fit the exact envelope (header + <paging> metadata) inside `budget`.
    const overhead = candidate.text.length - candidate.slice.length
    let allowedSlice = Math.max(1, budget - overhead)
    let endPos = Math.min(requestedEnd, start + allowedSlice)
    candidate = build(endPos)
    while (candidate.text.length > budget && endPos > start + 1) {
      const over = candidate.text.length - budget
      endPos = Math.max(start + 1, endPos - over)
      candidate = build(endPos)
    }
    if (candidate.text.length > budget) {
      throw Error('Paging metadata exceeds output budget')
    }
  }

  return {
    content: [{ type: 'text', text: candidate.text }],
    structuredContent: { ...candidate.meta, content: candidate.slice }
  }
}
