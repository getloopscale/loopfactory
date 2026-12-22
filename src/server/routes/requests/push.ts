import { route, type RouteSubject } from 'loopzero/server/define'

import type { BoardPush } from '../../../shared/push'
import { getDb } from '../../db'
import { ActionRefused } from '../../panel/actions'
import { personOf } from '../../panel/business-board'
import { refusal } from '../../panel/deps'
import { roleOf, roles } from '../../panel/policy'
import { pushConfig } from '../../push/config'
import { personForPush } from '../../push/store'

const subjectOf = (ctx: unknown) => (ctx as { subject?: RouteSubject }).subject

/**
 * The person a business board push route acts for. The owner has the inbox's notifications on the setup page, not
 * these, so the routes refuse it.
 */
export function pushPerson(ctx: unknown): number {
  const person = personOf(subjectOf(ctx))
  if (person === null)
    throw new ActionRefused('notifications of the board are for people on the list')
  return person
}

export const isPm = (ctx: unknown) => roleOf(subjectOf(ctx)) === 'pm'

/** The key this person's browser subscribes with, and a PM's choice of every request (#1196). */
export const GET = route()
  .policy(roles('requester', 'pm'))
  .handler(async ({ ctx }): Promise<BoardPush | Response> => {
    try {
      const id = pushPerson(ctx)
      const config = pushConfig()
      const person = await personForPush(getDb(), id)
      return {
        key: config ? { configured: true, publicKey: config.publicKey } : { configured: false },
        everyRequest: isPm(ctx) && (person?.pushEveryRequest ?? false),
      }
    } catch (error) {
      return refusal(error)
    }
  })
  .build()
