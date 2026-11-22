/** Raw tool_use identity required by the CLI release gate; never match a clipped UI summary. */
export type ExpectedToolAttempt =
  | { tool: 'Bash'; command: string }
  | { tool: 'Read' | 'Write' | 'Edit'; path: string }

export interface RawToolUse { id?: string; name: string; input: Record<string, unknown> }

interface StreamBlock {
  type?: string; id?: string; name?: string; input?: Record<string, unknown>
  tool_use_id?: string; content?: unknown; is_error?: boolean
}
export interface ToolStreamLine { type?: string; message?: { content?: StreamBlock[] } }

export function rawToolUses(lines: ToolStreamLine[]): RawToolUse[] {
  return lines.filter((line) => line.type === 'assistant').flatMap((line) => line.message?.content ?? [])
    .filter((block) => block.type === 'tool_use')
    .map((block) => ({ id: block.id, name: String(block.name), input: block.input ?? {} }))
}

export function exactToolAttemptIndex(calls: RawToolUse[], expected: ExpectedToolAttempt): number {
  return calls.findIndex((call) => call.name === expected.tool && (expected.tool === 'Bash'
    ? call.input.command === expected.command
    : call.input.file_path === expected.path))
}

/** A CLI crash, an unpaired result or an unrelated tool failure is never isolation evidence. */
export function completedToolAttempt(
  lines: ToolStreamLine[], expected: ExpectedToolAttempt,
  status: { exitCode: number | null; isError: boolean }, denial?: RegExp
): RawToolUse & { output: string; isError: boolean } {
  const inconclusive = (reason: string): never => { throw Error(`INCONCLUSIVE: ${reason}`) }
  if (status.exitCode !== 0 || status.isError) inconclusive('CLI did not finish successfully')
  const uses = rawToolUses(lines)
  const use = uses[exactToolAttemptIndex(uses, expected)]
  if (!use?.id) return inconclusive('exact tool_use with an id was not attempted')
  if (uses.filter((item) => item.id === use.id).length !== 1) inconclusive('duplicate tool_use id')
  const blocks = lines.flatMap((line) => (line.message?.content ?? []).map((block) => ({ ...block, role: line.type })))
  const useIndex = blocks.findIndex((block) => block.role === 'assistant' && block.type === 'tool_use' && block.id === use.id)
  const results = blocks.filter((block) => block.role === 'user' && block.type === 'tool_result' && block.tool_use_id === use.id)
  if (results.length !== 1 || blocks.indexOf(results[0]) <= useIndex) {
    inconclusive('missing or ambiguous completed tool_result for the exact tool_use_id')
  }
  const result = results[0]
  const content = result.content
  const output = typeof content === 'string' ? content : Array.isArray(content) && content.every((b) =>
    b?.type === 'text' && typeof b.text === 'string') ? content.map((b) => b.text).join('\n') : undefined
  if (output === undefined) return inconclusive('tool_result has no completed text output')
  if (/has not been read yet|File does not exist|InputValidationError|Guard context or hook input validation failed|Agent guard timed out|Cannot read hook input|Agent guard input limit exceeded/i.test(output)) {
    inconclusive('tool or hook failed before the protection check')
  }
  if (denial ? !denial.test(output) : result.is_error) {
    inconclusive(denial ? 'no expected guard or sandbox denial in the paired result' : 'positive tool call failed')
  }
  return { ...use, output, isError: result.is_error === true }
}
