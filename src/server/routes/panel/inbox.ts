import { route } from 'loopzero/server/define'

import type { InboxReport } from '../../../shared/panel'
import { getDb } from '../../db'
import { jsonAnswer } from '../../panel/json-answer'
import { ownerOnly } from '../../panel/policy'
import { inbox, inboxAlerts, inboxQueueAlerts } from '../../panel/queries'

export const GET = route()
  .policy(ownerOnly)
  .handler(async ({ request }) => {
    const report: InboxReport = {
      items: await inbox(getDb()),
      alerts: await inboxAlerts(getDb()),
      queues: await inboxQueueAlerts(getDb()),
    }
    return jsonAnswer(request, report)
  })
  .build()
