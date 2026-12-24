import { z } from 'zod'

/** The evaluation accounts are exclusive to the serialized job. Read their cumulative
 * counters over a host-only billing connection, never through the candidate firewall. */
const counters = z.object({
  agentUsd: z.number().nonnegative().finite(),
  sandboxUsd: z.number().nonnegative().finite(),
  sandboxLimitUsd: z.number().positive().finite(),
})
type Counters = z.infer<typeof counters>

export class SpendingLimit extends Error {
  constructor(readonly counters: Counters) {
    super('Evaluation spending limit reached')
  }
}
export async function usage(env: NodeJS.ProcessEnv, request = fetch, signal?: AbortSignal) {
  const url = new URL(env.EVALUATION_USAGE_URL ?? '')
  const token = env.EVALUATION_USAGE_TOKEN
  if (url.protocol !== 'https:' || !token)
    throw new Error('Missing evaluation billing configuration')
  const response = await request(url, {
    headers: { authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error('Cannot read evaluation spending')
  const read = counters.parse(await response.json())
  if (read.sandboxUsd >= read.sandboxLimitUsd) throw new SpendingLimit(read)
  return read
}

export function cost(before: Counters, after: Counters, allowZero = false) {
  const agentUsd = after.agentUsd - before.agentUsd
  const sandboxUsd = after.sandboxUsd - before.sandboxUsd
  if (
    agentUsd < 0 ||
    (!allowZero && agentUsd === 0) ||
    sandboxUsd < 0 ||
    before.sandboxLimitUsd !== after.sandboxLimitUsd
  )
    throw new Error('Incomplete usage')
  return { agentUsd, sandboxUsd }
}
