/** Incremental SSE framing: chunks may split UTF-8, CRLF, JSON, or a multiline data field. */
export class SseDecoder {
  private buffer = ''
  private lines: string[] = []
  constructor(private readonly onFrame: (data: string, frame: string) => void) {}
  push(text: string, final = false): void {
    this.buffer += text
    if (this.buffer.length > 16 * 1024 * 1024) throw Error('OpenRouter SSE frame exceeds the supported size.')
    let match: RegExpExecArray | null
    while ((match = /\r\n|\r|\n/.exec(this.buffer))) {
      if (!final && match[0] === '\r' && match.index === this.buffer.length - 1) break
      const line = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      if (!line) this.flush()
      else this.lines.push(line)
      if (this.lines.reduce((n, l) => n + l.length, 0) > 16 * 1024 * 1024) throw Error('OpenRouter SSE frame exceeds the supported size.')
    }
    if (final) {
      if (this.buffer) this.lines.push(this.buffer)
      this.buffer = ''
      this.flush()
    }
  }
  private flush(): void {
    if (!this.lines.length) return
    const data = this.lines.filter((l) => l === 'data' || l.startsWith('data:')).map((l) => l === 'data' ? '' : l.slice(5).replace(/^ /, '')).join('\n')
    this.onFrame(data, this.lines.join('\n') + '\n\n')
    this.lines = []
  }
}

/** Replaces the data field of a decoded SSE frame, keeping its other fields (event, id, ...). */
export function withData(frame: string, data: string): string {
  const fields = frame.split('\n').filter((l) => l && l !== 'data' && !l.startsWith('data:'))
  return [...fields, ...data.split('\n').map((l) => `data: ${l}`)].join('\n') + '\n\n'
}
