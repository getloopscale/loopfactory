import { submitRequest } from '../panel/request-plans'
import { modelReadinessJudge } from '../scheduler/judge'
import { inTransactionForPlan } from '../factory/resume-queue'
import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import {
  DEFAULT_METRIC_PERIOD,
  METRIC_PERIODS,
  REQUEST_KINDS,
  type MetricPeriod,
} from '../../shared/business-board'
import { getDb } from '../db'
import { businessBoard } from '../panel/business-board'
import { businessDeps, refusal } from '../panel/deps'
import { PushAction, pushAction } from '../push/subscription'
import { roles } from '../panel/policy'

const subjectOf = (ctx: unknown) => (ctx as { subject?: RouteSubject }).subject

/** A period of the measures, in days: one of `METRIC_PERIODS`, given as text in the query. */
const period = z
  .enum(METRIC_PERIODS.map(String) as [string, ...string[]])
  .default(String(DEFAULT_METRIC_PERIOD))
  .transform((days) => Number(days) as MetricPeriod)

/**
 * The business board (#1193), outside `/api/panel`, which stays the owner's: a requester sees the requests they
 * created, a PM, a viewer (#1238) and the owner every one, with the measures of those requests over `period` days
 * (#1195). A viewer only reads: every other route refuses it.
 */
export const GET = route()
  .policy(roles('requester', 'pm', 'viewer'))
  // `older=1` puts in Live the requests that shipped before the recent window too (#1237).
  .query(z.object({ period, older: z.enum(['0', '1']).optional() }))
  .handler(async ({ ctx, query }) => {
    try {
      return await businessBoard(getDb(), subjectOf(ctx), Date.now(), query.period, {
        olderLive: query.older === '1',
      })
    } catch (error) {
      return refusal(error)
    }
  })
  .build()

/** Record who asked and either draft a proposal or open one factory-labelled issue. */
export const POST = route()
  .policy(roles('requester', 'pm'))
  .body(
    z.union([
      PushAction,
      z.object({
        submissionId: z.string().uuid(),
        large: z.boolean().optional(),
        repository: z.string().max(200),
        kind: z.enum(REQUEST_KINDS),
        title: z.string().max(300),
        description: z.string().max(12_000),
      }),
    ]),
  )
  .handler(async ({ body, ctx, request }) => {
    try {
      if ('push' in body)
        return await pushAction(
          getDb(),
          subjectOf(ctx),
          body,
          request.headers.get('user-agent') ?? undefined,
        )
      return await submitRequest(
        businessDeps(),
        inTransactionForPlan,
        (message) => modelReadinessJudge()(message),
        subjectOf(ctx),
        body,
      )
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
