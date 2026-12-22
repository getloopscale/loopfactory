import { route } from 'loopzero/server/define'

import { buildCommit } from '../factory/build-identity'

export const GET = route()
  // A liveness probe answers the same thing to everyone, so it is genuinely open.
  // Every route declares this; `'public'` is the decision, not the absence of one.
  .policy('public')
  .handler(() => ({
    status: 'ok',
    timestamp: Date.now(),
    framework: 'LoopZero',
    // The commit this build was made from, `null` when unknown: a release check round checks it against its tag.
    commit: buildCommit(),
  }))
  .build()
