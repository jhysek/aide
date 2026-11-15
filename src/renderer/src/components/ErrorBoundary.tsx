import { Component, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'

export class ErrorBoundary extends Component<{ children: ReactNode; label: string }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="m-3 rounded-xl border border-failed/30 bg-failed/[0.06] p-4 text-[12px]">
        <div className="flex items-center gap-2 font-medium text-failed">
          <AlertTriangle size={14} /> {this.props.label} crashed
        </div>
        <pre className="selectable mt-2 font-mono text-[11px] whitespace-pre-wrap text-muted">{this.state.error.message}</pre>
        <button className="mt-2 text-[12px] text-fg underline" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    )
  }
}
