import { z } from 'zod'

import { readOf, unread, type DoctorFacts } from './doctor'
import { assistModel, chatModel } from './models'

const credits = z.object({ total_credits: z.number(), total_usage: z.number() })
const key = z.object({ limit_remaining: z.number().nullable() })
const catalog = z.array(z.object({ id: z.string().min(1) })).min(1)

type Facts = DoctorFacts['openRouter']

/** Align the decimal places before subtraction. OpenRouter bills fractions of a cent. */
function remainingUsd(purchased: number, used: number): number {
  const parts = [purchased, used].map((amount) => {
    const [digits, exponent] = amount.toExponential().split('e')
    const decimals = digits.split('.')[1]?.length ?? 0
    return { units: BigInt(digits.replace('.', '')), scale: decimals - Number(exponent) }
  })
  const scale = Math.max(parts[0].scale, parts[1].scale)
  const [credit, usage] = parts.map(
    ({ units, scale: places }) => units * 10n ** BigInt(scale - places),
  )
  return Number(String(credit - usage) + 'e' + String(-scale))
}

/** Read only metadata. Never send a completion or pass an upstream response body to the panel. */
export async function readOpenRouter(
  env: NodeJS.ProcessEnv,
  request: typeof fetch,
): Promise<Facts> {
  // Guide tools depend on panel queries, which also read these facts. Resolve them after startup.
  const { guideModel } = await import('./guides')
  const configured = [
    ...new Set(
      [assistModel(env), chatModel(env), guideModel(env)]
        .filter((model) => model.startsWith('openrouter/'))
        .map((model) => model.slice('openrouter/'.length)),
    ),
  ]
  if (!configured.length) return readOf(undefined)
  const token = env.OPENROUTER_API_KEY
  if (!token) return unread('OPENROUTER_API_KEY', 'missing')
  const minimum = Number(env.FACTORY_OPENROUTER_MIN_CREDITS_USD?.trim() || '5')
  const signal = AbortSignal.timeout(4000)
  async function get<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
    try {
      const response = await request('https://openrouter.ai/api/v1/' + path, {
        headers: { Authorization: 'Bearer ' + token },
        signal,
        redirect: 'error',
      })
      if (!response.ok) return undefined
      return schema.parse((await response.json()).data)
    } catch {
      return undefined
    }
  }
  const [account, allowance, models] = await Promise.all([
    get('credits', credits),
    get('key', key),
    get('models', catalog),
  ])
  return readOf({
    balance: account && remainingUsd(account.total_credits, account.total_usage),
    allowance: allowance?.limit_remaining,
    minimum: Number.isFinite(minimum) && minimum >= 0 ? minimum : 5,
    configured,
    available: models?.map((model) => model.id),
  })
}

/** All repositories and the health indicator share one in-flight read per minute. */
export function cachedOpenRouter(read: () => Promise<Facts>) {
  let cache: { until: number; facts: Promise<Facts> } | undefined
  return () => {
    if (!cache || cache.until <= Date.now()) cache = { until: Date.now() + 60_000, facts: read() }
    return cache.facts
  }
}

export const openRouterFacts = cachedOpenRouter(() => readOpenRouter(process.env, fetch))
