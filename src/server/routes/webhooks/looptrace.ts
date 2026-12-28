import { route } from 'loopzero/server/define'

import { getDb } from '../../db'
import { githubAppFromEnv } from '../../factory/deps'
import { handleMonitorDelivery } from '../../factory/watch-monitor'
import { createIssuesApi } from '../../github/issues-api'
import { createGithubApi } from '../../github/pulls'

/** A breach of a configuration watch's LoopTrace monitor (#1669), which may open the watch's revert. */
export const POST = route()
  // Authenticated by the Standard Webhooks signature of the monitor's own secret, not by a session.
  .policy('public')
  // A third-party POST carries no CSRF token; without this it is refused before the signature check.
  .csrf(false)
  .handler(({ request }) =>
    handleMonitorDelivery(request, {
      db: getDb(),
      // Built only when a breach opens a revert, so a refused post never needs the App's key.
      github: {
        installationToken: (repo, options) => githubAppFromEnv().installationToken(repo, options),
      },
      api: createGithubApi(),
      issues: createIssuesApi(),
      sealKey: process.env.FACTORY_LOOPTRACE_WEBHOOK_KEY?.trim(),
    }),
  )
  .build()
