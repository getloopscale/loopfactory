import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { decisionsEvaluatorBodySchema } from '../../test/looptrace-decisions-contract'
import {
  ABSTENTION_BANDS,
  DECISIONS_JUDGE_MODEL,
  decisionsQuestion,
  nativeEvaluatorOf,
} from '../scoring/decisions'
import { instructionsFingerprint } from '../scoring/judge'
import { SCORERS, scorerOf } from '../scoring/scorers'

import {
  EVALUATIONS_PAGES,
  EVALUATOR_NAME,
  isNativeEvaluatorName,
  JUDGE_KEY_ENV_VARIABLE,
  judgeEvaluatorName,
  judgeKeyEnv,
  DEFAULT_RETRY_AFTER_MS,
  LoopTraceRateLimited,
  LoopTraceUnreached,
  loopTraceJudges,
  nativeEvaluatorBody,
  nativeEvaluatorName,
  retryAfterMs,
} from './evaluators'
import { RECORDED_OPENAPI_FILE } from './contract'
import { passSpanName } from './spans'

const recorded = JSON.parse(
  readFileSync(join(__dirname, '../../test/recorded', RECORDED_OPENAPI_FILE), 'utf8'),
) as {
  components: {
    schemas: Record<string, { oneOf?: { properties: { name: { pattern?: string } } }[] }>
  }
}

const judge = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }

describe("a judge's evaluator in LoopTrace (#1706)", () => {
  it('is named after the scorer and a hash of the model and the instructions, the same on every call', () => {
    const name = judgeEvaluatorName('efficiency', judge)
    expect(name).toMatch(/^efficiency_[0-9a-f]{8}$/)
    expect(judgeEvaluatorName('efficiency', { ...judge })).toBe(name)
    const digest = createHash('sha256')
      .update(`${judge.judgeModel}\n${judge.fingerprint}`)
      .digest('hex')
    expect(name).toBe(`efficiency_${digest.slice(0, 8)}`)
  })

  it('is another evaluator for another model, other instructions or another scorer', () => {
    const name = judgeEvaluatorName('efficiency', judge)
    expect(judgeEvaluatorName('efficiency', { ...judge, judgeModel: 'openai/gpt-6' })).not.toBe(
      name,
    )
    expect(
      judgeEvaluatorName('efficiency', { ...judge, fingerprint: '0000000000000000' }),
    ).not.toBe(name)
    expect(judgeEvaluatorName('verbosity', judge)).not.toBe(name)
    // The scorer's own name is the evaluator every judge shared before.
    expect(name).not.toBe('efficiency')
  })

  it('is a name LoopTrace accepts for an evaluator and reads back from an eval attribute, for every scorer', () => {
    const long = { judgeModel: `vendor/${'x'.repeat(300)}.v2:beta`, fingerprint: 'f'.repeat(64) }
    for (const scorer of SCORERS) {
      for (const one of [
        judge,
        long,
        { judgeModel: 'm', fingerprint: instructionsFingerprint(scorer.key, 'm') },
      ]) {
        const name = judgeEvaluatorName(scorer.key, one)
        expect(name).toMatch(EVALUATOR_NAME)
        expect(name.length).toBeLessThanOrEqual(64)
        // LoopTrace reads `eval.<name>.label` with /^eval\.([^.]+)\.(score|label|explanation)$/.
        expect(/^eval\.([^.]+)\.label$/.exec(`eval.${name}.label`)?.[1]).toBe(name)
      }
    }
    // The rule is the one LoopTrace documents for an evaluator's name.
    const record = recorded.components.schemas.EvaluatorRecord!.oneOf!
    for (const kind of record) expect(kind.properties.name.pattern).toBe(EVALUATOR_NAME.source)
  })

  it('refuses a scorer whose name LoopTrace would refuse', () => {
    expect(() => judgeEvaluatorName('Not.A.Scorer', judge)).toThrow(/LoopTrace/)
  })
})

describe('the native Decisions evaluator of a scorer (#1744)', () => {
  const efficiency = scorerOf('efficiency')!
  const decisions = {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  }

  it('is named apart from the exported evaluator, with the same hash, and LoopTrace accepts the name', () => {
    const exported = judgeEvaluatorName('efficiency', decisions)
    const native = nativeEvaluatorName('efficiency', decisions)
    expect(native).toBe(`efficiency_native_${exported.slice('efficiency_'.length)}`)
    expect(native).not.toBe(exported)
    expect(native).toMatch(EVALUATOR_NAME)
    for (const scorer of SCORERS) {
      expect(nativeEvaluatorName(scorer.key, decisions)).toMatch(EVALUATOR_NAME)
      expect(isNativeEvaluatorName(nativeEvaluatorName(scorer.key, decisions))).toBe(true)
      expect(isNativeEvaluatorName(judgeEvaluatorName(scorer.key, decisions))).toBe(false)
      expect(isNativeEvaluatorName(scorer.key)).toBe(false)
    }
    expect(isNativeEvaluatorName(null)).toBe(false)
  })

  const KEY = 'LOOPTRACE_JUDGE_KEY_DECISIONS'

  it("runs the scorer's own question, labels, pass label and band on its roles' passes, at its sample", () => {
    const input = nativeEvaluatorOf(efficiency, decisions, 30, KEY)!
    const body = nativeEvaluatorBody(input)
    const question = decisionsQuestion(efficiency)
    expect(body).toEqual({
      name: nativeEvaluatorName('efficiency', decisions),
      kind: 'decisions',
      config: {
        instructions: question.instructions,
        choices: question.choices,
        passChoices: ['efficient', 'minor_waste'],
        abstainBand: {
          min: ABSTENTION_BANDS.efficiency!.from,
          max: ABSTENTION_BANDS.efficiency!.to,
        },
        apiKeyEnv: KEY,
      },
      target: '',
      enabled: true,
      autoEnabled: true,
      sampling: 0.3,
      filter: [{ column: 'name', op: 'anyOf', value: ['builder pass', 'merger pass'] }],
    })
    expect(body.config.choices.map((c) => c.value)).toEqual([
      'efficient',
      'minor_waste',
      'significant_waste',
      'severely_wasteful',
    ])
    expect(body.config.instructions).not.toContain('insufficient_evidence')
  })

  it("filters on the name of the pass span the factory exports for each of the scorer's roles", () => {
    for (const scorer of SCORERS) {
      const input = nativeEvaluatorOf(scorer, decisions, 30, KEY)
      if (!input) continue
      expect(nativeEvaluatorBody(input).filter).toEqual([
        { column: 'name', op: 'anyOf', value: scorer.roles.map((role) => `${role} pass`) },
      ])
      expect(scorer.roles.map(passSpanName)).toEqual(scorer.roles.map((role) => `${role} pass`))
    }
  })

  it('sends a body LoopTrace accepts, for every scorer on Decisions, and refuses one that drifts', () => {
    let checked = 0
    for (const scorer of SCORERS) {
      for (const sample of [0, 30, 100]) {
        const input = nativeEvaluatorOf(scorer, decisions, sample, KEY)
        if (!input) continue
        const read = decisionsEvaluatorBodySchema.safeParse(nativeEvaluatorBody(input))
        expect(read.error?.issues ?? []).toEqual([])
        checked++
      }
    }
    expect(checked).toBe(6)
    const body = nativeEvaluatorBody(nativeEvaluatorOf(efficiency, decisions, 30, KEY)!)
    // The config LoopTrace refused: the factory's own names for the question, labels and band, and no key.
    const drifted = [
      { ...body, config: { ...body.config, question: decisionsQuestion(efficiency) } },
      { ...body, config: { ...body.config, abstainLabel: 'insufficient_evidence' } },
      { ...body, config: { ...body.config, abstentionBand: { from: 0.4, to: 0.6 } } },
      { ...body, config: { ...body.config, labels: { pass: ['efficient'], fail: [] } } },
      { ...body, config: { ...body.config, apiKeyEnv: undefined } },
      { ...body, config: { ...body.config, apiKeyEnv: 'OPENAI_API_KEY' } },
      { ...body, config: { ...body.config, passChoices: ['insufficient_evidence'] } },
      { ...body, filter: [{ attribute: 'factory.role', op: 'in', values: ['builder'] }] },
      { ...body, filter: [{ column: 'name', op: 'in', value: ['builder pass'] }] },
      { ...body, filter: [{ column: 'factory.role', op: 'anyOf', value: ['builder'] }] },
    ]
    for (const wrong of drifted) {
      expect(decisionsEvaluatorBodySchema.safeParse(wrong).success).toBe(false)
    }
  })

  it('posts that body to LoopTrace, naming the key variable the configuration names', async () => {
    const sent: unknown[] = []
    const send = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)))
      return new Response(
        JSON.stringify({ id: 'ev-1', name: 'n', kind: 'decisions', enabled: true }),
      )
    }) as typeof fetch
    const looptrace = loopTraceJudges(
      { FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens', [JUDGE_KEY_ENV_VARIABLE]: KEY },
      send,
    )!
    expect(looptrace.judgeKeyEnv).toBe(KEY)
    await looptrace.nativeEvaluator(
      nativeEvaluatorOf(efficiency, decisions, 30, looptrace.judgeKeyEnv)!,
    )
    expect(sent).toHaveLength(1)
    expect(decisionsEvaluatorBodySchema.safeParse(sent[0]).success).toBe(true)
    expect(sent[0]).toMatchObject({ config: { apiKeyEnv: KEY } })
  })

  it('reads the key variable from the configuration, and none when unset or one LoopTrace refuses', () => {
    expect(judgeKeyEnv({ [JUDGE_KEY_ENV_VARIABLE]: ` ${KEY} ` })).toBe(KEY)
    expect(judgeKeyEnv({})).toBeUndefined()
    expect(judgeKeyEnv({ [JUDGE_KEY_ENV_VARIABLE]: '' })).toBeUndefined()
    expect(judgeKeyEnv({ [JUDGE_KEY_ENV_VARIABLE]: 'OPENAI_API_KEY' })).toBeUndefined()
    expect(judgeKeyEnv({ [JUDGE_KEY_ENV_VARIABLE]: 'sk-not-a-name' })).toBeUndefined()
    expect(
      loopTraceJudges({ FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens' })!.judgeKeyEnv,
    ).toBeUndefined()
  })

  it('sends the same body on a second pass with nothing changed', () => {
    const body = (sample: number) =>
      JSON.stringify(nativeEvaluatorBody(nativeEvaluatorOf(efficiency, decisions, sample, KEY)!))
    expect(body(30)).toBe(body(30))
    expect(body(50)).not.toBe(body(30))
  })

  it('is none for a judge that is not on Decisions, a scorer with no band measured, or no key variable', () => {
    const text = { judgeModel: 'anthropic/claude-haiku-5.5', fingerprint: 'a1b2c3d4e5f60718' }
    expect(nativeEvaluatorOf(efficiency, text, 30, KEY)).toBeUndefined()
    expect(nativeEvaluatorOf(scorerOf('verbosity')!, decisions, 30, KEY)).toBeUndefined()
    expect(nativeEvaluatorOf(efficiency, decisions, 30, undefined)).toBeUndefined()
    expect(nativeEvaluatorOf(scorerOf('task_compliance')!, decisions, 100, KEY)?.roles).toEqual(
      scorerOf('task_compliance')!.roles,
    )
  })
})

describe('the run of a native evaluator (#1754)', () => {
  const BASE = { FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens' }

  it('posts the trace ids to the run route and reads the result', async () => {
    const seen: { url: string; method?: string; body: unknown }[] = []
    const send = (async (url: string, init: RequestInit) => {
      seen.push({ url, method: init.method, body: JSON.parse(String(init.body)) })
      return new Response(
        JSON.stringify({
          evaluator: 'e',
          total: 2,
          written: 2,
          skipped: 0,
          truncated: false,
          errors: [],
        }),
      )
    }) as typeof fetch
    const answer = await loopTraceJudges(BASE, send)!.run('ev 1', ['a', 'b'])
    expect(seen).toEqual([
      {
        url: 'http://127.0.0.1:1/v1/lens/evaluators/ev%201/run',
        method: 'POST',
        body: { traceIds: ['a', 'b'] },
      },
    ])
    expect(answer).toMatchObject({ total: 2, written: 2 })
  })

  it('reads a job when LoopTrace answers with one, and polls it with a GET', async () => {
    const seen: string[] = []
    const send = (async (url: string, init: RequestInit) => {
      seen.push(`${init.method} ${url}`)
      return new Response(JSON.stringify({ id: 'job-1', status: 'queued' }))
    }) as typeof fetch
    const looptrace = loopTraceJudges(BASE, send)!
    expect(await looptrace.run('ev', ['a'])).toEqual({ id: 'job-1', status: 'queued' })
    expect(await looptrace.runJob('job-1')).toMatchObject({ status: 'queued' })
    expect(seen[1]).toBe('GET http://127.0.0.1:1/v1/lens/evaluator-run-jobs/job-1')
  })

  it('throws LoopTraceRateLimited with Retry-After on a 429, and the status of another refusal', async () => {
    let status = 429
    const send = (async () =>
      new Response('{"error":{"code":"RATE_LIMITED"}}', {
        status,
        headers: { 'retry-after': '42' },
      })) as typeof fetch
    const looptrace = loopTraceJudges(BASE, send)!
    const limited = await looptrace.run('ev', ['a']).catch((e: unknown) => e)
    expect(limited).toBeInstanceOf(LoopTraceRateLimited)
    expect((limited as LoopTraceRateLimited).retryAfterMs).toBe(42_000)
    status = 503
    const refused = await looptrace.run('ev', ['a']).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(LoopTraceUnreached)
    expect(refused).not.toBeInstanceOf(LoopTraceRateLimited)
    expect((refused as LoopTraceUnreached).status).toBe(503)
  })

  it('reads Retry-After as seconds or a date, and waits a minute for one it cannot read', () => {
    const now = new Date('2026-12-29T14:00:00Z')
    expect(retryAfterMs('120', now)).toBe(120_000)
    expect(retryAfterMs('Tue, 29 Dec 2026 14:05:00 GMT', now)).toBe(300_000)
    expect(retryAfterMs(null, now)).toBe(DEFAULT_RETRY_AFTER_MS)
    expect(retryAfterMs('soon', now)).toBe(DEFAULT_RETRY_AFTER_MS)
  })
})

describe('the evaluations of a native evaluator (#1745)', () => {
  const env = {
    FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens',
    FACTORY_TRACE_TOKEN: 'loopscale_live_test',
  }
  const evaluation = (traceId: string) => ({
    traceId,
    spanId: 's',
    label: 'severely_wasteful',
    score: 0,
    explanation: 'looped',
    judgeModel: 'gpt-6-luna',
    promptHash: 'sha256:native',
    costUsd: 0.002,
    evaluatedAt: '2026-12-28T11:00:00.000Z',
  })
  const ask = {
    from: new Date('2026-12-21T12:00:00Z'),
    to: new Date('2026-12-28T12:00:00Z'),
    label: 'severely_wasteful',
  }

  it('asks for one label over the period with the console key, and follows every page', async () => {
    const urls: URL[] = []
    const auth: unknown[] = []
    const send = (async (url: string, init: RequestInit) => {
      urls.push(new URL(url))
      auth.push((init.headers as Record<string, string>).authorization)
      expect(init.method).toBe('GET')
      const second = urls.length === 1
      return new Response(
        JSON.stringify({
          evaluations: [evaluation(`t${urls.length}`)],
          nextCursor: second ? 'next' : null,
        }),
      )
    }) as typeof fetch
    const read = await loopTraceJudges(env, send)!.evaluations('ev-1', ask)
    expect(read.map((e) => e.traceId)).toEqual(['t1', 't2'])
    expect(urls[0]!.pathname).toBe('/v1/lens/evaluators/ev-1/evaluations')
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({
      from: ask.from.toISOString(),
      to: ask.to.toISOString(),
      label: 'severely_wasteful',
      limit: '500',
    })
    expect(urls[1]!.searchParams.get('cursor')).toBe('next')
    expect(auth).toEqual(['Bearer loopscale_live_test', 'Bearer loopscale_live_test'])
  })

  it('stops after a fixed number of pages', async () => {
    let calls = 0
    const send = (async () => {
      calls++
      return new Response(JSON.stringify({ evaluations: [], nextCursor: 'more' }))
    }) as typeof fetch
    await loopTraceJudges(env, send)!.evaluations('ev-1', ask)
    expect(calls).toBe(EVALUATIONS_PAGES)
  })

  it('is unreached on a refusal or an answer in another shape', async () => {
    const refused = (async () =>
      new Response('{"code":"NOT_FOUND"}', { status: 404 })) as unknown as typeof fetch
    await expect(loopTraceJudges(env, refused)!.evaluations('ev-1', ask)).rejects.toThrow(
      LoopTraceUnreached,
    )
    await expect(loopTraceJudges(env, refused)!.evaluations('ev-1', ask)).rejects.toThrow(
      /404 NOT_FOUND/,
    )
    const odd = (async () => new Response('{"items":[]}')) as unknown as typeof fetch
    await expect(loopTraceJudges(env, odd)!.evaluations('ev-1', ask)).rejects.toThrow(
      LoopTraceUnreached,
    )
  })
})

describe('the evaluators of past judges are found and stopped (#1885)', () => {
  const env = {
    FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens',
    FACTORY_TRACE_TOKEN: 'loopscale_live_test',
  }
  const listed = {
    id: 'ev-1',
    name: 'efficiency_native_594ebba4',
    kind: 'decisions',
    enabled: true,
    autoEnabled: true,
  }

  it('lists every evaluator with a GET and the console key', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const send = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ evaluators: [listed] }))
    }) as typeof fetch
    expect(await loopTraceJudges(env, send)!.listEvaluators()).toEqual([listed])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/lens/evaluators')
    expect(calls[0]!.init.method).toBe('GET')
    expect(calls[0]!.init.body).toBeUndefined()
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      'Bearer loopscale_live_test',
    )
  })

  it('stops one from running on its own with a PUT of autoEnabled false, and nothing else', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const send = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ ...listed, autoEnabled: false }))
    }) as typeof fetch
    const answer = await loopTraceJudges(env, send)!.stopAutoRun('ev-1')
    expect(answer.autoEnabled).toBe(false)
    expect(calls[0]!.url).toBe('http://127.0.0.1:1/v1/lens/evaluators/ev-1')
    expect(calls[0]!.init.method).toBe('PUT')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ autoEnabled: false })
    expect(calls[0]!.init.headers).toMatchObject({
      'content-type': 'application/json',
      authorization: 'Bearer loopscale_live_test',
    })
  })

  it('is unreached on a refusal or an answer in another shape', async () => {
    const refused = (async () =>
      new Response('{"code":"NOT_FOUND"}', { status: 404 })) as unknown as typeof fetch
    await expect(loopTraceJudges(env, refused)!.listEvaluators()).rejects.toThrow(
      LoopTraceUnreached,
    )
    await expect(loopTraceJudges(env, refused)!.stopAutoRun('ev-1')).rejects.toThrow(
      /404 NOT_FOUND/,
    )
    const odd = (async () => new Response('{"items":[]}')) as unknown as typeof fetch
    await expect(loopTraceJudges(env, odd)!.listEvaluators()).rejects.toThrow(LoopTraceUnreached)
  })
})

describe('the score series LoopTrace holds (#1893)', () => {
  const env = {
    FACTORY_TRACE_BASE_URL: 'http://127.0.0.1:1/v1/lens',
    FACTORY_TRACE_TOKEN: 'loopscale_live_test',
  }
  const point = {
    periodStart: '2026-12-29T00:00:00.000Z',
    name: 'efficiency_0a1b2c3d',
    sampleCount: 4,
    avgScore: 0.75,
    labels: { efficient: 3, significant_waste: 1 },
  }

  it('asks for the range with the console key and reads every point', async () => {
    const urls: URL[] = []
    const auth: unknown[] = []
    const send = (async (url: string, init: RequestInit) => {
      urls.push(new URL(url))
      auth.push((init.headers as Record<string, string>).authorization)
      expect(init.method).toBe('GET')
      return new Response(JSON.stringify({ range: '7d', scores: [point] }))
    }) as typeof fetch
    const read = await loopTraceJudges(env, send)!.scores('7d')
    expect(read).toEqual({ range: '7d', scores: [point] })
    expect(urls[0]!.pathname).toBe('/v1/lens/metrics/scores')
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ range: '7d' })
    expect(auth).toEqual(['Bearer loopscale_live_test'])
  })

  it('is unreached on a refusal or an answer in another shape', async () => {
    const refused = (async () =>
      new Response('{"code":"FORBIDDEN"}', { status: 403 })) as unknown as typeof fetch
    await expect(loopTraceJudges(env, refused)!.scores('7d')).rejects.toThrow(/403 FORBIDDEN/)
    const odd = (async () => new Response('{"series":[]}')) as unknown as typeof fetch
    await expect(loopTraceJudges(env, odd)!.scores('7d')).rejects.toThrow(LoopTraceUnreached)
  })
})
