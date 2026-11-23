import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { OpenRouterBudget } from '@shared/openrouter'
import { getDb } from '../db'
import { changed, credential, pruneCredentials, OPENROUTER_API, setting, writeSetting } from './settings'
import { UNITS_PER_USD, usdUnits, validateLimit } from './money'

const WEEK = 7 * 86400_000
export function weekStart(now = Date.now()): number {
  const date = new Date(now)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
  return date.getTime()
}
export const limitUnits = (): number | null => setting('openrouter.limitUnits', null)
function totals(week: number): { spent: number; reserved: number; pending: number; prior: number } {
  const row = getDb().$client.prepare(`SELECT
    COALESCE(SUM(CASE WHEN week_start = ? THEN actual_units ELSE 0 END), 0) spent,
    COALESCE(SUM(CASE WHEN week_start = ? AND actual_units IS NULL THEN reserved_units ELSE 0 END), 0) reserved,
    COUNT(CASE WHEN week_start = ? AND actual_units IS NULL THEN 1 END) pending,
    COALESCE(SUM(CASE WHEN week_start < ? AND actual_units IS NULL THEN reserved_units ELSE 0 END), 0) prior
    FROM openrouter_requests`).get(week, week, week, week) as { spent: number; reserved: number; pending: number; prior: number }
  if (Object.values(row).some((v) => !Number.isSafeInteger(v))) throw Error('OpenRouter ledger exceeds the supported monetary range.')
  return row
}
export function budget(now = Date.now()): OpenRouterBudget {
  const week = weekStart(now), limit = limitUnits(), t = totals(week)
  return { limitUsd: limit === null ? null : limit / UNITS_PER_USD, spentUsd: t.spent / UNITS_PER_USD,
    reservedUsd: t.reserved / UNITS_PER_USD, remainingUsd: limit === null ? null : Math.max(0, limit - t.spent - t.reserved) / UNITS_PER_USD,
    weekStartsAt: week, resetsAt: week + WEEK, pendingRequests: t.pending, priorReservedUsd: t.prior / UNITS_PER_USD }
}
export function setBudget(input: unknown): OpenRouterBudget {
  const parsed = z.object({ limitUsd: z.unknown() }).strict().safeParse(input)
  if (!parsed.success) throw Error('Invalid weekly budget request.')
  const limit = validateLimit(parsed.data.limitUsd)
  writeSetting('openrouter.limitUnits', limit)
  changed()
  return budget()
}
export class OpenRouterRefusal extends Error {
  constructor(public code: 'aide_budget_exhausted' | 'aide_pricing_unavailable' | 'aide_unsupported_request' | 'aide_missing_key', message: string) { super(message) }
}
export interface Reservation { id: string; credential_id: string; week_start: number; model: string; reserved_units: number; actual_units: number | null; generation_id: string | null; created_at: number; finished_at: number | null }
export function reserve(model: string, credentialId: string, units: number, now = Date.now()): string {
  if (!Number.isSafeInteger(units) || units < 0) throw Error('Invalid request reservation.')
  const id = randomUUID(), week = weekStart(now)
  // IMMEDIATE locks the admission transaction before reading either the limit or totals.
  getDb().$client.transaction(() => {
    const limit = limitUnits(), t = totals(week)
    if (limit !== null && (limit === 0 || BigInt(t.spent) + BigInt(t.reserved) + BigInt(units) > BigInt(limit))) {
      throw new OpenRouterRefusal('aide_budget_exhausted', `OpenRouter weekly budget exhausted or insufficient for this request's maximum charge ($${(units / UNITS_PER_USD).toFixed(6)}). Spent and pending requests share the limit across all projects. Adjust OpenRouter settings or wait until ${new Date(week + WEEK).toISOString()}.`)
    }
    getDb().$client.prepare('INSERT INTO openrouter_requests (id, credential_id, week_start, model, reserved_units, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, credentialId, week, model, units, now)
  }).immediate()
  changed()
  return id
}
export function rememberGeneration(id: string, generation: unknown): boolean {
  if (typeof generation !== 'string' || !/^(?:gen-|resp_)[A-Za-z0-9_.:-]{1,250}$/.test(generation)) return false
  // A repeated event never transfers a generation's charge to another request.
  const db = getDb().$client
  db.prepare('UPDATE OR IGNORE openrouter_requests SET generation_id = ? WHERE id = ? AND generation_id IS NULL').run(generation, id)
  return (db.prepare('SELECT generation_id FROM openrouter_requests WHERE id = ?').get(id) as { generation_id: string } | undefined)?.generation_id === generation
}
/** True when a generation identity belongs to a different reservation (a replayed terminal event). */
export function generationOwnedElsewhere(id: string, generation: unknown): boolean {
  if (typeof generation !== 'string') return false
  return !!getDb().$client.prepare('SELECT 1 FROM openrouter_requests WHERE generation_id = ? AND id != ?').get(generation, id)
}
export function settle(id: string, cost: unknown): number | null {
  let units: number
  try { units = usdUnits(cost) } catch { return null }
  const updated = getDb().$client.prepare('UPDATE openrouter_requests SET actual_units = ?, settled_at = ? WHERE id = ? AND actual_units IS NULL').run(units, Date.now(), id)
  if (!updated.changes) return null
  pruneCredentials()
  changed()
  return units / UNITS_PER_USD
}
/**
 * OpenRouter rejected the request before a generation existed (auth, credits, validation,
 * rate limit). Such rejections are not billed; record an explicit zero so a 429 retry loop
 * cannot exhaust the week. Anything with a generation identity stays reserved for lookup.
 */
export function releaseRejected(id: string): boolean {
  const updated = getDb().$client.prepare('UPDATE openrouter_requests SET actual_units = 0, settled_at = ? WHERE id = ? AND actual_units IS NULL AND generation_id IS NULL').run(Date.now(), id)
  if (updated.changes) { pruneCredentials(); changed() }
  return updated.changes > 0
}
export function requestFinished(id: string): void {
  getDb().$client.prepare('UPDATE openrouter_requests SET finished_at = ? WHERE id = ? AND finished_at IS NULL').run(Date.now(), id)
}
export function pendingRequests(): Reservation[] {
  return getDb().$client.prepare('SELECT * FROM openrouter_requests WHERE actual_units IS NULL ORDER BY created_at').all() as Reservation[]
}
let reconciling = false
export async function reconcile(): Promise<void> {
  if (reconciling) return
  reconciling = true
  try {
    for (const row of pendingRequests()) {
      if (!row.generation_id || row.finished_at === null) continue
      const auth = credential(row.credential_id)
      if (!auth) continue
      try {
        const response = await fetch(`${OPENROUTER_API}/generation?id=${encodeURIComponent(row.generation_id)}`, { headers: { Authorization: `Bearer ${auth.key}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
        if (!response.ok) { await response.body?.cancel(); continue }
        const body = await response.json() as { data?: { id?: string; total_cost?: unknown; finish_reason?: unknown; native_finish_reason?: unknown; cancelled?: boolean } }
        const data = body.data
        const final = data && (typeof data.finish_reason === 'string' && !!data.finish_reason || typeof data.native_finish_reason === 'string' && !!data.native_finish_reason || data.cancelled === true)
        if (final && data?.id === row.generation_id) settle(row.id, data.total_cost)
      } catch { /* An unknown charge is never released, even after restart or key removal. */ }
    }
  } finally { reconciling = false }
}
