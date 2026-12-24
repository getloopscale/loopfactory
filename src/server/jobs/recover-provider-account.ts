import { defineJob } from 'loopzero/server/jobs'
import { z } from 'zod'
import { KEY_PROVIDERS } from '../../shared/panel'
import { finishActivation } from '../panel/provider-account'

export default defineJob('recover-provider-account', {
  input: z.object({ provider: z.enum(KEY_PROVIDERS).exclude(['e2b']), id: z.string().uuid() }),
  maxAttempts: 5,
  async handler({ input }) {
    await finishActivation(input.provider, input.id)
  },
})
