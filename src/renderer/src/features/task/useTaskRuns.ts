import { useEffect, useState } from 'react'
import type { Run, RunEvent } from '@shared/types'

/** Live runs and their events for one task. */
export function useTaskRuns(taskId: string): { runs: Run[]; events: Record<string, RunEvent[]> } {
  const [runs, setRuns] = useState<Run[]>([])
  const [events, setEvents] = useState<Record<string, RunEvent[]>>({})

  useEffect(() => {
    let alive = true
    setRuns([])
    setEvents({})
    void (async () => {
      const list = await window.aide.tasks.runs(taskId)
      const evs = await Promise.all(list.map((r) => window.aide.tasks.events(r.id)))
      if (!alive) return
      setRuns(list)
      setEvents(Object.fromEntries(list.map((r, i) => [r.id, evs[i]])))
    })()
    const offRun = window.aide.on.runChanged((run) => {
      if (run.taskId !== taskId) return
      setRuns((prev) => {
        const i = prev.findIndex((r) => r.id === run.id)
        if (i < 0) return [...prev, run]
        const next = [...prev]
        next[i] = run
        return next
      })
    })
    const offEv = window.aide.on.runEvent((ev) => {
      if (ev.taskId !== taskId) return
      setEvents((prev) => {
        const list = prev[ev.runId] ?? []
        if (list.some((e) => e.id === ev.id)) return prev
        return { ...prev, [ev.runId]: [...list, ev] }
      })
    })
    return () => {
      alive = false
      offRun()
      offEv()
    }
  }, [taskId])

  return { runs, events }
}
