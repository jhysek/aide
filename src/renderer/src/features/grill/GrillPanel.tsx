import { useEffect, useRef, useState } from 'react'
import { Check, Flame, Loader2, Pencil } from 'lucide-react'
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
  const [current, setCurrent] = useState(0)
  const [reached, setReached] = useState(0)
  const [draftAnswer, setDraftAnswer] = useState('')
  const activeCard = useRef<HTMLDivElement>(null)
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
        setCurrent(0)
        setReached(0)
        setDraftAnswer('')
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

  useEffect(() => {
    const card = activeCard.current
    if (loading || !questions || !card) return
    const area = card.parentElement
    // Cards taller than the scroll area must start at their top so the question stays visible.
    const tall = !!area && card.offsetHeight > area.clientHeight
    card.scrollIntoView({ block: tall ? 'start' : 'nearest', behavior: 'smooth' })
  }, [current, questions, loading])

  /** Stored answers of the round plus the answer typed right now. */
  const currentAnswers = () => answers.map((a, i) => (i === current ? draftAnswer : a).trim())

  /** The transcript including whatever is typed right now. */
  const transcript = (): GrillRound[] => {
    if (questions) return [...rounds, { questions, answers: currentAnswers() }]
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
    setError('Stopped.')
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

  /** Records the answer of the shown question and advances; the last one sends the round. */
  const answer = (value: string) => {
    if (!questions || loading) return
    const next = answers.map((a, j) => (j === current ? value.trim() : a))
    setAnswers(next)
    if (current + 1 < questions.length) {
      setCurrent(current + 1)
      setReached(Math.max(reached, current + 1))
      setDraftAnswer(next[current + 1] ?? '')
    } else {
      setDraftAnswer(next[current])
      void send([...rounds, { questions, answers: next.map((a) => a.trim()) }], false)
    }
  }
  /** Jumps to an already visited question of this round, keeping what is typed in the one being left. */
  const goTo = (index: number) => {
    if (!questions || loading || index === current || index < 0 || index > reached) return
    const next = answers.map((a, j) => (j === current ? draftAnswer.trim() : a))
    setAnswers(next)
    setCurrent(index)
    setDraftAnswer(next[index] ?? '')
  }
  const back = () => goTo(current - 1)
  const acceptRemaining = () => {
    if (!questions) return
    const next = currentAnswers().map((a, i) => a || questions[i].recommendation)
    const last = questions.length - 1
    setAnswers(next)
    setCurrent(last)
    setReached(last)
    setDraftAnswer(next[last])
    void send([...rounds, { questions, answers: next }], false)
  }
  const q = questions?.[current]

  return (
    <div
      className="space-y-3"
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || (!e.metaKey && !e.ctrlKey)) return
        e.preventDefault()
        e.stopPropagation()
        if (questions) {
          if (draftAnswer.trim()) answer(draftAnswer)
        } else if (!loading && !!comment?.trim()) submit(false)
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

        {questions && q && (
          <>
            {questions.slice(0, current).map((done, i) => (
              <button
                key={`done-${i}`}
                type="button"
                disabled={loading}
                aria-label={`Edit answer to question ${i + 1}`}
                onClick={() => goTo(i)}
                className="flex w-full cursor-pointer items-start gap-2 rounded-lg border border-line px-3 py-2 text-left text-[12px] text-muted hover:border-accent/60 hover:bg-accent/5 disabled:cursor-default"
              >
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 block">{done.question}</span>
                  <span className="selectable block text-fg">{answers[i] || <span className="text-faint">Not answered</span>}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1 text-[11px] text-faint"><Pencil size={12} /> Edit</span>
              </button>
            ))}
            {!loading && (
              <div key={`${rounds.length}-${current}`} ref={activeCard} className="space-y-2 rounded-lg border border-accent/60 bg-accent/5 p-3">
                <Label>Round {rounds.length + 1} · Question {current + 1} of {questions.length}</Label>
                <div className="flex gap-1">
                  {questions.map((_, i) => (
                    <button
                      key={i}
                      type="button"
                      aria-label={`Question ${i + 1}`}
                      aria-current={i === current ? 'step' : undefined}
                      disabled={i > reached}
                      onClick={() => goTo(i)}
                      className={`h-1.5 flex-1 rounded-full ${i === current ? 'bg-accent' : answers[i] ? 'bg-accent/40' : 'bg-line'} ${i > reached ? 'cursor-default' : 'cursor-pointer'}`}
                    />
                  ))}
                </div>
                <Markdown className="markdown-compact selectable text-[15px]! font-semibold text-fg">{q.question}</Markdown>
                <div className="flex flex-col gap-1.5">
                  {q.recommendation && (
                    <Button
                      className={`h-auto w-full justify-start border border-accent bg-accent/10 py-2 text-left whitespace-normal hover:bg-accent/20 ${draftAnswer.trim() === q.recommendation ? 'ring-2 ring-accent' : ''}`}
                      onClick={() => answer(q.recommendation)}
                    >
                      {draftAnswer.trim() === q.recommendation && <Check size={13} className="mr-1.5 shrink-0" />}
                      <span className="mr-2 rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase">Recommended</span>
                      {q.recommendation}
                    </Button>
                  )}
                  {(q.options ?? []).map((option) => (
                    <Button
                      key={option}
                      className={`h-auto w-full justify-start py-2 text-left whitespace-normal ${draftAnswer.trim() === option ? 'ring-2 ring-accent' : ''}`}
                      onClick={() => answer(option)}
                    >
                      {draftAnswer.trim() === option && <Check size={13} className="mr-1.5 shrink-0" />}
                      {option}
                    </Button>
                  ))}
                </div>
                <Textarea rows={2} aria-label="Your answer" placeholder="Or write your own answer…" autoFocus value={draftAnswer} onChange={(e) => setDraftAnswer(e.target.value)} />
                <div className="flex items-center justify-end gap-2">
                  {current > 0 && <Button size="sm" variant="ghost" onClick={back}>Back</Button>}
                  <Button size="sm" variant="ghost" onClick={() => answer('')}>Skip</Button>
                  <Button size="sm" variant="gradient" disabled={!draftAnswer.trim()} onClick={() => answer(draftAnswer)}>
                    <Flame size={13} /> Send <Kbd className="border-white/25 bg-white/10 text-white/80">{mod}↵</Kbd>
                  </Button>
                </div>
              </div>
            )}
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
              <Button variant="ghost" disabled={loading} onClick={acceptRemaining}>
                Accept remaining recommendations
              </Button>
              <Button disabled={loading} onClick={() => submit(true)}>Finish now</Button>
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
