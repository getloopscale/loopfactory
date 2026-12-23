import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../../../db'
import { ownerOnly } from '../../../../panel/policy'
import { LabelRefused, removeLabel, saveLabel } from '../../../../scoring/calibration-store'
import { SCORER_KEYS } from '../../../../scoring/scorers'
import { actorOf } from '../calibration'

/** A person's label of a pass for a scorer; `null` takes the pass out of the scorer's set. */
export const LabelBody = z
  .object({
    runId: z.number().int().positive(),
    scorer: z.enum(SCORER_KEYS),
    label: z.string().min(1).max(80).nullable(),
  })
  .strict()

/** Stores the owner's label of a pass (#1235), with who gave it and when. */
export const PUT = route()
  .policy(ownerOnly)
  .body(LabelBody)
  .handler(async (ctx) => {
    const { body } = ctx
    const db = getDb()
    if (body.label === null) {
      await removeLabel(db, body.runId, body.scorer)
      return { ok: true }
    }
    try {
      await saveLabel(db, { ...body, label: body.label, by: actorOf(ctx) })
      return { ok: true }
    } catch (error) {
      if (error instanceof LabelRefused) {
        return Response.json({ error: error.problem, message: error.message }, { status: 400 })
      }
      throw error
    }
  })
  .build()
