import { route } from 'loopzero/server/define'
import { z } from 'zod'

import { getDb } from '../../db'
import { listStoppedLines } from '../../line/incident'
import { jsonAnswer } from '../../panel/json-answer'
import { ownerOnly } from '../../panel/policy'
import { listCancelled, listCockpitTasks, listTasks } from '../../panel/queries'

/**
 * `delivered` asks for the Cockpit's list (#1967): every task still on the line, that many of the delivered ones
 * and their total. Without it the answer is every task, as the board and its pages read it.
 */
export const tasksQuery = z.object({
  delivered: z.coerce.number().int().min(0).max(50).optional(),
})

export const GET = route()
  .policy(ownerOnly)
  .query(tasksQuery)
  .handler(async ({ query, request }) =>
    jsonAnswer(
      request,
      query.delivered === undefined
        ? {
            tasks: await listTasks(getDb()),
            cancelled: await listCancelled(getDb()),
            stoppedLines: await listStoppedLines(getDb()),
          }
        : await listCockpitTasks(getDb(), query.delivered),
    ),
  )
  .build()
