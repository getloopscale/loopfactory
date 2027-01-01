import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentEvent,
  agentRun,
  improvementProposal,
  ingress,
  review,
  scorerCalibration,
  scorerCalibrationLabel,
  scorerCalibrationResult,
  scorerLooptraceCalibration,
  scorerLooptraceRun,
  scorerVerdict,
  stageEvent,
  task,
} from '../db/schema'
import type { NewIssue } from '../github/issues-api'
import { RECORDED_OPENAPI_FILE } from '../trace/contract'
import type { CalibrationAnswer, EvaluatorAnswer } from '../trace/evaluators'
import { decisionsEvaluatorBodySchema } from '../../test/looptrace-decisions-contract'
import { judgeEvaluatorName, loopTraceJudges, nativeEvaluatorName } from '../trace/evaluators'
import { spanIdOf, traceIdOf } from '../trace/spans'
import { annotationKey, truthKey, truthPayloadOf, type TruthInput } from '../trace/truth-store'
import { verdictPayloadOf } from '../trace/verdict-store'

import { scorePasses, type ScoringDeps } from './apply'
import { loopTraceStandings, nativeStandings } from './looptrace-store'
import { removeLabel, saveLabel } from './calibration-store'
import {
  ABSTENTION_BANDS,
  DECISIONS_JUDGE_MODEL,
  DECISIONS_URL,
  decisionsQuestion,
} from './decisions'
import { FAILURES_DUE } from './decide'
import { instructionsFingerprint, modelScorerJudges } from './judge'
import { recordOutcomeLabels } from './outcome-store'
import { scorerOf, type ScorerKey } from './scorers'

type Queued = {
  name: string
  input: { runId: number; verdict?: number; truth?: TruthInput; annotation?: { scorer: ScorerKey } }
  idempotencyKey: string
}
const queued: Queued[] = []
const enqueueInTransaction = vi.fn(async (_client: unknown, job: Queued) => {
  queued.push(job)
  return { jobId: String(queued.length) }
})
vi.mock('../factory/job-backend', () => ({ jobBackend: () => ({ enqueueInTransaction }) }))

/** The document the stub's answers are checked against: what LoopTrace develop-421be4b serves. */
const document = JSON.parse(
  readFileSync(join(__dirname, '../../test/recorded', RECORDED_OPENAPI_FILE), 'utf8'),
) as { components: { schemas: Record<string, { properties?: Record<string, unknown> }> } }

const NOW = new Date('2026-12-28T12:00:00Z')
const HOUR = 60 * 60_000
const FACTORY = 'getloopscale/loopfactory'
/** The evaluator of a scorer's judge as the tests run it: the model `judge-model` with the scorer's instructions. */
const evaluatorOf = (scorer: ScorerKey, judgeModel = 'judge-model') =>
  judgeEvaluatorName(scorer, {
    judgeModel,
    fingerprint: instructionsFingerprint(scorer, judgeModel),
  })
const EFFICIENCY = evaluatorOf('efficiency')
/** The LoopTrace the tests run on: the host of the stub's base, as `traceDestination` gives it (#1884). */
const here = () => new URL(process.env.FACTORY_TRACE_BASE_URL!).host

/** A calibration record as LoopTrace answers it, with every field of `CalibrationRecord`. */
function record(over: Partial<CalibrationAnswer & Record<string, unknown>> = {}) {
  return {
    id: 'cal-1',
    evaluatorId: 'ev-efficiency',
    evaluatorName: 'efficiency',
    createdAt: NOW.toISOString(),
    from: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString(),
    to: NOW.toISOString(),
    groundTruth: { source: 'span_evaluation', name: 'truth_efficiency' },
    mapping: { pass: ['efficient'], fail: ['severely_wasteful'] },
    judgeLabels: { pass: ['efficient'], fail: ['severely_wasteful'] },
    truthResolution: 'latest',
    judgeModel: null,
    promptHash: null,
    n: 40,
    abstained: 1,
    confusion: { truePass: 20, falsePass: 2, falseFail: 2, trueFail: 16 },
    agreement: 0.9,
    kappa: 0.8,
    kappaStandardError: 0.09,
    truePositiveRate: 0.9,
    falsePassRate: 0.11,
    abstentionRate: 1 / 41,
    excluded: { noGroundTruth: 0, ambiguous: 0, unmappedJudge: 0, unmappedGroundTruth: 0 },
    pairedBy: { sameSpan: 0, single: 36, latest: 5, worst: 0 },
    truncated: false,
    ...over,
  }
}

function evaluatorRecord(name: string, over: Record<string, unknown> = {}) {
  return {
    id: `ev-${name}`,
    createdAt: NOW.toISOString(),
    name,
    target: '',
    enabled: false,
    autoEnabled: false,
    sampling: 0,
    filter: [],
    kind: 'rule',
    config: { predicate: '' },
    ...over,
  }
}

/** The delete-only key, `FACTORY_TRACE_DELETE_TOKEN` (#1925). */
const DELETE_KEY = 'loopscale_live_delete'
type Seen = { method: string; path: string; auth: string | undefined; body: unknown }

let server: Server
let seen: Seen[]
/** What the stub answers a calibration with, or a status code for a refusal. */
let calibration: (name: string) => ReturnType<typeof record> | number
let evaluator: (name: string) => ReturnType<typeof evaluatorRecord>
/** The evaluators the stub holds by name, as LoopTrace does (#1885): POST upserts, GET lists, PUT changes one. */
let held: Map<string, ReturnType<typeof evaluatorRecord>>
/** What the stub answers a run with (#1754): a status code and its headers for a refusal. */
let runAnswer: (
  traceIds: string[],
) => Record<string, unknown> | { status: number; headers?: Record<string, string> }
/** What the stub answers the evaluations of an evaluator with, by label, or a status code for a refusal (#1745). */
let evaluations: (name: string, label: string) => Record<string, unknown>[] | number
/** The query of every evaluations request the stub saw. */
let evaluationAsks: { name: string; query: Record<string, string> }[]
/**
 * The human annotations the stub holds, by trace, span, name and annotator kind, as LoopTrace keeps them (#1890):
 * the label of each. A post writes one from its body; a delete reads its key from the query alone, as LoopTrace's
 * route does (`name` default `feedback`, `spanId`, `annotatorKind` default `HUMAN`), and ignores any body.
 */
let annotations: Map<string, string | undefined>
/** The query of every annotation delete the stub saw. */
let annotationDeletes: Record<string, string>[]
const annotationAt = (traceId: string, spanId: string | undefined, name: string, kind: string) =>
  [traceId, spanId ?? '', name, kind].join('|')

const read = (req: IncomingMessage) =>
  new Promise<string>((ok) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => ok(body))
  })

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

beforeEach(async () => {
  queued.length = 0
  enqueueInTransaction.mockClear()
  seen = []
  held = new Map()
  calibration = () => record()
  runAnswer = (traceIds) => ({
    evaluator: 'e',
    total: traceIds.length,
    written: traceIds.length,
    skipped: 0,
    truncated: false,
    errors: [],
  })
  evaluations = () => []
  evaluationAsks = []
  annotations = new Map()
  annotationDeletes = []
  evaluator = (name) =>
    name.includes('_native_')
      ? evaluatorRecord(name, { kind: 'decisions', enabled: true, autoEnabled: true })
      : evaluatorRecord(name)
  await getPool().query(
    'truncate table setting, scorer_looptrace_run, scorer_looptrace_calibration, scorer_calibration_result, scorer_calibration, scorer_calibration_label, scorer_backfill, improvement_proposal, scorer_verdict, failure_signature, agent_event, agent_run, review, stage_event, task, ingress restart identity cascade',
  )
  server = createServer((req, res) => {
    void read(req).then((raw) => {
      const url = new URL(req.url!, 'http://stub')
      const path = url.pathname
      const body = raw ? (JSON.parse(raw) as unknown) : undefined
      seen.push({ method: req.method!, path, auth: req.headers.authorization, body })
      res.setHeader('content-type', 'application/json')
      // The Console checks a key's scope by method (#1925): only the delete key deletes, and it does nothing else.
      const deleting = req.method === 'DELETE'
      const withDeleteKey = req.headers.authorization === `Bearer ${DELETE_KEY}`
      if (deleting !== withDeleteKey) {
        res.statusCode = 403
        res.end('{"code":"FORBIDDEN","message":"the key lacks the scope"}')
        return
      }
      if (req.method === 'POST' && path === '/v1/lens/evaluators') {
        const made = evaluator((body as { name: string }).name)
        held.set(made.name, made)
        res.end(JSON.stringify(made))
        return
      }
      if (req.method === 'GET' && path === '/v1/lens/evaluators') {
        res.end(JSON.stringify({ evaluators: [...held.values()] }))
        return
      }
      const updated = /^\/v1\/lens\/evaluators\/([^/]+)$/.exec(path)
      if (req.method === 'PUT' && updated) {
        const id = decodeURIComponent(updated[1]!)
        const found = [...held.values()].find((e) => e.id === id)
        if (!found) {
          res.statusCode = 404
          res.end('{"code":"NOT_FOUND","message":"no evaluator"}')
          return
        }
        const changed = { ...found, ...(body as Record<string, unknown>) }
        held.set(changed.name, changed)
        res.end(JSON.stringify(changed))
        return
      }
      if (req.method === 'POST' && path === '/v1/lens/traces') {
        res.end('{}')
        return
      }
      const annotated = /^\/v1\/lens\/traces\/([0-9a-f]+)\/annotations$/.exec(path)
      if (annotated && req.method === 'POST') {
        const a = body as { spanId?: string; name: string; annotatorKind?: string; label?: string }
        annotations.set(
          annotationAt(annotated[1]!, a.spanId, a.name, a.annotatorKind ?? 'HUMAN'),
          a.label,
        )
        res.end('{}')
        return
      }
      if (annotated && req.method === 'DELETE') {
        const q = url.searchParams
        annotationDeletes.push(Object.fromEntries(q))
        annotations.delete(
          annotationAt(
            annotated[1]!,
            q.get('spanId') ?? undefined,
            q.get('name') ?? 'feedback',
            q.get('annotatorKind') ?? 'HUMAN',
          ),
        )
        res.end('{"deleted":true}')
        return
      }
      if (req.method === 'POST' && /^\/v1\/lens\/evaluators\/[^/]+\/run$/.test(path)) {
        const answer = runAnswer((body as { traceIds: string[] }).traceIds)
        if (typeof answer.status === 'number') {
          res.statusCode = answer.status
          for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, String(v))
          res.end('{"code":"RATE_LIMITED","message":"slow down"}')
          return
        }
        res.end(JSON.stringify(answer))
        return
      }
      const listed = /^\/v1\/lens\/evaluators\/ev-([a-z0-9_-]+)\/evaluations$/.exec(path)
      if (req.method === 'GET' && listed) {
        const query = Object.fromEntries(new URL(req.url!, 'http://stub').searchParams)
        evaluationAsks.push({ name: listed[1]!, query })
        const answer = evaluations(listed[1]!, query.label ?? '')
        if (typeof answer === 'number') {
          res.statusCode = answer
          res.end('{"code":"UNAVAILABLE","message":"off"}')
          return
        }
        res.end(JSON.stringify({ evaluations: answer, nextCursor: null }))
        return
      }
      const calibrate = /^\/v1\/lens\/evaluators\/ev-([a-z0-9_-]+)\/calibrations$/.exec(path)
      if (req.method === 'POST' && calibrate) {
        const answer = calibration(calibrate[1]!)
        if (typeof answer === 'number') {
          res.statusCode = answer
          res.end('{"code":"CALIBRATION_UNAVAILABLE","message":"off"}')
          return
        }
        res.end(JSON.stringify({ ...answer, evaluatorName: calibrate[1] }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  process.env.FACTORY_TRACE_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/lens`
  process.env.FACTORY_TRACE_TOKEN = 'loopscale_live_test'
  process.env.FACTORY_TRACE_DELETE_TOKEN = DELETE_KEY
  process.env.FACTORY_LOOPTRACE_JUDGE_KEY_ENV = 'LOOPTRACE_JUDGE_KEY_DECISIONS'
})

afterEach(async () => {
  delete process.env.FACTORY_TRACE_BASE_URL
  delete process.env.FACTORY_TRACE_TOKEN
  delete process.env.FACTORY_TRACE_DELETE_TOKEN
  delete process.env.FACTORY_LOOPTRACE_JUDGE_KEY_ENV
  await new Promise((ok) => server.close(ok))
})

let seq = 0

async function aTask(issueNumber: number) {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `d-${issueNumber}-${Math.random()}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [row] = await getDb()
    .insert(task)
    .values({ ingressId: i!.id, repository: FACTORY, issueNumber, issueTitle: 't', stage: 'build' })
    .returning({ id: task.id })
  return row!.id
}

async function aPass(taskId: number, role: 'builder' | 'reviewer' | 'merger' = 'builder') {
  const from = ++seq
  const to = ++seq
  await getDb()
    .insert(agentEvent)
    .values([
      { taskId, role, attempt: 1, seq: from, kind: 'message', content: 'starting' },
      { taskId, role, attempt: 1, seq: to, kind: 'message', content: 'done' },
    ])
  const [run] = await getDb()
    .insert(agentRun)
    .values({
      taskId,
      role,
      harness: 'claude-code',
      attempt: 1,
      durationMs: 1000,
      ok: true,
      eventFrom: from,
      eventTo: to,
      at: new Date(NOW.getTime() - HOUR),
    })
    .returning({ id: agentRun.id })
  return run!.id
}

/** Failed efficiency verdicts of the merger by the judge as it is now, enough to be due. */
async function failures(n = FAILURES_DUE, judgeModel = 'judge-model') {
  const taskId = await aTask(100 + Math.floor(Math.random() * 1e6))
  for (let i = 0; i < n; i++) {
    const runId = await aPass(taskId, 'merger')
    await getDb()
      .insert(scorerVerdict)
      .values({
        runId,
        taskId,
        scorer: 'efficiency',
        role: 'merger',
        outcome: 'judged',
        label: 'severely_wasteful',
        score: 0,
        judged: true,
        failed: true,
        reason: `looped ${i}`,
        cause: 'no stop rule',
        judgeModel,
        fingerprint: instructionsFingerprint('efficiency', judgeModel),
        createdAt: new Date(NOW.getTime() - HOUR),
      })
  }
}

/** The factory's own calibration of efficiency (#1235), passed: a person failed a pass and the judge failed it. */
async function calibrated(judgeModel = 'judge-model') {
  const [run] = await getDb()
    .insert(scorerCalibration)
    .values({
      scorer: 'efficiency',
      judgeModel,
      fingerprint: instructionsFingerprint('efficiency', judgeModel),
      requestedBy: 'owner',
      doneAt: NOW,
    })
    .returning({ id: scorerCalibration.id })
  const passId = await aPass(await aTask(9_999), 'merger')
  await getDb().insert(scorerCalibrationResult).values({
    calibrationId: run!.id,
    runId: passId,
    role: 'merger',
    humanLabel: 'severely_wasteful',
    outcome: 'judged',
    judgeLabel: 'severely_wasteful',
    judgedAt: NOW,
  })
}

class Fake {
  opened: { repository: string; issue: NewIssue }[] = []
  at = NOW
  answer: (scorer: ScorerKey) => string = () => '{"label":"efficient","reason":"fine"}'
  deps(over: Partial<ScoringDeps> = {}): ScoringDeps {
    return {
      db: getDb(),
      now: () => this.at,
      rate: () => 0,
      modelOf: () => 'judge-model',
      repository: FACTORY,
      judge: () => async () => ({ response: this.answer('efficiency'), cost: 0.01 }),
      readIssue: async () => ({ title: 'The title', body: 'The body' }),
      issueState: async () => 'open',
      ensureLabels: async () => {},
      openIssue: async (r, issue) => {
        this.opened.push({ repository: r, issue })
        return { number: 70 + this.opened.length, url: 'u' }
      },
      looptrace: loopTraceJudges(process.env),
      ...over,
    }
  }
}

const rows = () =>
  getDb().select().from(scorerLooptraceCalibration).orderBy(scorerLooptraceCalibration.id)
const proposals = () => getDb().select().from(improvementProposal).orderBy(improvementProposal.id)
/** Every run request the stub received (#1754), and the run rows the factory keeps. */
const runRequests = () =>
  seen.filter((s) => s.method === 'POST' && /^\/v1\/lens\/evaluators\/[^/]+\/run$/.test(s.path))
const runRows = () => getDb().select().from(scorerLooptraceRun)
/** A pass of efficiency's and task_compliance's roles with an outcome truth of each, so a run would have work. */
async function truthPass() {
  const runId = await aPass(await aTask(17_540), 'builder')
  for (const [scorer, label] of [
    ['efficiency', 'efficient'],
    ['task_compliance', 'fully_compliant'],
  ] as const) {
    await getDb()
      .insert(scorerCalibrationLabel)
      .values({ runId, scorer, label, labelledBy: 'outcome', source: 'outcome', labelledAt: NOW })
  }
  return runId
}

describe('verdicts reach LoopTrace (#1670)', () => {
  it('queues one span per verdict, once, and sends a judge that could not tell as abstain', async () => {
    const taskId = await aTask(1)
    const passes = [await aPass(taskId), await aPass(taskId)]
    // No scorer judges a reviewer since verbosity retired (#1947): its pass gets no verdict, so queues no span.
    const reviewerPass = await aPass(taskId, 'reviewer')
    const fake = new Fake()
    fake.answer = () => '{"label":"insufficient_evidence","reason":"cut"}'
    const deps = fake.deps({ rate: () => 100 })
    await scorePasses(deps, 'trial')
    const verdicts = await getDb().select().from(scorerVerdict).orderBy(scorerVerdict.id)
    expect(verdicts.length).toBeGreaterThan(0)
    expect(queued).toEqual(
      verdicts.map((v) => ({
        name: 'export-trace',
        input: { runId: v.runId, verdict: v.id },
        idempotencyKey: `verdict-${v.id}`,
      })),
    )
    expect(new Set(verdicts.map((v) => v.runId))).toEqual(new Set(passes))
    expect(verdicts.some((v) => v.runId === reviewerPass)).toBe(false)
    // A second pass judges nothing new, so it queues nothing.
    await scorePasses(deps, 'trial')
    expect(queued).toHaveLength(verdicts.length)

    const payload = await verdictPayloadOf(getDb(), verdicts[0]!.id)
    const span = payload!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!
    const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))
    expect(attrs[`eval.${evaluatorOf(verdicts[0]!.scorer as ScorerKey)}.label`]).toBe('abstain')
    expect(attrs).not.toHaveProperty(`eval.${verdicts[0]!.scorer}.label`)
  })

  it('sends each verdict under the evaluator of the judge that gave it, and none of a judge it cannot tell (#1706)', async () => {
    const taskId = await aTask(1)
    const verdictOf = async (judgeModel: string, fingerprint: string | null) => {
      const [row] = await getDb()
        .insert(scorerVerdict)
        .values({
          runId: await aPass(taskId),
          taskId,
          scorer: 'efficiency',
          role: 'builder',
          outcome: 'judged',
          label: 'efficient',
          score: 1,
          judged: true,
          failed: false,
          reason: 'fine',
          judgeModel,
          fingerprint,
        })
        .returning({ id: scorerVerdict.id })
      return row!.id
    }
    const labelsOf = async (id: number) => {
      const payload = await verdictPayloadOf(getDb(), id)
      const span = payload!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!
      return span.attributes.map((a) => a.key).filter((key) => key.endsWith('.label'))
    }
    const fingerprint = instructionsFingerprint('efficiency', 'judge-model')
    expect(await labelsOf(await verdictOf('judge-model', fingerprint))).toEqual([
      `eval.${EFFICIENCY}.label`,
    ])
    expect(await labelsOf(await verdictOf('another-model', fingerprint))).toEqual([
      `eval.${evaluatorOf('efficiency', 'another-model')}.label`,
    ])
    // A verdict kept before its judge's instructions were: no evaluator is that judge's.
    expect(await verdictPayloadOf(getDb(), await verdictOf('judge-model', null))).toBeUndefined()
  })

  it('queues nothing when LoopTrace is not configured', async () => {
    delete process.env.FACTORY_TRACE_BASE_URL
    await aPass(await aTask(1))
    const fake = new Fake()
    await scorePasses(fake.deps({ rate: () => 100, looptrace: undefined }), 'trial')
    expect((await getDb().select().from(scorerVerdict)).length).toBeGreaterThan(0)
    expect(queued).toEqual([])
  })
})

describe("outcome labels reach LoopTrace as each scorer's truth (#1706)", () => {
  /** A released task approved in its first review round, with one builder pass and nothing sent back. */
  async function aReleasedTask(issueNumber: number) {
    const taskId = await aTask(issueNumber)
    await getDb().update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
    await getDb().insert(review).values({
      taskId,
      round: 1,
      sha: 'abc',
      reviewer: 'reviewer',
      verdict: 'approve',
      summary: 'ok',
      findings: [],
    })
    return { taskId, runId: await aPass(taskId) }
  }
  const truthOf = (runId: number, label: string, at: Date) => ({
    name: 'export-trace',
    input: { runId, truth: { scorer: 'task_compliance', label, at: at.toISOString() } },
    idempotencyKey: truthKey({ runId, scorer: 'task_compliance', label, at }),
  })
  const labels = () => getDb().select().from(scorerCalibrationLabel)

  it('queues one truth span for each label it writes, changes or withdraws, and none for one unchanged', async () => {
    const { taskId, runId } = await aReleasedTask(1)
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(1)
    expect(queued).toEqual([truthOf(runId, 'fully_compliant', NOW)])
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(0)
    expect(queued).toHaveLength(1)

    // The send-back stands: the label turns to a fail, a new span with a new time.
    const sentAt = new Date(NOW.getTime() - HOUR / 2)
    await getDb()
      .insert(stageEvent)
      .values({
        taskId,
        stage: 'intake',
        detail: { decision: 'request_changes', note: 'the acceptance is not met' },
        at: sentAt,
      })
    const changed = new Date(NOW.getTime() + HOUR)
    expect(await recordOutcomeLabels(getDb(), changed)).toBe(1)
    expect(queued.at(-1)).toEqual(truthOf(runId, 'non_compliant', changed))

    // The outcome no longer says anything: the truth is withdrawn as unsettled.
    await getDb().delete(stageEvent).where(eq(stageEvent.taskId, taskId))
    await getDb().update(task).set({ stage: 'review' }).where(eq(task.id, taskId))
    const withdrawn = new Date(NOW.getTime() + 2 * HOUR)
    expect(await recordOutcomeLabels(getDb(), withdrawn)).toBe(1)
    expect(await labels()).toEqual([])
    expect(queued.at(-1)).toEqual(truthOf(runId, 'unsettled', withdrawn))
    expect(queued).toHaveLength(3)

    const payload = await truthPayloadOf(getDb(), queued[1]!.input.runId, queued[1]!.input.truth!)
    const span = payload!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!
    const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))
    expect(attrs).toMatchObject({
      'eval.truth_task_compliance.label': 'non_compliant',
      'eval.truth_task_compliance.score': 0,
    })

    // The job sends each write as it was queued, the newest last, on the pass's trace.
    const job = (await import('../jobs/export-trace')).default
    for (const q of queued) {
      await job.handler({
        input: q.input,
        inputs: [q.input],
        traceId: 't',
        attempt: 1,
        signal: new AbortController().signal,
        extendLease: async () => {},
        queue: undefined as never,
      } as never)
    }
    const sent = seen.filter((s) => s.path === '/v1/lens/traces')
    expect(
      sent.map(
        (s) =>
          JSON.stringify(s.body).match(
            /"eval\.truth_task_compliance\.label","value":\{"stringValue":"([a-z_]+)"/,
          )?.[1],
      ),
    ).toEqual(['fully_compliant', 'non_compliant', 'unsettled'])
  })

  it("writes no label and queues nothing when the queue refuses, and nothing over a person's label", async () => {
    const { runId } = await aReleasedTask(1)
    await expect(
      recordOutcomeLabels(getDb(), NOW, {
        enqueue: async () => {
          throw new Error('the queue is down')
        },
      }),
    ).rejects.toThrow('the queue is down')
    expect(await labels()).toEqual([])

    await saveLabel(getDb(), { runId, scorer: 'task_compliance', label: 'partial', by: 'owner' })
    // The person's label queues its own annotation (#1890); the outcome queues no truth over it.
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(0)
    expect(queued.filter((q) => q.input.truth)).toEqual([])
    expect(queued.map((q) => q.input.annotation?.scorer)).toEqual(['task_compliance'])
  })

  it('queues nothing when LoopTrace is not configured, and still keeps the label', async () => {
    delete process.env.FACTORY_TRACE_BASE_URL
    await aReleasedTask(1)
    expect(await recordOutcomeLabels(getDb(), NOW)).toBe(1)
    expect(await labels()).toHaveLength(1)
    expect(queued).toEqual([])
  })

  it('sends no truth for rework, and asks LoopTrace about no evaluator of it, since no model judges it (#1947)', async () => {
    await aReleasedTask(1)
    await recordOutcomeLabels(getDb(), NOW)
    expect(queued.map((q) => q.input.truth?.scorer)).toEqual(['task_compliance'])
    await scorePasses(new Fake().deps(), 'trial')
    const askedFor = (scorer: ScorerKey) =>
      seen.find((s) => s.path === `/v1/lens/evaluators/ev-${evaluatorOf(scorer)}/calibrations`)
        ?.body
    expect(askedFor('rework')).toBeUndefined()
    expect(seen.some((s) => s.path.includes('rework_') || s.path.includes('verbosity_'))).toBe(
      false,
    )
    expect(askedFor('task_compliance')).toMatchObject({
      groundTruth: { source: 'span_evaluation', name: 'truth_task_compliance' },
    })
  })
})

describe("a person's label reaches LoopTrace as a human annotation (#1890)", () => {
  const annotationJob = (runId: number, at: Date) => ({
    name: 'export-trace',
    input: { runId, annotation: { scorer: 'task_compliance' } },
    idempotencyKey: annotationKey(runId, 'task_compliance', at),
  })
  /** Runs each queued job as the queue would, in the order queued. */
  async function runJobs(jobs: Queued[]) {
    const job = (await import('../jobs/export-trace')).default
    for (const q of jobs) {
      await job.handler({
        input: q.input,
        inputs: [q.input],
        traceId: 't',
        attempt: 1,
        signal: new AbortController().signal,
        extendLease: async () => {},
        queue: undefined as never,
      } as never)
    }
  }
  const annotationCalls = () => seen.filter((s) => s.path.endsWith('/annotations'))

  it('saving a label queues one export that posts it; removing it queues one that deletes it', async () => {
    const runId = await aPass(await aTask(1))
    await saveLabel(getDb(), {
      runId,
      scorer: 'task_compliance',
      label: 'partial',
      by: 'owner',
      now: NOW,
    })
    expect(queued).toEqual([annotationJob(runId, NOW)])
    await runJobs(queued)
    const key = {
      spanId: spanIdOf(runId, 'root'),
      name: 'truth_task_compliance',
      annotatorKind: 'HUMAN',
    }
    expect(annotationCalls()).toEqual([
      {
        method: 'POST',
        path: `/v1/lens/traces/${traceIdOf(runId)}/annotations`,
        auth: 'Bearer loopscale_live_test',
        body: { ...key, label: 'partial' },
      },
    ])
    const held = annotationAt(traceIdOf(runId), key.spanId, key.name, key.annotatorKind)
    expect([...annotations]).toEqual([[held, 'partial']])

    const removed = new Date(NOW.getTime() + HOUR)
    await removeLabel(getDb(), runId, 'task_compliance', { now: removed })
    expect(queued).toEqual([annotationJob(runId, NOW), annotationJob(runId, removed)])
    await runJobs(queued.slice(1))
    expect(annotationCalls().at(-1)).toEqual({
      method: 'DELETE',
      path: `/v1/lens/traces/${traceIdOf(runId)}/annotations`,
      auth: `Bearer ${DELETE_KEY}`,
      body: undefined,
    })
    expect(annotationCalls()).toHaveLength(2)
    // LoopTrace reads the delete's key from the query: the label on the root span is gone.
    expect(annotationDeletes).toEqual([key])
    expect([...annotations]).toEqual([])
  })

  it('the stub, as LoopTrace, deletes truth_<scorer> on the root span only when its whole key is in the query', async () => {
    const runId = await aPass(await aTask(1))
    const key = {
      spanId: spanIdOf(runId, 'root'),
      name: 'truth_task_compliance',
      annotatorKind: 'HUMAN',
    }
    const at = `${process.env.FACTORY_TRACE_BASE_URL}/traces/${traceIdOf(runId)}/annotations`
    const post = () =>
      fetch(at, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...key, label: 'partial' }),
      })
    const deleteKey = { authorization: `Bearer ${DELETE_KEY}` }
    const held = () =>
      annotations.has(annotationAt(traceIdOf(runId), key.spanId, key.name, 'HUMAN'))
    await post()
    // The key in a body is ignored: the route deletes the trace's `feedback` annotation, and answers 200.
    const inBody = await fetch(at, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...deleteKey },
      body: JSON.stringify(key),
    })
    expect(inBody.status).toBe(200)
    expect(held()).toBe(true)
    for (const missing of ['name', 'spanId'] as const) {
      const partial = new URLSearchParams(key)
      partial.delete(missing)
      await fetch(`${at}?${partial}`, { method: 'DELETE', headers: deleteKey })
      expect(held()).toBe(true)
    }
    await fetch(`${at}?${new URLSearchParams({ ...key, annotatorKind: 'LLM' })}`, {
      method: 'DELETE',
      headers: deleteKey,
    })
    expect(held()).toBe(true)
    await fetch(`${at}?${new URLSearchParams(key)}`, { method: 'DELETE', headers: deleteKey })
    expect(held()).toBe(false)
  })

  it('removing a pass with no label of a person, an outcome label among them, queues nothing', async () => {
    const runId = await aPass(await aTask(1))
    await removeLabel(getDb(), runId, 'task_compliance')
    await getDb().insert(scorerCalibrationLabel).values({
      runId,
      scorer: 'task_compliance',
      label: 'fully_compliant',
      labelledBy: 'outcome',
      source: 'outcome',
    })
    await removeLabel(getDb(), runId, 'task_compliance')
    expect(queued).toEqual([])
  })

  it('a job sends the label the pass holds when it runs, so an older job never puts back a removed one', async () => {
    const runId = await aPass(await aTask(1))
    await saveLabel(getDb(), { runId, scorer: 'task_compliance', label: 'partial', by: 'owner' })
    await removeLabel(getDb(), runId, 'task_compliance')
    await runJobs(queued)
    expect(annotationCalls().map((s) => s.method)).toEqual(['DELETE', 'DELETE'])
  })

  it('queues nothing without LoopTrace, and stores no label when the queue refuses', async () => {
    const runId = await aPass(await aTask(1))
    await expect(
      saveLabel(
        getDb(),
        { runId, scorer: 'task_compliance', label: 'partial', by: 'owner' },
        {
          enqueue: async () => {
            throw new Error('the queue is down')
          },
        },
      ),
    ).rejects.toThrow('the queue is down')
    expect(await getDb().select().from(scorerCalibrationLabel)).toEqual([])

    delete process.env.FACTORY_TRACE_BASE_URL
    await saveLabel(getDb(), { runId, scorer: 'task_compliance', label: 'partial', by: 'owner' })
    await removeLabel(getDb(), runId, 'task_compliance')
    expect(queued).toEqual([])
  })
})

describe('only a judge LoopTrace calibrates against its own truth files in auto (#1670, #1706)', () => {
  beforeEach(async () => {
    await calibrated()
    await failures()
  })

  it("files for a scorer within every limit, and asks LoopTrace for the scorer's own truth", async () => {
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toHaveLength(1)
    const created = seen.find((s) => s.path === '/v1/lens/evaluators' && s.method === 'POST')
    expect(created?.auth).toBe('Bearer loopscale_live_test')
    expect(created?.body).toEqual({
      name: EFFICIENCY,
      kind: 'rule',
      config: { predicate: '' },
      target: '',
      enabled: false,
      autoEnabled: false,
      sampling: 0,
    })
    const asked = seen.find((s) => s.path === `/v1/lens/evaluators/ev-${EFFICIENCY}/calibrations`)
    expect(asked?.body).toEqual({
      from: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString(),
      to: NOW.toISOString(),
      groundTruth: { source: 'span_evaluation', name: 'truth_efficiency' },
      mapping: {
        pass: ['efficient', 'minor_waste'],
        fail: ['significant_waste', 'severely_wasteful'],
      },
      judgeLabels: {
        pass: ['efficient', 'minor_waste'],
        fail: ['significant_waste', 'severely_wasteful'],
      },
      truthResolution: 'latest',
    })
    const [row] = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(row).toMatchObject({
      outcome: 'answered',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      looptraceId: 'cal-1',
      evaluatorId: `ev-${EFFICIENCY}`,
      evaluatorName: EFFICIENCY,
      n: 40,
      agreement: 0.9,
      kappa: 0.8,
      falsePassRate: 0.11,
    })
  })

  it('files nothing for a scorer above the false pass limit, though its own calibration passed', async () => {
    calibration = () => record({ falsePassRate: 0.5 })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toEqual([])
    expect((await proposals())[0]).toMatchObject({ mode: 'trial', issueNumber: null })
  })

  it('files nothing for a calibration LoopTrace ran for another prompt', async () => {
    calibration = () => record({ promptHash: 'sha256:another-prompt' })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toEqual([])
  })

  it('files nothing when the LoopTrace evaluator runs on its own, since its verdicts are not the judge’s', async () => {
    await truthPass()
    evaluator = (name) => evaluatorRecord(name, { autoEnabled: true })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toEqual([])
    const [row] = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(row).toMatchObject({ outcome: 'refused' })
    expect(row!.reason).toContain('autoEnabled')
    // An exported evaluator, refused or not, is never run (#1754).
    expect(runRequests()).toEqual([])
    expect(await runRows()).toEqual([])
  })

  it("falls back to the factory's own calibration when LoopTrace is unreached, and records why", async () => {
    calibration = () => 503
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toHaveLength(1)
    const [row] = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(row).toMatchObject({ outcome: 'unreached', n: null, kappa: null })
    expect(row!.reason).toContain('503')
  })

  it('keeps the last answer LoopTrace gave the judge when it is unreached later', async () => {
    calibration = () => record({ falsePassRate: 0.5 })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    calibration = () => 503
    fake.at = new Date(NOW.getTime() + 2 * HOUR)
    await getDb().delete(improvementProposal)
    await scorePasses(fake.deps(), 'auto')
    expect((await rows()).filter((r) => r.scorer === 'efficiency').map((r) => r.outcome)).toEqual([
      'answered',
      'unreached',
    ])
    expect(fake.opened).toEqual([])
  })

  it('asks LoopTrace about a scorer at most once an hour', async () => {
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    fake.at = new Date(NOW.getTime() + 10 * 60_000)
    await scorePasses(fake.deps(), 'trial')
    const asked = seen.filter((s) => s.path.endsWith('/calibrations'))
    expect(asked.filter((s) => s.path.includes(`ev-${EFFICIENCY}/`))).toHaveLength(1)
  })

  it("reads every verdict of the current judge in the window, even on passes older than another judge's (#1706)", async () => {
    // The current judge backfilled older passes; another model judged a newer one.
    const taskId = await aTask(2)
    const newer = await aPass(taskId)
    await getDb()
      .update(agentRun)
      .set({ at: new Date(NOW.getTime() - 10 * 60_000) })
      .where(eq(agentRun.id, newer))
    await getDb()
      .insert(scorerVerdict)
      .values({
        runId: newer,
        taskId,
        scorer: 'efficiency',
        role: 'builder',
        outcome: 'judged',
        label: 'efficient',
        score: 1,
        judged: true,
        failed: false,
        reason: 'fine',
        judgeModel: 'another-model',
        fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
      })
    await scorePasses(new Fake().deps(), 'trial')
    const asked = seen.find((s) => s.path === `/v1/lens/evaluators/ev-${EFFICIENCY}/calibrations`)
    expect(asked?.body).toMatchObject({
      from: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString(),
      to: NOW.toISOString(),
    })
  })

  it("files nothing on an answer LoopTrace gave about the scorer's shared evaluator, before each judge had its own (#1706)", async () => {
    // Every figure within the limits, for this judge, but asked of the evaluator every judge of the scorer shared.
    await getDb()
      .insert(scorerLooptraceCalibration)
      .values({
        scorer: 'efficiency',
        judgeModel: 'judge-model',
        fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
        outcome: 'answered',
        reason: '',
        fromAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
        toAt: NOW,
        evaluatorId: 'ev-efficiency',
        destination: here(),
        looptraceId: 'cal-0',
        n: 40,
        abstained: 1,
        agreement: 0.9,
        kappa: 0.8,
        falsePassRate: 0.11,
        abstentionRate: 1 / 41,
        truncated: false,
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
      })
    calibration = () => 503
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toEqual([])
    // The judge's own evaluator is asked at once, though the shared one was asked ten minutes ago.
    const efficiency = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(efficiency.map((r) => [r.outcome, r.evaluatorName])).toEqual([
      ['answered', null],
      ['unreached', EFFICIENCY],
    ])
  })

  it('refuses an evaluator LoopTrace answers under another name', async () => {
    await truthPass()
    evaluator = () => evaluatorRecord('efficiency')
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toEqual([])
    const [row] = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(row).toMatchObject({ outcome: 'refused', evaluatorName: EFFICIENCY })
    expect(row!.reason).toContain('efficiency')
    expect(runRequests()).toEqual([])
    expect(await runRows()).toEqual([])
  })

  it('asks no run for the exported evaluator it accepts, with passes that hold a truth (#1754)', async () => {
    await truthPass()
    const fake = new Fake()
    await scorePasses(fake.deps(), 'trial')
    expect((await rows()).filter((r) => r.scorer === 'efficiency')[0]).toMatchObject({
      outcome: 'answered',
      evaluatorName: EFFICIENCY,
    })
    expect(runRequests()).toEqual([])
    expect(await runRows()).toEqual([])
  })
})

describe('LoopTrace runs each Decisions judge by itself too, side by side, and files nothing from it (#1744)', () => {
  const judge = {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  }
  const EXPORTED = judgeEvaluatorName('efficiency', judge)
  const NATIVE = nativeEvaluatorName('efficiency', judge)
  const COMPLIANCE_NATIVE = nativeEvaluatorName('task_compliance', {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('task_compliance', DECISIONS_JUDGE_MODEL),
  })
  const onDecisions = (fake: Fake, over: Partial<ScoringDeps> = {}) =>
    fake.deps({
      modelOf: (scorer) =>
        scorer === 'efficiency' || scorer === 'task_compliance'
          ? DECISIONS_JUDGE_MODEL
          : 'judge-model',
      ...over,
    })
  const upserts = (name: string) =>
    seen.filter(
      (s) =>
        s.method === 'POST' &&
        s.path === '/v1/lens/evaluators' &&
        (s.body as { name: string }).name === name,
    )
  /** LoopTrace's own judge calls a model, and names it and its prompt in the calibration. */
  const nativeRecord = (over: Parameters<typeof record>[0] = {}) =>
    record({ judgeModel: 'gpt-6-luna', promptHash: 'sha256:native', ...over })

  it("upserts the native evaluator with the scorer's labels, band, role filter and sample, and the same body on the next pass", async () => {
    const fake = new Fake()
    await scorePasses(
      onDecisions(fake, { rate: (scorer) => (scorer === 'efficiency' ? 30 : 0) }),
      'trial',
    )
    const [first] = upserts(NATIVE)
    expect(first?.auth).toBe('Bearer loopscale_live_test')
    const question = decisionsQuestion(scorerOf('efficiency')!)
    expect(first?.body).toEqual({
      name: NATIVE,
      kind: 'decisions',
      config: {
        instructions: question.instructions,
        choices: question.choices,
        passChoices: ['efficient', 'minor_waste'],
        abstainBand: {
          min: ABSTENTION_BANDS.efficiency!.from,
          max: ABSTENTION_BANDS.efficiency!.to,
        },
        apiKeyEnv: 'LOOPTRACE_JUDGE_KEY_DECISIONS',
      },
      target: '',
      enabled: true,
      autoEnabled: true,
      sampling: 0.3,
      filter: [{ column: 'name', op: 'anyOf', value: ['builder pass', 'merger pass'] }],
    })
    // What reached the stub is what LoopTrace accepts, not only what the factory means to send.
    expect(decisionsEvaluatorBodySchema.safeParse(first?.body).error?.issues ?? []).toEqual([])
    // The exported evaluator is still the rule that holds the factory's verdicts.
    expect(upserts(EXPORTED)[0]?.body).toMatchObject({ kind: 'rule', enabled: false })
    expect(upserts(COMPLIANCE_NATIVE)[0]?.body).toMatchObject({
      sampling: 0,
      filter: [{ column: 'name', op: 'anyOf', value: ['builder pass'] }],
    })
    expect(
      decisionsEvaluatorBodySchema.safeParse(upserts(COMPLIANCE_NATIVE)[0]?.body).success,
    ).toBe(true)
    // No evaluator at all for a scorer no model judges (#1947).
    expect(
      seen.some(
        (s) =>
          s.method === 'POST' &&
          s.path === '/v1/lens/evaluators' &&
          (s.body as { name: string }).name.startsWith('rework_'),
      ),
    ).toBe(false)

    fake.at = new Date(NOW.getTime() + 2 * HOUR)
    await scorePasses(
      onDecisions(fake, { rate: (scorer) => (scorer === 'efficiency' ? 30 : 0) }),
      'trial',
    )
    const bodies = upserts(NATIVE).map((s) => JSON.stringify(s.body))
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toBe(bodies[0])
  })

  it('creates no native evaluator, and asks only the exported one, when no key variable is configured', async () => {
    await truthPass()
    delete process.env.FACTORY_LOOPTRACE_JUDGE_KEY_ENV
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'trial')
    expect(upserts(NATIVE)).toEqual([])
    expect(upserts(COMPLIANCE_NATIVE)).toEqual([])
    expect(upserts(EXPORTED)).toHaveLength(1)
    expect(
      (await rows()).filter((r) => r.scorer === 'efficiency').map((r) => r.evaluatorName),
    ).toEqual([EXPORTED])
    // Nor any run over the passes that hold a truth (#1754).
    expect(runRequests()).toEqual([])
    expect(await runRows()).toEqual([])
  })

  it('asks no run for a native evaluator it refuses, though passes hold a truth (#1754)', async () => {
    await truthPass()
    evaluator = (name) =>
      name.includes('_native_')
        ? evaluatorRecord(name, { kind: 'rule', enabled: true, autoEnabled: true })
        : evaluatorRecord(name)
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'trial')
    expect((await rows()).filter((r) => r.evaluatorName === NATIVE).map((r) => r.outcome)).toEqual([
      'refused',
    ])
    expect(runRequests()).toEqual([])
    expect(await runRows()).toEqual([])

    // Not on a later pass either, and none for the exported evaluator, which is accepted.
    fake.at = new Date(NOW.getTime() + 2 * HOUR)
    await scorePasses(onDecisions(fake), 'trial')
    expect(runRequests()).toEqual([])
  })

  it("stores the calibration of the native evaluator under its own name and never in place of the exported one's", async () => {
    calibration = (name) =>
      name === NATIVE ? nativeRecord({ id: 'cal-native', kappa: 0.55 }) : record()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'trial')
    const efficiency = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(efficiency.map((r) => [r.evaluatorName, r.outcome, r.looptraceId])).toEqual([
      [EXPORTED, 'answered', 'cal-1'],
      [NATIVE, 'answered', 'cal-native'],
    ])
    expect(efficiency[1]).toMatchObject({
      judgeModel: DECISIONS_JUDGE_MODEL,
      fingerprint: judge.fingerprint,
      evaluatorId: `ev-${NATIVE}`,
      judgeModelSeen: 'gpt-6-luna',
      kappa: 0.55,
    })
    // Asked with the same request as the exported one, so the two read side by side.
    const ask = (name: string) =>
      seen.find((s) => s.path === `/v1/lens/evaluators/ev-${name}/calibrations`)?.body
    expect(ask(NATIVE)).toEqual(ask(EXPORTED))

    // Within the hour neither is asked again; a newer native answer never replaces the exported one.
    fake.at = new Date(NOW.getTime() + 10 * 60_000)
    await scorePasses(onDecisions(fake), 'trial')
    expect(
      seen.filter((s) => s.path.endsWith('/calibrations') && s.path.includes(NATIVE)),
    ).toHaveLength(1)
    calibration = (name) => (name === NATIVE ? nativeRecord({ id: 'cal-native-2' }) : 503)
    fake.at = new Date(NOW.getTime() + 2 * HOUR)
    await scorePasses(onDecisions(fake), 'trial')
    const later = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(later.slice(2).map((r) => [r.evaluatorName, r.outcome])).toEqual([
      [EXPORTED, 'unreached'],
      [NATIVE, 'answered'],
    ])
    const current = (scorer: ScorerKey) => {
      const judgeModel =
        scorer === 'efficiency' || scorer === 'task_compliance'
          ? DECISIONS_JUDGE_MODEL
          : 'judge-model'
      return { judgeModel, fingerprint: instructionsFingerprint(scorer, judgeModel) }
    }
    const exported = (await loopTraceStandings(getDb(), current, here())).get('efficiency')!
    expect([exported.deciding.evaluatorName, exported.deciding.looptraceId]).toEqual([
      EXPORTED,
      'cal-1',
    ])
    expect([exported.newest.evaluatorName, exported.newest.outcome]).toEqual([
      EXPORTED,
      'unreached',
    ])
    const native = (await nativeStandings(getDb(), current, here())).get('efficiency')!
    expect([native.deciding.evaluatorName, native.deciding.looptraceId]).toEqual([
      NATIVE,
      'cal-native-2',
    ])
  })

  it('files no proposal from a native verdict in auto: the exported calibration alone decides, as today', async () => {
    await calibrated(DECISIONS_JUDGE_MODEL)
    await failures(FAILURES_DUE, DECISIONS_JUDGE_MODEL)
    // The native judge is calibrated, the exported one above the limit: nothing files.
    calibration = (name) => (name === NATIVE ? nativeRecord() : record({ falsePassRate: 0.5 }))
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(fake.opened).toEqual([])
    expect((await proposals()).map((p) => [p.mode, p.issueNumber])).toEqual([['trial', null]])
  })

  it('lets the factory judge file exactly as today in auto, whatever the native calibration says', async () => {
    await calibrated(DECISIONS_JUDGE_MODEL)
    await failures(FAILURES_DUE, DECISIONS_JUDGE_MODEL)
    // The exported judge calibrated, the native one far off: the factory's judge files exactly as it did.
    calibration = (name) =>
      name === NATIVE
        ? nativeRecord({ falsePassRate: 0.9, kappa: 0, abstentionRate: 0.5 })
        : record()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(fake.opened).toHaveLength(1)
    const verdicts = await getDb().select().from(scorerVerdict)
    // Every verdict is the factory's own judge's: nothing of the native evaluator is read back or filed.
    expect(
      verdicts.every(
        (v) => v.judgeModel === DECISIONS_JUDGE_MODEL && v.reason.startsWith('looped'),
      ),
    ).toBe(true)
    const [proposal] = await proposals()
    expect(proposal).toMatchObject({ mode: 'auto', issueNumber: 71 })
  })
})

describe('a move to another LoopTrace asks there on its first pass (#1884)', () => {
  const judge = {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  }
  const EXPORTED = judgeEvaluatorName('efficiency', judge)
  const NATIVE = nativeEvaluatorName('efficiency', judge)
  /** The LoopTrace the factory was on before the move. */
  const OLD = 'old-looptrace.example:4320'
  const onDecisions = (fake: Fake) =>
    fake.deps({
      modelOf: (scorer) =>
        scorer === 'efficiency' || scorer === 'task_compliance'
          ? DECISIONS_JUDGE_MODEL
          : 'judge-model',
      rate: (scorer) => (scorer === 'efficiency' ? 30 : 0),
    })
  /** An answered request for the evaluator `name` of `destination`, an hour ago minus a minute. */
  const askedOf = (
    destination: string,
    name: string,
    over: Partial<typeof scorerLooptraceCalibration.$inferInsert> = {},
  ) =>
    getDb()
      .insert(scorerLooptraceCalibration)
      .values({
        scorer: 'efficiency',
        ...judge,
        evaluatorName: name,
        evaluatorId: `ev-${name}`,
        destination,
        fromAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
        toAt: NOW,
        createdAt: new Date(NOW.getTime() - HOUR + 60_000),
        outcome: 'answered',
        reason: '',
        looptraceId: 'cal-old',
        n: 40,
        abstained: 1,
        agreement: 0.9,
        kappa: 0.8,
        falsePassRate: 0.11,
        abstentionRate: 1 / 41,
        truncated: false,
        ...over,
      })
  const upserted = (name: string) =>
    seen.filter(
      (s) =>
        s.method === 'POST' &&
        s.path === '/v1/lens/evaluators' &&
        (s.body as { name: string }).name === name,
    )
  const calibrationsAsked = (name: string) =>
    seen.filter(
      (s) => s.method === 'POST' && s.path === `/v1/lens/evaluators/ev-${name}/calibrations`,
    )

  it('a request to another LoopTrace an hour ago minus a minute holds nothing back', async () => {
    await askedOf(OLD, EXPORTED)
    await askedOf(OLD, NATIVE)
    await scorePasses(onDecisions(new Fake()), 'trial')
    for (const name of [EXPORTED, NATIVE]) {
      expect(upserted(name)).toHaveLength(1)
      expect(calibrationsAsked(name)).toHaveLength(1)
    }
    const recorded = (await rows()).filter(
      (r) => r.scorer === 'efficiency' && r.destination === here(),
    )
    expect(recorded.map((r) => [r.evaluatorName, r.outcome, r.createdAt.getTime()])).toEqual([
      [EXPORTED, 'answered', NOW.getTime()],
      [NATIVE, 'answered', NOW.getTime()],
    ])
  })

  it('a request to the same LoopTrace an hour ago minus a minute still holds the next one back', async () => {
    await askedOf(here(), EXPORTED)
    await askedOf(here(), NATIVE)
    await scorePasses(onDecisions(new Fake()), 'trial')
    for (const name of [EXPORTED, NATIVE]) {
      expect(upserted(name)).toEqual([])
      expect(calibrationsAsked(name)).toEqual([])
    }
    expect((await rows()).filter((r) => r.scorer === 'efficiency')).toHaveLength(2)
  })

  it('an answer from the old LoopTrace never decides whether a scorer is trusted', async () => {
    await calibrated()
    await failures()
    // The old LoopTrace found the judge above the false pass limit; the new one does not answer yet.
    await getDb()
      .insert(scorerLooptraceCalibration)
      .values({
        scorer: 'efficiency',
        judgeModel: 'judge-model',
        fingerprint: instructionsFingerprint('efficiency', 'judge-model'),
        evaluatorName: EFFICIENCY,
        evaluatorId: `ev-${EFFICIENCY}`,
        destination: OLD,
        fromAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
        toAt: NOW,
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
        outcome: 'answered',
        reason: '',
        n: 40,
        abstained: 1,
        agreement: 0.9,
        kappa: 0.8,
        falsePassRate: 0.5,
        abstentionRate: 1 / 41,
        truncated: false,
      })
    const current = (scorer: ScorerKey) => ({
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint(scorer, 'judge-model'),
    })
    expect((await loopTraceStandings(getDb(), current, OLD)).get('efficiency')).toBeDefined()
    expect((await loopTraceStandings(getDb(), current, here())).get('efficiency')).toBeUndefined()
    calibration = () => 503
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    // The new LoopTrace was asked at once, did not answer, and the factory's own calibration decides.
    expect(calibrationsAsked(EFFICIENCY)).toHaveLength(1)
    expect(fake.opened).toHaveLength(1)
  })
})

describe('a new native evaluator runs once over the passes that already have a truth (#1754)', () => {
  const onDecisions = (fake: Fake) =>
    fake.deps({
      modelOf: (scorer) =>
        scorer === 'efficiency' || scorer === 'task_compliance'
          ? DECISIONS_JUDGE_MODEL
          : 'judge-model',
    })
  const NATIVE = nativeEvaluatorName('efficiency', {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  })
  const COMPLIANCE_NATIVE = nativeEvaluatorName('task_compliance', {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('task_compliance', DECISIONS_JUDGE_MODEL),
  })
  const runs = (name: string) =>
    seen.filter((s) => s.method === 'POST' && s.path === `/v1/lens/evaluators/ev-${name}/run`)
  const truth = (runId: number, scorer: ScorerKey, label: string) =>
    getDb()
      .insert(scorerCalibrationLabel)
      .values({ runId, scorer, label, labelledBy: 'outcome', source: 'outcome', labelledAt: NOW })
  /**
   * A task released with an approval in its first round whose passes then ran out of time: the cron's own outcome
   * labels (`recordOutcomeLabels`, which runs before LoopTrace is asked and removes an outcome label no outcome
   * supports) give its builder pass a `task_compliance` truth, and its builder and merger passes an `efficiency` one.
   */
  async function settledTask(
    issueNumber: number,
    roles: readonly ('builder' | 'merger' | 'reviewer')[],
  ) {
    const taskId = await aTask(issueNumber)
    await getDb().update(task).set({ stage: 'released' }).where(eq(task.id, taskId))
    await getDb().insert(review).values({
      taskId,
      round: 1,
      sha: 'abc',
      reviewer: 'reviewer',
      verdict: 'approve',
      summary: 'ok',
      findings: [],
    })
    const passes = []
    for (const role of roles) passes.push(await aPass(taskId, role))
    await getDb()
      .insert(stageEvent)
      .values({
        taskId,
        stage: 'failed',
        detail: { error: 'no time left for the checks' },
        at: new Date(NOW.getTime() - 30 * 60_000),
      })
    return passes
  }

  it('runs a new native evaluator once over the passes with a truth label of its roles', async () => {
    const [builder, merger] = await settledTask(1754, ['builder', 'merger'])
    // A task still building: its builder passes have no outcome, so no truth.
    const building = await aTask(1757)
    await aPass(building, 'builder')
    const unsettled = await aPass(building, 'builder')
    await truth(unsettled, 'efficiency', 'unsettled')
    // A reviewer pass and a pass older than the period, whose truths the outcome labels leave as they are.
    const reviewer = await aPass(building, 'reviewer')
    await truth(reviewer, 'efficiency', 'efficient')
    const old = await aPass(building, 'builder')
    await getDb()
      .update(agentRun)
      .set({ at: new Date(NOW.getTime() - 40 * 24 * HOUR) })
      .where(eq(agentRun.id, old))
    await truth(old, 'efficiency', 'efficient')

    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'trial')
    expect(runs(NATIVE).map((s) => s.body)).toEqual([
      { traceIds: [traceIdOf(builder), traceIdOf(merger)] },
    ])
    expect(runs(COMPLIANCE_NATIVE).map((s) => s.body)).toEqual([{ traceIds: [traceIdOf(builder)] }])
    // Only the two native evaluators were run, never an exported one.
    expect(runRequests()).toHaveLength(2)
    const [row] = await getDb()
      .select()
      .from(scorerLooptraceRun)
      .where(eq(scorerLooptraceRun.evaluatorName, NATIVE))
    expect(row).toMatchObject({ state: 'ran', asked: 2, total: 2, evaluatorId: `ev-${NATIVE}` })

    // The next pass of the cron asks nothing, and calibrates as before.
    fake.at = new Date(NOW.getTime() + 2 * HOUR)
    await scorePasses(onDecisions(fake), 'trial')
    expect(runs(NATIVE)).toHaveLength(1)
    expect(runs(COMPLIANCE_NATIVE)).toHaveLength(1)
    expect(
      seen.filter((s) => s.path === `/v1/lens/evaluators/ev-${NATIVE}/calibrations`),
    ).toHaveLength(2)
  })

  it('a 429 leaves the run to be asked again after Retry-After without failing the cron pass', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const [builder] = await settledTask(1755, ['builder'])
    let limited = true
    const ok = runAnswer
    runAnswer = (ids) => (limited ? { status: 429, headers: { 'retry-after': '600' } } : ok(ids))

    const fake = new Fake()
    await expect(scorePasses(onDecisions(fake), 'trial')).resolves.toBeDefined()
    const [row] = await getDb()
      .select()
      .from(scorerLooptraceRun)
      .where(eq(scorerLooptraceRun.evaluatorName, NATIVE))
    expect(row).toMatchObject({ state: 'deferred', retryAt: new Date(NOW.getTime() + 600_000) })
    // The calibration was still asked in the same pass.
    expect((await rows()).filter((r) => r.evaluatorName === NATIVE).map((r) => r.outcome)).toEqual([
      'answered',
    ])

    limited = false
    fake.at = new Date(NOW.getTime() + 2 * HOUR)
    await scorePasses(onDecisions(fake), 'trial')
    expect(runs(NATIVE).map((s) => s.body)).toEqual([
      { traceIds: [traceIdOf(builder)] },
      { traceIds: [traceIdOf(builder)] },
    ])
    const [after] = await getDb()
      .select()
      .from(scorerLooptraceRun)
      .where(eq(scorerLooptraceRun.evaluatorName, NATIVE))
    expect(after).toMatchObject({ state: 'ran', total: 1 })
    vi.restoreAllMocks()
  })
})

describe("a native judge LoopTrace calibrated judges its scorer's passes instead of the factory (#1745)", () => {
  const judge = {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  }
  const NATIVE = nativeEvaluatorName('efficiency', judge)
  let calls: ScorerKey[]
  const onDecisions = (fake: Fake) =>
    fake.deps({
      modelOf: (scorer) =>
        scorer === 'efficiency' || scorer === 'task_compliance'
          ? DECISIONS_JUDGE_MODEL
          : 'judge-model',
      rate: (scorer) => (scorer === 'efficiency' ? 100 : 0),
      judge: (scorer) => async () => {
        calls.push(scorer)
        return { response: '{"label":"efficient","reason":"fine"}', cost: 0.01 }
      },
    })
  /** The native evaluator's last calibration, as a pass of the cron stored it, within the hour. */
  const nativeCalibration = (over: Partial<typeof scorerLooptraceCalibration.$inferInsert> = {}) =>
    getDb()
      .insert(scorerLooptraceCalibration)
      .values({
        scorer: 'efficiency',
        ...judge,
        evaluatorName: NATIVE,
        evaluatorId: `ev-${NATIVE}`,
        destination: here(),
        fromAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
        toAt: NOW,
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
        outcome: 'answered',
        reason: '',
        looptraceId: 'cal-native',
        judgeModelSeen: 'gpt-6-luna',
        promptHashSeen: 'sha256:native',
        n: 40,
        abstained: 1,
        agreement: 0.9,
        kappa: 0.8,
        kappaStandardError: 0.09,
        falsePassRate: 0.11,
        abstentionRate: 1 / 41,
        truncated: false,
        ...over,
      })
  /** Merger passes LoopTrace's own judge failed, enough to be due, each with its evaluation. */
  async function nativeFailures() {
    const taskId = await aTask(4_242)
    const runIds: number[] = []
    for (let i = 0; i < FAILURES_DUE; i++) runIds.push(await aPass(taskId, 'merger'))
    const failed = runIds.map((runId, i) => ({
      traceId: traceIdOf(runId),
      spanId: 'root',
      label: 'severely_wasteful',
      score: 0,
      explanation: `looped natively ${i}`,
      judgeModel: 'gpt-6-luna',
      promptHash: 'sha256:native',
      costUsd: 0.002,
      evaluatedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
    }))
    // A trace that is none of the factory's passes is read and left.
    const stranger = { ...failed[0]!, traceId: 'f'.repeat(32) }
    evaluations = (name, label) =>
      name === NATIVE && label === 'severely_wasteful' ? [...failed, stranger] : []
    return runIds
  }
  const exported = () =>
    queued.filter((job) => job.name === 'export-trace' && job.input.verdict !== undefined)

  beforeEach(() => {
    calls = []
  })

  it('makes no judge call for a scorer whose native evaluator passes, and files its fail evaluations as a proposal', async () => {
    // Until LoopTrace answered 14 days in a row, the factory's own calibration must pass too (#1746).
    await calibrated(DECISIONS_JUDGE_MODEL)
    await nativeCalibration()
    const runIds = await nativeFailures()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(calls).toEqual([])
    const asked = evaluationAsks.filter((a) => a.name === NATIVE)
    expect(asked.map((a) => a.query.label).sort()).toEqual([
      'severely_wasteful',
      'significant_waste',
    ])
    expect(asked[0]!.query).toMatchObject({
      from: new Date(NOW.getTime() - 7 * 24 * HOUR).toISOString(),
      to: NOW.toISOString(),
    })
    const verdicts = await getDb().select().from(scorerVerdict).orderBy(scorerVerdict.id)
    expect(verdicts.map((v) => v.runId)).toEqual(runIds)
    expect(verdicts[0]).toMatchObject({
      scorer: 'efficiency',
      role: 'merger',
      outcome: 'judged',
      label: 'severely_wasteful',
      failed: true,
      judged: true,
      reason: 'looped natively 0',
      judgeModel: 'gpt-6-luna',
      fingerprint: 'sha256:native',
      costUsd: 0.002,
    })
    // LoopTrace's own verdicts are not sent back to it under the factory's evaluator.
    expect(exported()).toEqual([])
    expect(fake.opened).toHaveLength(1)
    const [proposal] = await proposals()
    expect(proposal).toMatchObject({
      scorer: 'efficiency',
      role: 'merger',
      mode: 'auto',
      issueNumber: 71,
    })
    const covered = await getDb().select().from(scorerVerdict)
    expect(covered.every((v) => v.proposalId === proposal!.id)).toBe(true)

    // The next pass reads the same evaluations and records none twice.
    fake.at = new Date(NOW.getTime() + 10 * 60_000)
    await scorePasses(onDecisions(fake), 'auto')
    expect(await getDb().select().from(scorerVerdict)).toHaveLength(FAILURES_DUE)
    expect(calls).toEqual([])
  })

  it('keeps the factory judge, and reads nothing, for a native evaluator that does not pass', async () => {
    await nativeCalibration({ falsePassRate: 0.5 })
    await nativeFailures()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(evaluationAsks).toEqual([])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((scorer) => scorer === 'efficiency')).toBe(true)
    const verdicts = await getDb().select().from(scorerVerdict)
    expect(verdicts.every((v) => v.judgeModel === DECISIONS_JUDGE_MODEL)).toBe(true)
  })

  it('keeps the factory judge, and reads nothing, when LoopTrace did not answer its last request', async () => {
    await nativeCalibration()
    await nativeCalibration({ outcome: 'unreached', reason: 'LoopTrace answered 503' })
    await nativeFailures()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(evaluationAsks).toEqual([])
    expect(calls.length).toBeGreaterThan(0)
  })

  it('judges in the factory and records why when LoopTrace answers the evaluations with an error', async () => {
    await nativeCalibration()
    await nativeFailures()
    evaluations = () => 503
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(calls.length).toBeGreaterThan(0)
    const verdicts = await getDb().select().from(scorerVerdict)
    expect(verdicts.length).toBeGreaterThan(0)
    expect(verdicts.every((v) => v.judgeModel === DECISIONS_JUDGE_MODEL)).toBe(true)
    const unread = (await rows()).filter(
      (r) => r.evaluatorName === NATIVE && r.outcome === 'unreached',
    )
    expect(unread).toHaveLength(1)
    expect(unread[0]!.reason).toContain('503')
    expect(fake.opened).toEqual([])
  })
})

describe('a scorer LoopTrace judges leaves the factory judge and, after 14 days, its calibration (#1746)', () => {
  const judge = {
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint('efficiency', DECISIONS_JUDGE_MODEL),
  }
  const NATIVE = nativeEvaluatorName('efficiency', judge)
  const onDecisions = (fake: Fake, over: Partial<ScoringDeps> = {}) =>
    fake.deps({
      modelOf: (scorer) =>
        scorer === 'efficiency' || scorer === 'task_compliance'
          ? DECISIONS_JUDGE_MODEL
          : 'judge-model',
      rate: (scorer) => (scorer === 'efficiency' ? 100 : 0),
      ...over,
    })
  /** The native evaluator answered once on each of the `days` UTC days ending on the day of `NOW`. */
  async function answeredOn(days: number) {
    for (let i = 0; i < days; i++) {
      await getDb()
        .insert(scorerLooptraceCalibration)
        .values({
          scorer: 'efficiency',
          ...judge,
          evaluatorName: NATIVE,
          evaluatorId: `ev-${NATIVE}`,
          destination: here(),
          fromAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
          toAt: NOW,
          createdAt: new Date(NOW.getTime() - i * 24 * HOUR - 10 * 60_000),
          outcome: 'answered',
          reason: '',
          looptraceId: `cal-native-${i}`,
          judgeModelSeen: 'gpt-6-luna',
          promptHashSeen: 'sha256:native',
          n: 40,
          abstained: 1,
          agreement: 0.9,
          kappa: 0.8,
          kappaStandardError: 0.09,
          falsePassRate: 0.11,
          abstentionRate: 1 / 41,
          truncated: false,
        })
    }
  }
  /** Merger passes LoopTrace's own judge failed, enough to be due. */
  async function nativeFailures() {
    const taskId = await aTask(4_343)
    const runIds: number[] = []
    for (let i = 0; i < FAILURES_DUE; i++) runIds.push(await aPass(taskId, 'merger'))
    const failed = runIds.map((runId, i) => ({
      traceId: traceIdOf(runId),
      spanId: 'root',
      label: 'severely_wasteful',
      score: 0,
      explanation: `looped natively ${i}`,
      judgeModel: 'gpt-6-luna',
      promptHash: 'sha256:native',
      costUsd: 0.002,
      evaluatedAt: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
    }))
    evaluations = (name, label) => (name === NATIVE && label === 'severely_wasteful' ? failed : [])
  }

  it('makes no call to the OpenAI API in a whole cron pass for a scorer LoopTrace judges', async () => {
    await answeredOn(1)
    await nativeFailures()
    // A calibration run of the Decisions judge waits: the factory leaves it unjudged.
    const [run] = await getDb()
      .insert(scorerCalibration)
      .values({ ...judge, scorer: 'efficiency', requestedBy: 'owner' })
      .returning({ id: scorerCalibration.id })
    const passId = await aPass(await aTask(9_898), 'merger')
    await getDb().insert(scorerCalibrationResult).values({
      calibrationId: run!.id,
      runId: passId,
      role: 'merger',
      humanLabel: 'severely_wasteful',
    })
    const sent = vi.spyOn(globalThis, 'fetch')
    const fake = new Fake()
    const result = await scorePasses(
      onDecisions(fake, {
        // The real judges, with a key: a scorer on Decisions would reach OpenAI through them.
        judge: modelScorerJudges(
          (scorer) =>
            scorer === 'efficiency' || scorer === 'task_compliance'
              ? DECISIONS_JUDGE_MODEL
              : 'judge-model',
          { OPENAI_DECISIONS_API_KEY: 'sk-test' },
        ),
      }),
      'auto',
    )
    const urls = sent.mock.calls.map(([input]) =>
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    sent.mockRestore()
    expect(urls.filter((url) => url.startsWith(DECISIONS_URL))).toEqual([])
    expect(urls.some((url) => url.includes('/evaluations'))).toBe(true)
    expect(result.calibrated).toBe(0)
    const [entry] = await getDb()
      .select()
      .from(scorerCalibrationResult)
      .where(eq(scorerCalibrationResult.calibrationId, run!.id))
    expect(entry!.outcome).toBeNull()
    const [open] = await getDb()
      .select()
      .from(scorerCalibration)
      .where(eq(scorerCalibration.id, run!.id))
    expect(open!.doneAt).toBeNull()
  })

  it("still requires the factory's calibration on day 13", async () => {
    await answeredOn(13)
    await nativeFailures()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    // Never calibrated in the factory: LoopTrace's failures are proposed as in trial, and nothing is filed.
    expect(fake.opened).toEqual([])
    const [proposal] = await proposals()
    expect(proposal).toMatchObject({ scorer: 'efficiency', mode: 'trial', issueNumber: null })
  })

  it("files on LoopTrace's calibration alone from day 14", async () => {
    await answeredOn(14)
    await nativeFailures()
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'auto')
    expect(fake.opened).toHaveLength(1)
    const [proposal] = await proposals()
    expect(proposal).toMatchObject({ scorer: 'efficiency', mode: 'auto', issueNumber: 71 })
  })

  it('a scorer LoopTrace does not judge is judged and files exactly as before', async () => {
    // Efficiency is handed to LoopTrace with 14 days of answers; task compliance is not, on a text judge.
    await answeredOn(14)
    const calls: ScorerKey[] = []
    const fake = new Fake()
    const deps = fake.deps({
      modelOf: (scorer) => (scorer === 'efficiency' ? DECISIONS_JUDGE_MODEL : 'judge-model'),
      rate: (scorer) => (scorer === 'efficiency' || scorer === 'task_compliance' ? 100 : 0),
      judge: (scorer) => async () => {
        calls.push(scorer)
        return { response: '{"label":"fully_compliant","reason":"fine"}', cost: 0.01 }
      },
    })
    await aPass(await aTask(5_151), 'builder')
    await scorePasses(deps, 'auto')
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((scorer) => scorer === 'task_compliance')).toBe(true)
    const verdicts = await getDb().select().from(scorerVerdict)
    expect(verdicts.filter((v) => v.scorer === 'task_compliance').length).toBeGreaterThan(0)
    expect(
      verdicts
        .filter((v) => v.scorer === 'task_compliance')
        .every((v) => v.judgeModel === 'judge-model'),
    ).toBe(true)
  })
})

describe('the native evaluator of a past judge stops running on its own (#1885)', () => {
  const decisions = (scorer: ScorerKey) => ({
    judgeModel: DECISIONS_JUDGE_MODEL,
    fingerprint: instructionsFingerprint(scorer, DECISIONS_JUDGE_MODEL),
  })
  const CURRENT = nativeEvaluatorName('efficiency', decisions('efficiency'))
  const PAST = nativeEvaluatorName('efficiency', { ...decisions('efficiency'), fingerprint: 'old' })
  const onDecisions = (fake: Fake, efficiency = DECISIONS_JUDGE_MODEL) =>
    fake.deps({
      modelOf: (scorer) =>
        scorer === 'efficiency'
          ? efficiency
          : scorer === 'task_compliance'
            ? DECISIONS_JUDGE_MODEL
            : 'judge-model',
    })
  const pastNative = (name: string) =>
    evaluatorRecord(name, { kind: 'decisions', enabled: true, autoEnabled: true, sampling: 0.1 })
  const stops = () => seen.filter((s) => s.method === 'PUT')
  /** What `GET /v1/lens/evaluators` on the console lists after the pass. */
  async function listed() {
    const response = await fetch(`${process.env.FACTORY_TRACE_BASE_URL}/evaluators`, {
      headers: { authorization: `Bearer ${process.env.FACTORY_TRACE_TOKEN}` },
    })
    return ((await response.json()) as { evaluators: ReturnType<typeof evaluatorRecord>[] })
      .evaluators
  }
  const running = async (scorer: ScorerKey) =>
    (await listed())
      .filter((e) => e.name.startsWith(`${scorer}_native_`) && e.autoEnabled)
      .map((e) => e.name)

  it("stops a past judge's native evaluator found by the list, keeps it, and leaves the current one running", async () => {
    held.set(PAST, pastNative(PAST))
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'trial')

    const list = seen.findIndex((s) => s.method === 'GET' && s.path === '/v1/lens/evaluators')
    expect(list).toBeGreaterThanOrEqual(0)
    expect(stops()).toEqual([
      {
        method: 'PUT',
        path: `/v1/lens/evaluators/ev-${PAST}`,
        auth: 'Bearer loopscale_live_test',
        body: { autoEnabled: false },
      },
    ])
    expect(seen.indexOf(stops()[0]!)).toBeGreaterThan(list)

    const after = await listed()
    expect(after.find((e) => e.name === PAST)).toMatchObject({ enabled: true, autoEnabled: false })
    expect(await running('efficiency')).toEqual([CURRENT])
    expect(await running('task_compliance')).toEqual([
      nativeEvaluatorName('task_compliance', decisions('task_compliance')),
    ])
  })

  it('stops the native evaluator of a judge that left Decisions, on the next pass after the change', async () => {
    const fake = new Fake()
    await scorePasses(onDecisions(fake), 'trial')
    expect(stops()).toEqual([])
    expect(await running('efficiency')).toEqual([CURRENT])

    fake.at = new Date(NOW.getTime() + 10 * 60_000)
    await scorePasses(onDecisions(fake, 'judge-model'), 'trial')
    expect(stops().map((s) => s.path)).toEqual([`/v1/lens/evaluators/ev-${CURRENT}`])
    expect(await running('efficiency')).toEqual([])
    expect((await listed()).some((e) => e.name === CURRENT)).toBe(true)

    // Once stopped, a later pass sends nothing more.
    fake.at = new Date(NOW.getTime() + 20 * 60_000)
    await scorePasses(onDecisions(fake, 'judge-model'), 'trial')
    expect(stops()).toHaveLength(1)
  })

  it('goes on with the pass when LoopTrace does not answer the list', async () => {
    held.set(PAST, pastNative(PAST))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = new Fake()
    const base = process.env.FACTORY_TRACE_BASE_URL!
    const looptrace = loopTraceJudges(process.env, (async (url: string, init: RequestInit) =>
      String(url) === `${base}/evaluators` && (init.method ?? 'GET') === 'GET'
        ? new Response('{"code":"UNAVAILABLE"}', { status: 503 })
        : fetch(url, init)) as typeof fetch)
    await expect(scorePasses({ ...onDecisions(fake), looptrace }, 'trial')).resolves.toBeDefined()
    expect(stops()).toEqual([])
    expect(await running('efficiency')).toEqual(expect.arrayContaining([PAST, CURRENT]))
    vi.restoreAllMocks()
  })
})

describe('the stub answers what LoopTrace documents', () => {
  it('a calibration and an evaluator carry every field of their components', () => {
    const fields = (name: string) =>
      Object.keys(document.components.schemas[name]?.properties ?? {}).sort()
    expect(Object.keys(record()).sort()).toEqual(fields('CalibrationRecord'))
    const answer: CalibrationAnswer = record() as CalibrationAnswer
    const created: EvaluatorAnswer = evaluatorRecord('efficiency') as EvaluatorAnswer
    expect(answer.id).toBe('cal-1')
    expect(created.kind).toBe('rule')
  })

  it('an evaluation carries every field of its component (#1745)', () => {
    const schema = document.components.schemas.EvaluationsListResponse as unknown as {
      properties: { evaluations: { items: { properties: Record<string, unknown> } } }
    }
    expect(Object.keys(schema.properties.evaluations.items.properties).sort()).toEqual(
      [
        'traceId',
        'spanId',
        'label',
        'score',
        'explanation',
        'judgeModel',
        'promptHash',
        'costUsd',
        'evaluatedAt',
      ].sort(),
    )
  })
})
