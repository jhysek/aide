import type { ChatScheduleSpec } from './types'

export type PublicChatScheduleSpec = Exclude<ChatScheduleSpec, { kind: 'onTaskSettled' }>

function validTimestamp(value: number): boolean {
  return Number.isFinite(value) && !Number.isNaN(new Date(value).getTime())
}

export function validateScheduleSpec(spec: ChatScheduleSpec): void {
  if (!spec || typeof spec !== 'object') throw new Error('Invalid schedule specification')
  switch (spec.kind) {
    case 'once':
      if (!validTimestamp(spec.at)) throw new Error('Invalid schedule timestamp')
      return
    case 'interval':
      if (!Number.isInteger(spec.everyMinutes) || spec.everyMinutes < 15 || spec.everyMinutes > 10080) {
        throw new Error('Interval must be an integer from 15 to 10080 minutes')
      }
      return
    case 'daily':
      if (typeof spec.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(spec.time)) throw new Error('Time must use HH:MM')
      if (spec.weekdays !== undefined && (!Array.isArray(spec.weekdays) || !spec.weekdays.length ||
        spec.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6) ||
        new Set(spec.weekdays).size !== spec.weekdays.length)) throw new Error('Invalid weekdays')
      return
    case 'onTaskSettled':
      if (typeof spec.taskId !== 'string' || !spec.taskId.trim() || !validTimestamp(spec.startedAt)) {
        throw new Error('Task follow-up requires a task and its start timestamp')
      }
      return
    default:
      throw new Error('Unknown schedule kind')
  }
}

/** Strictly after `after`. Intervals start from this reference, skipping backlog.
 * Task settlement has no clock deadline; the transition layer makes it due. */
export function computeNextRun(spec: ChatScheduleSpec, after: number): number | null {
  validateScheduleSpec(spec)
  if (!validTimestamp(after)) throw new Error('Invalid schedule reference timestamp')
  switch (spec.kind) {
    case 'once': return spec.at > after ? spec.at : null
    case 'onTaskSettled': return null
    case 'interval': {
      const next = after + spec.everyMinutes * 60_000
      return validTimestamp(next) ? next : null
    }
    case 'daily': {
      const reference = new Date(after)
      const [hour, minute] = spec.time.split(':').map(Number)
      // Use a UTC calendar as a day counter: local midnight itself can be skipped.
      const calendar = new Date(0)
      calendar.setUTCFullYear(reference.getFullYear(), reference.getMonth(), reference.getDate())
      for (let offset = 0; offset <= 7; offset++) {
        if (!spec.weekdays || spec.weekdays.includes(calendar.getUTCDay())) {
          const year = calendar.getUTCFullYear(), month = calendar.getUTCMonth(), day = calendar.getUTCDate()
          const candidate = new Date(0)
          candidate.setFullYear(year, month, day)
          // Date chooses the first occurrence of a repeated wall time.
          candidate.setHours(hour, minute, 0, 0)
          if (candidate.getFullYear() === year && candidate.getMonth() === month && candidate.getDate() === day) {
            // A DST gap normally preserves minutes (02:30 -> 03:30). Rewind to
            // the beginning of the gap's first valid wall time (03:00).
            while (candidate.getHours() * 60 + candidate.getMinutes() > hour * 60 + minute) {
              const previous = new Date(candidate.getTime() - 60_000)
              if (previous.getDate() !== day || previous.getHours() * 60 + previous.getMinutes() < hour * 60 + minute) break
              candidate.setTime(previous.getTime())
            }
            if (candidate.getTime() > after) return candidate.getTime()
          }
        }
        calendar.setUTCDate(calendar.getUTCDate() + 1)
      }
      return null
    }
  }
}

export function describeSchedule(spec: ChatScheduleSpec): string {
  validateScheduleSpec(spec)
  switch (spec.kind) {
    case 'once': return `Once at ${new Date(spec.at).toLocaleString()}`
    case 'interval': return `Every ${spec.everyMinutes} minutes`
    case 'daily': {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      return `${spec.weekdays ? spec.weekdays.map((day) => days[day]).join(', ') : 'Daily'} at ${spec.time} (local time)`
    }
    case 'onTaskSettled': return `After task ${spec.taskId} settles`
  }
}
