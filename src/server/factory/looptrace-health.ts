import { z } from 'zod'

import {
  RECORDED_LOOPTRACE,
  traceBase,
  traceHeaders,
  traceUrl,
  TRACE_ROUTES,
  type TraceEnv,
} from '../trace/contract'

import { readOf, triedOf, triedText, unread, type DoctorFacts } from './doctor'
import { ownMessage as message } from './error-message'

type Facts = DoctorFacts['loopTrace']

/** What `/v1/version` answers. The recorded document gives it no schema, so the spellings of the sha and time are taken loosely. */
const versionAnswer = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
  gitSha: z.string().optional(),
  git_sha: z.string().optional(),
  sha: z.string().optional(),
  buildTime: z.string().optional(),
  build_time: z.string().optional(),
})

/**
 * LoopTrace's version and readiness behind the Console (#1894), for the repository doctor: `GET <base>/version`
 * and `GET <base>/health/ready` with the Console key. Undefined when tracing is off. A Console that does not
 * answer, or a version that says neither a version nor a sha, is a fact that was not read, with the URLs tried.
 * A readiness answer that is not 2xx is an answer: LoopTrace is not ready.
 */
export async function readLoopTrace(env: TraceEnv, request: typeof fetch): Promise<Facts> {
  let base: string | undefined
  try {
    base = traceBase(env)
  } catch (error) {
    const what = triedOf('looptrace', { urls: 'FACTORY_TRACE_BASE_URL' })
    return unread(triedText(what), message(error), what)
  }
  if (!base) return readOf(undefined)
  const versionUrl = traceUrl(base, TRACE_ROUTES.version)
  const readyUrl = traceUrl(base, TRACE_ROUTES.ready)
  const what = triedOf('looptrace', { urls: `${versionUrl}, ${readyUrl}` })
  const signal = AbortSignal.timeout(4000)
  const get = (url: string) =>
    request(url, { headers: traceHeaders(env, TRACE_ROUTES.version), signal, redirect: 'error' })
  try {
    const [versionResponse, readyResponse] = await Promise.all([get(versionUrl), get(readyUrl)])
    if (!versionResponse.ok) {
      throw new Error(`LoopTrace answered ${versionResponse.status} for ${versionUrl}`)
    }
    const answer = versionAnswer.parse(await versionResponse.json())
    const gitSha = answer.gitSha ?? answer.git_sha ?? answer.sha ?? ''
    const version = answer.version ?? ''
    if (!gitSha && !version)
      throw new Error(`LoopTrace answered no version or git sha at ${versionUrl}`)
    return readOf({
      name: answer.name ?? '',
      version,
      gitSha,
      buildTime: answer.buildTime ?? answer.build_time ?? '',
      ready: readyResponse.ok,
      recorded: { ...RECORDED_LOOPTRACE },
    })
  } catch (error) {
    return unread(triedText(what), message(error), what)
  }
}

/** All repositories share one in-flight read per minute: the answer is the same for each. */
export function cachedLoopTrace(read: () => Promise<Facts>) {
  let cache: { until: number; facts: Promise<Facts> } | undefined
  return () => {
    if (!cache || cache.until <= Date.now()) cache = { until: Date.now() + 60_000, facts: read() }
    return cache.facts
  }
}

export const loopTraceFacts = cachedLoopTrace(() => readLoopTrace(process.env, fetch))
