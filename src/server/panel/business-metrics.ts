import {
  shipmentOf,
  type BusinessMetrics,
  type BusinessCard,
  type ColumnEvent,
  type MetricPeriod,
  type LiveReview,
} from '../../shared/business-board'

const DAY_MS = 86_400_000

/**
 * What the measures of the business board (#1195) read of one request: its stage events in order, its questions,
 * and the cost each of its agent passes reported (null for a pass that reported none). It reads nothing itself.
 */
export function planMetric(
  createdAt: string,
  steps: MetricTask[],
  card: Pick<BusinessCard, 'column' | 'since' | 'review'>,
  plannerCost?: number,
): MetricTask {
  return {
    createdAt,
    steps,
    wholeLiveAt:
      card.column === 'to_accept' || card.column === 'accepted' ? time(card.since) : null,
    review: card.review?.kind,
    events: steps.flatMap((s) => s.events),
    questions: steps.flatMap((s) => s.questions),
    ...(plannerCost === undefined
      ? {}
      : { costs: [plannerCost, ...steps.flatMap((s) => s.costs ?? [])] }),
  }
}

export type MetricTask = {
  steps?: MetricTask[]
  wholeLiveAt?: number | null
  review?: LiveReview['kind']
  /** When the task was created, or the request made on the board for one the factory has not taken yet. */
  createdAt: string
  events: readonly ColumnEvent[]
  questions: readonly {
    askedAt: string
    answeredAt: string | null
    answeredBy: string | null
  }[]
  /** Absent when the viewer may not see cost. */
  costs?: readonly (number | null)[]
}

const time = (iso: string) => Date.parse(iso)

/**
 * When the issue was labelled: the first `intake` event, which its delivery recorded (it can come a little after the
 * label; that stored time is the one the factory has). Never when it was submitted on the board, which is before the
 * issue exists and survives a failed attempt. A request with no intake yet, one the factory has not taken, counts from
 * `createdAt`, its submission.
 */
export function labelledAt(t: MetricTask): number {
  if (t.steps) return time(t.createdAt)
  return time(t.events.find((e) => e.stage === 'intake')?.at ?? t.createdAt)
}

/** The suffix GitHub gives the login of every App's bot account; a person's login cannot contain brackets. */
const BOT_LOGIN = /\[bot\]$/

/**
 * Whether an answer came from a person, from its stored `answeredBy`: the authors of the comments taken, joined by
 * `, ` (`pickAnswer` in `factory/waiting.ts`), or who answered on the board. The only bot comment `pickAnswer` takes
 * is the coordinator's own answer, so an answer whose every author is a bot was the factory's; one with any other
 * author had a person in it.
 */
export function answeredByPerson(answeredBy: string | null): boolean {
  if (answeredBy === null) return false
  return answeredBy
    .split(',')
    .map((author) => author.trim())
    .some((author) => author !== '' && !BOT_LOGIN.test(author))
}

/** When the request went live: its first `released` event that shipped in a named version (`shipmentOf`), or null. */
export function liveAt(t: MetricTask): number | null {
  if (t.wholeLiveAt !== undefined) return t.wholeLiveAt
  const shipped = t.events.find((e) => e.stage === 'released' && shipmentOf(e.detail).shipped)
  return shipped ? time(shipped.at) : null
}

/**
 * The time spent in "Needs your answer" before `until`: each `waiting` event to the next event, stopped earlier by an
 * answer recorded meanwhile, since from then on it waits for a worker, not for the business.
 */
export function waitingMs(t: MetricTask, until: number): number {
  // Simultaneous waits count only once for the parent.
  const intervals = (t.steps ?? [t])
    .flatMap((step) =>
      step.events.flatMap((event, i) => {
        if (event.stage !== 'waiting') return []
        const start = time(event.at)
        const next = step.events[i + 1]
        let end = Math.min(next ? time(next.at) : until, until)
        for (const q of step.questions) {
          if (q.answeredAt === null) continue
          const answered = time(q.answeredAt)
          if (answered >= start && answered < end) end = answered
        }
        return [{ start, end }]
      }),
    )
    .sort((a, b) => a.start - b.start)
  let last = t.steps ? time(t.createdAt) : -Infinity
  return intervals.reduce((sum, { start, end }) => {
    const duration = Math.max(0, end - Math.max(last, start))
    last = Math.max(last, end)
    return sum + duration
  }, 0)
}

/** Whether a person stepped in before `until`: a handoff, or an answer from a person after intake. */
export function personStepped(t: MetricTask, until: number): boolean {
  const from = labelledAt(t)
  const handedOver = t.events.some((e) => e.stage === 'handoff' && time(e.at) <= until)
  const answered = t.questions.some(
    (q) =>
      q.answeredAt !== null &&
      answeredByPerson(q.answeredBy) &&
      time(q.answeredAt) >= from &&
      time(q.answeredAt) <= until,
  )
  return handedOver || answered
}

/**
 * Whether a person sent the work back with "Ask for changes" before `until`; the factory's own send-backs do not count,
 * and neither does one withdrawn before its run started (`withdrawSendBack` marks its intake `withdrawn`), as in
 * `metrics/history.ts`.
 */
export function sentBack(t: MetricTask, until: number): boolean {
  return t.events.some(
    (e) =>
      e.stage === 'intake' &&
      e.detail?.decision === 'request_changes' &&
      e.detail.automatic !== true &&
      e.detail.withdrawn !== true &&
      time(e.at) <= until,
  )
}

/** The `q` quantile of sorted values, interpolated between the two nearest ranks. */
export function quantile(sorted: readonly number[], q: number): number {
  const at = (sorted.length - 1) * q
  const low = Math.floor(at)
  const high = Math.ceil(at)
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low)
}

const ascending = (values: number[]) => [...values].sort((a, b) => a - b)
const shareOf = (count: number, of: number) => (of === 0 ? null : count / of)

/**
 * The measures over the `periodDays` before `now`: the requests that went live in it, and those labelled in it that
 * are not live (open). A request that never reached a shipped release is left out of every measure of live requests.
 * Cost is measured only when `withCost`; a live request whose passes reported no cost at all is left out of it.
 */
export function businessMetrics(
  tasks: readonly MetricTask[],
  { now, periodDays, withCost }: { now: number; periodDays: MetricPeriod; withCost: boolean },
): BusinessMetrics {
  const from = now - periodDays * DAY_MS
  const inPeriod = (at: number) => at >= from && at <= now
  const live: { t: MetricTask; at: number }[] = []
  let open = 0
  for (const t of tasks) {
    const at = liveAt(t)
    if (at !== null && at <= now) {
      if (inPeriod(at)) live.push({ t, at })
    } else if (inPeriod(labelledAt(t))) open += 1
  }

  const leads = ascending(live.map(({ t, at }) => Math.max(0, at - labelledAt(t))))
  const waits = live.map(({ t, at }) => waitingMs(t, at))
  const totalLead = leads.reduce((a, b) => a + b, 0)
  const totalWait = waits.reduce((a, b) => a + b, 0)

  const metrics: BusinessMetrics = {
    periodDays,
    live: live.length,
    reviews: {
      accepted: live.filter(({ t }) => t.review === 'accepted').length,
      changes: live.filter(({ t }) => t.review === 'changes').length,
      unreviewed: live.filter(({ t, at }) => !t.review && now - at >= 7 * DAY_MS).length,
    },
    open,
    requestToLive: leads.length
      ? { medianMs: quantile(leads, 0.5), p90Ms: quantile(leads, 0.9) }
      : null,
    waitingOnBusiness: waits.length
      ? {
          medianMs: quantile(ascending(waits), 0.5),
          share: totalLead === 0 ? 0 : totalWait / totalLead,
        }
      : null,
    liveWithoutPerson: shareOf(
      live.filter(({ t, at }) => !personStepped(t, at)).length,
      live.length,
    ),
    sentBack: shareOf(live.filter(({ t, at }) => sentBack(t, at)).length, live.length),
  }
  if (!withCost) return metrics

  const costed = live.flatMap(({ t }) => {
    const reported = (t.costs ?? []).filter((c): c is number => c !== null)
    return reported.length === 0
      ? []
      : [
          {
            usd: reported.reduce((a, b) => a + b, 0),
            incomplete: reported.length < (t.costs?.length ?? 0),
          },
        ]
  })
  metrics.costPerRequest = costed.length
    ? {
        meanUsd: costed.reduce((a, c) => a + c.usd, 0) / costed.length,
        incomplete: costed.length < live.length || costed.some((c) => c.incomplete),
      }
    : null
  return metrics
}
