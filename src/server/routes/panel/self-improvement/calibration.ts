import { route, type RouteSubject } from 'loopzero/server/define'
import { z } from 'zod'

import type { CalibrationCandidates } from '../../../../shared/panel'
import { getDb } from '../../../db'
import { ownerOnly } from '../../../panel/policy'
import { NothingLabelled, candidates, requestCalibration } from '../../../scoring/calibration-store'
import { instructionsFingerprint } from '../../../scoring/judge'
import { SCORER_KEYS } from '../../../scoring/scorers'
import { modelOf } from '../../../scoring/settings'
import { readSettings } from '../../../scoring/settings-store'

/** Who acted, as a calibration records it. */
export const actorOf = (ctx: unknown) => (ctx as { subject?: RouteSubject }).subject?.id ?? 'owner'

/** The passes a person may label for calibration (#1235), the ones that went badly first. */
export const GET = route()
  .policy(ownerOnly)
  .handler(async (): Promise<CalibrationCandidates> => {
    const rows = await candidates(getDb())
    return {
      candidates: rows.map((c) => ({
        ...c,
        at: c.at.toISOString(),
        labels: c.labels.map((l) => ({ ...l, at: l.at.toISOString() })),
      })),
    }
  })
  .build()

export const CalibrationRequest = z.object({ scorer: z.enum(SCORER_KEYS) }).strict()

/** Queues a calibration run of one scorer over its labelled set; the cron judges it a few entries a pass. */
export const POST = route()
  .policy(ownerOnly)
  .body(CalibrationRequest)
  .handler(async (ctx) => {
    const { body } = ctx
    const db = getDb()
    const settings = await readSettings(db)
    try {
      const id = await requestCalibration(db, {
        scorer: body.scorer,
        judgeModel: modelOf(settings, process.env)(body.scorer),
        fingerprint: instructionsFingerprint(
          body.scorer,
          modelOf(settings, process.env)(body.scorer),
        ),
        by: actorOf(ctx),
      })
      return { id }
    } catch (error) {
      if (error instanceof NothingLabelled) {
        return Response.json({ error: 'nothing_labelled', message: error.message }, { status: 400 })
      }
      throw error
    }
  })
  .build()
