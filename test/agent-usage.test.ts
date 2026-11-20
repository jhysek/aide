import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { normalizeUsage, aggregateUsage, usageText } from '../src/shared/agentUsage'
import { parseClaudeLine, parseCodexLine, parseGeminiLine } from '../src/main/agents/parsers'

describe('terminal usage', () => {
  it('normalizes fixtures exactly once, ignoring progress and duplicate modelUsage', () => {
    const parse = (name: string, fn: any) =>
      readFileSync(`${__dirname}/fixtures/${name}`, 'utf8')
        .trim()
        .split('\n')
        .flatMap((l) => fn(JSON.parse(l), { sessionId: null, finalText: '', structured: null, isError: false }))
        .filter((e) => e.type === 'usage')
    expect(parse('claude-stream.jsonl', parseClaudeLine)).toEqual([
      expect.objectContaining({
        inputTokens: 4,
        totalInputTokens: 40737,
        cacheWriteTokens: 12568,
        cacheReadTokens: 28165,
        outputTokens: 206,
        reasoningTokens: 65
      })
    ])
    expect(parse('codex-exec.jsonl', parseCodexLine)).toEqual([
      expect.objectContaining({
        totalInputTokens: 35529,
        uncachedInputTokens: 10057,
        cacheReadTokens: 25472,
        outputTokens: 60
      })
    ])
    expect(parse('gemini-stream.jsonl', parseGeminiLine)).toEqual([
      { type: 'usage', inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, reasoningTokens: 0 }
    ])
  })

  it('maps Codex cache_write_input_tokens and reasoning_output_tokens without adding reasoning to outputTokens', () => {
    const ev = normalizeUsage('codex', {
      input_tokens: 500,
      cached_input_tokens: 200,
      cache_write_input_tokens: 75,
      output_tokens: 90,
      reasoning_output_tokens: 40
    })
    expect(ev).toEqual({
      type: 'usage',
      inputTokens: 500,
      totalInputTokens: 500,
      uncachedInputTokens: 300,
      cacheReadTokens: 200,
      cacheWriteTokens: 75,
      outputTokens: 90,
      reasoningTokens: 40
    })
    // Reasoning detail is never added automatically to outputTokens.
    const claude = normalizeUsage('claude', {
      input_tokens: 10,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 50,
      output_tokens_details: { thinking_tokens: 20 }
    })
    expect(claude.outputTokens).toBe(50)
    expect(claude.reasoningTokens).toBe(20)
  })

  it('preserves unknown and zero and rejects invalid counters', () => {
    expect(normalizeUsage('codex', { input_tokens: 0, output_tokens: NaN, cached_input_tokens: -1 }, Infinity)).toEqual({
      type: 'usage',
      inputTokens: 0,
      totalInputTokens: 0
    })
    expect(normalizeUsage('claude', {})).toEqual({ type: 'usage' })
    expect(normalizeUsage('codex', { input_tokens: 2, cached_input_tokens: 3 }).uncachedInputTokens).toBeUndefined()
  })

  it('keeps cost-only events separate and exposes incomplete historical coverage', () => {
    const result = aggregateUsage([
      { type: 'usage', inputTokens: 10 },
      normalizeUsage('codex', { input_tokens: 20, cached_input_tokens: 5 }),
      { type: 'usage', costUsd: 0.1, costKind: 'billed' },
      { type: 'usage', costUsd: 0, costKind: 'estimate' }
    ])
    expect(result.totalInputTokens).toEqual({ value: 20, known: 1, total: 2, complete: false })
    expect(result.billedUsd).toBe(0.1)
    expect(result.estimatedUsd).toBe(0)
    expect(result.costOnlyEvents).toBe(2)
  })

  it('renders normalized input/cache/reasoning, input-only, cost-only and zero usage', () => {
    expect(usageText({ type: 'usage', inputTokens: 0 })).toContain('0 in (native)')
    expect(usageText({ type: 'usage', costUsd: 0, costKind: 'billed' })).toBe('$0.000000 billed USD')
    expect(
      usageText({
        type: 'usage',
        totalInputTokens: 40737,
        uncachedInputTokens: 4,
        cacheReadTokens: 28165,
        cacheWriteTokens: 12568,
        outputTokens: 206,
        reasoningTokens: 65,
        costUsd: 0.125,
        costKind: 'estimate'
      })
    ).toBe('40,737 total in · 4 uncached · 28,165 cache read · 12,568 cache write · 206 out · 65 reasoning detail · ≈ $0.125 API-equivalent')
  })

  it('keeps attempt_metrics out of Timeline prose', () => {
    const timelineSource = readFileSync(`${__dirname}/../src/renderer/src/features/task/Timeline.tsx`, 'utf8')
    expect(timelineSource).toContain("case 'usage':")
    expect(timelineSource).toContain('usageText(event)')
    expect(timelineSource).not.toContain("case 'attempt_metrics':")
    expect(timelineSource).toContain('default:\n      return null')
  })
})
