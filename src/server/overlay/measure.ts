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
  if (before.tasks.length < WINDOW || after.tasks.length < WINDOW)
    return {
      state: 'applied' as const,
      reason: before.tasks.length < WINDOW ? 'waitingBaseline' : 'waitingAfter',
    }
  const worse = []
  if (after.autonomous < before.autonomous) worse.push('fewerReleases')
  if (after.sentBack > before.sentBack) worse.push('moreReturns')
  if (after.red > before.red) worse.push('moreRed')
  // The two windows are summed in opposite orders. Ignore only floating-point
  // accumulation noise, scaled to the size of the window and the observed cost.
  if (
    after.cost !== null &&
    before.cost !== null &&
    after.cost - before.cost > Number.EPSILON * WINDOW * Math.max(after.cost, before.cost)
  )
    worse.push('higherCost')
  return worse.length
    ? { state: 'undone' as const, reason: worse.join(',') }
    : { state: 'kept' as const, reason: 'stable' }
}
