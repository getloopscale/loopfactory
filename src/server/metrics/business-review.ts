import { REVIEW_WAIT_MS } from '../../shared/business-board'

import type { Observation } from './history'

/** A task that went live and what its requester made of it, as the `requests_accepted` indicator reads it. */
export type ReviewFact = {
  repository: string
  /** When it first went live (a `released` event that shipped), null when it never did. */
  liveAt: Date | null
  /**
   * Its first final review (`request_review`), if any, at the time it became final: an acceptance when given, a request
   * for changes when the issue of its follow-up was recorded.
   */
  first: { outcome: 'accepted' | 'changes_requested'; at: Date } | null
}

/**
 * One `requests_accepted` observation per live request whose review is known (#1194): 1 for an acceptance and 0 for
 * a request for changes, at the time it became final, when within `REVIEW_WAIT_MS` of going live; 0 at the end of
 * that wait for one nobody reviewed by then, whatever came later. A request still inside its wait says nothing yet.
 */
export function reviewObservations(facts: ReviewFact[], now: Date): Observation[] {
  return facts.flatMap((f): Observation[] => {
    if (!f.liveAt) return []
    const due = new Date(f.liveAt.getTime() + REVIEW_WAIT_MS)
    if (f.first && f.first.at < due)
      return [
        {
          metric: 'requests_accepted',
          repository: f.repository,
          at: f.first.at,
          value: f.first.outcome === 'accepted' ? 1 : 0,
        },
      ]
    if (due > now) return []
    return [{ metric: 'requests_accepted', repository: f.repository, at: due, value: 0 }]
  })
}
