import { z } from 'zod'

import { readOf, unread, type DoctorFacts } from './doctor'
import { assistModel, chatModel, guideModel } from './models'

const credits = z.object({ total_credits: z.number(), total_usage: z.number() })
const key = z.object({ limit_remaining: z.number().nullable() })
const catalog = z.array(z.object({ id: z.string().min(1) })).min(1)

type Facts = DoctorFacts['openRouter']

/** Read only metadata. Never send a completion or pass an upstream response body to the panel. */
export async function readOpenRouter(
  env: NodeJS.ProcessEnv,
  request: typeof fetch,
): Promise<Facts> {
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
  async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    try {
      const response = await request('https://openrouter.ai/api/v1/' + path, {
        headers: { Authorization: 'Bearer ' + token },
        signal,
        redirect: 'error',
      })
      if (!response.ok) throw new Error()
      return schema.parse((await response.json()).data)
    } catch {
      throw new Error('/api/v1/' + path)
    }
  }
  try {
    const [account, allowance, models] = await Promise.all([
      get('credits', credits),
      get('key', key),
      get('models', catalog),
    ])
    return readOf({
      balance: account.total_credits - account.total_usage,
      allowance: allowance.limit_remaining,
      minimum: Number.isFinite(minimum) && minimum >= 0 ? minimum : 5,
      configured,
      available: models.map((model) => model.id),
    })
  } catch (error) {
    return unread(error instanceof Error ? error.message : 'OpenRouter', 'unavailable')
  }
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
