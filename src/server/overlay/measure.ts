import type { Measures } from '../../shared/overlay'
export const WINDOW = 10
export type Outcome = {
  id: number
  autonomous: boolean
  sentBack: boolean
  red: boolean
  cost: number | null
}
export function summarize(rows: Outcome[]): Measures {
  const rate = (key: 'autonomous' | 'sentBack' | 'red') =>
    rows.filter((r) => r[key]).length / (rows.length || 1)
  return {
    tasks: rows.map((r) => r.id),
    autonomous: rate('autonomous'),
    sentBack: rate('sentBack'),
    red: rate('red'),
    cost:
      !rows.length || rows.some((r) => r.cost === null)
        ? null
        : rows.reduce((sum, r) => sum + (r.cost ?? 0), 0) / rows.length,
  }
}
export function compare(before: Measures, after: Measures) {
  if (!before.tasks.length || after.tasks.length < WINDOW)
    return {
      state: 'applied' as const,
      reason: !before.tasks.length
        ? 'No completed baseline tasks'
        : 'Waiting for ten completed tasks',
    }
  const worse = []
  if (after.autonomous < before.autonomous) worse.push('fewer autonomous releases')
  if (after.sentBack > before.sentBack) worse.push('more send-backs')
  if (after.red > before.red) worse.push('more red checks')
  if (after.cost !== null && before.cost !== null && after.cost > before.cost)
    worse.push('higher cost per task')
  return worse.length
    ? { state: 'undone' as const, reason: worse.join(', ') }
    : { state: 'kept' as const, reason: 'No comparable measure worsened' }
}
