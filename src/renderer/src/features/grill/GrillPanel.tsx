import { useEffect, useRef, useState } from 'react'
import { Flame, Loader2 } from 'lucide-react'
import { Button, Input, Kbd, Label, Textarea } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import { errorText } from '@/features/task/FollowUpComposer'
import { mod } from '@/lib/format'
import type { GrillQuestion, GrillRound } from '@shared/grill'
import type { AttachmentUpload } from '@shared/types'

export interface GrillSpec { title: string; description: string }

export function GrillPanel(props: {
  projectId: string
  taskId?: string
  title: string
  description: string
  getImages?: () => Promise<AttachmentUpload[]>
  acceptLabel: string
  onAccept: (spec: GrillSpec) => void | Promise<void>
  onCancel: () => void
  onDirtyChange?: (dirty: boolean) => void
}) {
  // Snapshot: later changes of the task or draft must not change a running interview.
  const [draft] = useState(() => ({ title: props.title, description: props.description }))
  const [rounds, setRounds] = useState<GrillRound[]>([])
  const [questions, setQuestions] = useState<GrillQuestion[] | null>(null)
  const [answers, setAnswers] = useState<string[]>([])
  const [spec, setSpec] = useState<GrillSpec | null>(null)
  const [comment, setComment] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fallback, setFallback] = useState<string | null>(null)
  const [accepting, setAccepting] = useState(false)
  const session = useRef('')
  const request = useRef(0)
  const cancelling = useRef<Promise<void> | undefined>(undefined)
  const lastFinish = useRef(false)
  const allowFallback = useRef(false)

  const cancel = () => {
    request.current++
    cancelling.current = window.aide.grill.cancel(session.current).catch(() => {})
  }

  const send = async (transcript: GrillRound[], finish: boolean) => {
    const id = ++request.current
    const sessionId = session.current
    lastFinish.current = finish
    setLoading(true)
    setError(null)
    setFallback(null)
    try {
      await cancelling.current
      const images = await props.getImages?.()
      if (id !== request.current) return
      const step = await window.aide.grill.next({
        sessionId, projectId: props.projectId, taskId: props.taskId, ...draft, rounds: transcript,
        ...(allowFallback.current ? { allowFallback: true } : {}),
        ...(finish ? { finish } : {}), ...(images?.length ? { images } : {})
      })
      if (id !== request.current) return
      if (step.kind === 'fallback') {
        setFallback(step.message)
      } else {
        setRounds(transcript)
        setComment(null)
        setQuestions(step.kind === 'questions' ? step.questions : null)
        setAnswers(step.kind === 'questions' ? step.questions.map(() => '') : [])
        setSpec(step.kind === 'spec' ? { title: step.title, description: step.description } : null)
      }
    } catch (e) {
      if (id !== request.current) return
      setError(errorText(e))
    }
    setLoading(false)
  }

  useEffect(() => {
    // A new session per effect run keeps StrictMode's double mount harmless.
    session.current = crypto.randomUUID()
    void send([], false)
    return cancel
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const dirty = !!questions || !!spec
  useEffect(() => {
    props.onDirtyChange?.(dirty)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty])

  /** The transcript including whatever is typed right now. */
  const transcript = (): GrillRound[] => {
    if (questions) return [...rounds, { questions, answers: answers.map((a) => a.trim()) }]
    if (spec && comment?.trim()) {
      const question = `Is this specification complete and correct?\n\nTitle: ${spec.title}\n\n${spec.description}`
      return [...rounds, { questions: [{ question, recommendation: '' }], answers: [comment.trim()] }]
    }
    return rounds
  }
  const submit = (finish: boolean) => void send(transcript(), finish)

  const stop = () => {
    cancel()
    setLoading(false)
    if (!dirty) setError('Stopped.')
  }

  const accept = async () => {
    if (!spec?.description.trim()) return
    setAccepting(true)
    try {
      await props.onAccept({ title: spec.title.trim(), description: spec.description })
    } finally {
      setAccepting(false)
    }
  }

  const canSend = !loading && answers.some((a) => a.trim())
  const setAnswer = (i: number, value: string) => setAnswers((current) => current.map((a, j) => (j === i ? value : a)))

  return (
    <div
      className="space-y-3"
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || (!e.metaKey && !e.ctrlKey)) return
        e.preventDefault()
        e.stopPropagation()
        if (questions ? canSend : !loading && !!comment?.trim()) submit(false)
      }}
    >
      <div className="max-h-[65vh] space-y-3 overflow-y-auto pr-1">
        {rounds.map((round, i) => (
          <div key={i} className="rounded-lg border border-line px-3 py-2 text-[12px] text-muted">
            <div className="text-[11px] font-medium tracking-wide text-faint uppercase">Round {i + 1}</div>
            {round.questions.map((q, j) => (
              <div key={j} className="mt-1">
                <div className="line-clamp-2">{q.question}</div>
                <div className="selectable text-fg">{round.answers[j] || <span className="text-faint">Not answered</span>}</div>
              </div>
            ))}
          </div>
        ))}

        {questions && (
          <>
            <Label>Round {rounds.length + 1}</Label>
            {questions.map((q, i) => (
              <div key={`${rounds.length}-${i}`} className="space-y-1.5">
                <div className="flex gap-2 text-[13px]">
                  <span className="text-muted">{i + 1}.</span>
                  <Markdown className="markdown-compact selectable min-w-0 flex-1">{q.question}</Markdown>
                </div>
                {q.recommendation && (
                  <div className="flex flex-col items-start gap-1 text-[12px] text-muted sm:flex-row sm:gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="text-faint">Recommended:</span>
                      <Markdown className="markdown-compact selectable">{q.recommendation}</Markdown>
                    </div>
                    <Button size="sm" variant="ghost" disabled={loading} onClick={() => setAnswer(i, q.recommendation)}>
                      Use recommendation
                    </Button>
                  </div>
                )}
                <Textarea rows={2} aria-label={`Answer ${i + 1}`} placeholder="Your answer" value={answers[i] ?? ''} disabled={loading} onChange={(e) => setAnswer(i, e.target.value)} />
              </div>
            ))}
          </>
        )}

        {spec && (
          <>
            <div>
              <Label>Title</Label>
              <Input aria-label="Title" value={spec.title} disabled={loading} onChange={(e) => setSpec({ ...spec, title: e.target.value })} />
            </div>
            <div>
              <Label hint="Markdown">Specification</Label>
              <Textarea aria-label="Specification" rows={14} value={spec.description} disabled={loading} onChange={(e) => setSpec({ ...spec, description: e.target.value })} />
            </div>
            {comment !== null && (
              <div>
                <Label>What is missing or wrong?</Label>
                <Textarea aria-label="What is missing or wrong?" rows={3} autoFocus value={comment} disabled={loading} onChange={(e) => setComment(e.target.value)} />
              </div>
            )}
          </>
        )}

        {loading && (
          <div className="flex items-center gap-2 py-3 text-[13px] text-muted" role="status">
            <Loader2 size={15} className="animate-spin" />
            <span className="flex-1">Reading the project and thinking of questions…</span>
            <Button size="sm" variant="danger" onClick={stop}>Stop</Button>
          </div>
        )}
        {error && !loading && (
          <div className="flex items-center gap-2 text-[13px] text-failed" role="alert">
            <span className="selectable min-w-0 flex-1">{error}</span>
            <Button size="sm" onClick={() => submit(lastFinish.current)}>Retry</Button>
          </div>
        )}
        {fallback && !loading && (
          <div className="space-y-2 text-[13px] text-muted" role="status">
            <p>{fallback}</p>
            <Button size="sm" onClick={() => {
              allowFallback.current = true
              submit(lastFinish.current)
            }}>Continue with a fallback model</Button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button variant="ghost" onClick={props.onCancel}>Cancel</Button>
        <div className="flex flex-wrap items-center gap-2">
          {questions && (
            <>
              <Button variant="ghost" disabled={loading} onClick={() => setAnswers((current) => current.map((a, i) => (a.trim() ? a : questions[i].recommendation)))}>
                Accept all recommendations
              </Button>
              <Button disabled={loading} onClick={() => submit(true)}>Finish now</Button>
              <Button variant="gradient" disabled={!canSend} onClick={() => submit(false)}>
                <Flame size={13} /> Send answers <Kbd className="border-white/25 bg-white/10 text-white/80">{mod}↵</Kbd>
              </Button>
            </>
          )}
          {spec && (
            <>
              <Button disabled={loading || (comment !== null && !comment.trim())} onClick={() => (comment === null ? setComment('') : submit(false))}>
                {comment === null ? 'Keep grilling' : 'Send comment'}
              </Button>
              <Button variant="gradient" disabled={loading || accepting || !spec.description.trim()} onClick={() => void accept()}>
                {props.acceptLabel}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
