import type { Copy } from './copy/en'

type Every = Copy['automations']['every']

const NUMBER = /^\d+$/
const pad = (n: string) => n.padStart(2, '0')

/**
 * A cron expression in words, for the shapes the factory's crons use: every minute, every N minutes (with or
 * without an offset), hourly at a minute, daily at a time. Any other shape is returned as written, never guessed.
 */
export function describeCron(expression: string, every: Every): string {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return expression
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string]
  if (day !== '*' || month !== '*' || weekday !== '*') return expression
  if (hour === '*') {
    if (minute === '*') return every.minute
    const step = /^(?:\*|\d+-59)\/(\d+)$/.exec(minute)
    if (step) return every.minutes(Number(step[1]))
    if (NUMBER.test(minute)) return every.hourlyAt(pad(minute))
    return expression
  }
  if (NUMBER.test(minute) && NUMBER.test(hour)) return every.dailyAt(`${pad(hour)}:${pad(minute)}`)
  return expression
}
