import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
  scorerCalibration,
  scorerCalibrationResult,
  scorerLooptraceCalibration,
  scorerVerdict,
  task,
} from '../db/schema'
import type { NewIssue } from '../github/issues-api'
import type { CalibrationAnswer, EvaluatorAnswer } from '../trace/evaluators'
import { loopTraceJudges } from '../trace/evaluators'
import { verdictPayloadOf } from '../trace/verdict-store'

import { scorePasses, type ScoringDeps } from './apply'
import { FAILURES_DUE } from './decide'
import { instructionsFingerprint } from './judge'
import type { ScorerKey } from './scorers'

type Queued = { name: string; input: { runId: number; verdict?: number }; idempotencyKey: string }
const queued: Queued[] = []
const enqueueInTransaction = vi.fn(async (_client: unknown, job: Queued) => {
  queued.push(job)
  return { jobId: String(queued.length) }
})
vi.mock('../factory/job-backend', () => ({ jobBackend: () => ({ enqueueInTransaction }) }))

/** The document the stub's answers are checked against: what LoopTrace serves at 31f18d9. */
const document = JSON.parse(
  readFileSync(
    join(__dirname, '../../test/recorded/looptrace-31f18d9-2026-12-28-openapi.json'),
    'utf8',
  ),
) as { components: { schemas: Record<string, { properties?: Record<string, unknown> }> } }

const NOW = new Date('2026-12-28T12:00:00Z')
const HOUR = 60 * 60_000
const FACTORY = 'getloopscale/loopfactory'

/** A calibration record as LoopTrace answers it, with every field of `CalibrationRecord`. */
function record(over: Partial<CalibrationAnswer & Record<string, unknown>> = {}) {
  return {
    id: 'cal-1',
    evaluatorId: 'ev-efficiency',
    evaluatorName: 'efficiency',
    createdAt: NOW.toISOString(),
    from: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString(),
    to: NOW.toISOString(),
    groundTruth: { source: 'span_evaluation', name: 'outcome' },
    mapping: { pass: ['released'], fail: ['sent_back'] },
    judgeLabels: { pass: ['efficient'], fail: ['severely_wasteful'] },
    truthResolution: 'worst',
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
    pairedBy: { sameSpan: 0, single: 36, latest: 0, worst: 5 },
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

type Seen = { method: string; path: string; auth: string | undefined; body: unknown }

let server: Server
let seen: Seen[]
/** What the stub answers a calibration with, or a status code for a refusal. */
let calibration: (name: string) => ReturnType<typeof record> | number
let evaluator: (name: string) => ReturnType<typeof evaluatorRecord>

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
  calibration = () => record()
  evaluator = (name) => evaluatorRecord(name)
  await getPool().query(
    'truncate table setting, scorer_looptrace_calibration, scorer_calibration_result, scorer_calibration, scorer_calibration_label, scorer_backfill, improvement_proposal, scorer_verdict, failure_signature, agent_event, agent_run, review, stage_event, task, ingress restart identity cascade',
  )
  server = createServer((req, res) => {
    void read(req).then((raw) => {
      const path = new URL(req.url!, 'http://stub').pathname
      const body = raw ? (JSON.parse(raw) as unknown) : undefined
      seen.push({ method: req.method!, path, auth: req.headers.authorization, body })
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST' && path === '/v1/lens/evaluators') {
        res.end(JSON.stringify(evaluator((body as { name: string }).name)))
        return
      }
      const calibrate = /^\/v1\/lens\/evaluators\/ev-([a-z_]+)\/calibrations$/.exec(path)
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
})

afterEach(async () => {
  delete process.env.FACTORY_TRACE_BASE_URL
  delete process.env.FACTORY_TRACE_TOKEN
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
async function failures(n = FAILURES_DUE) {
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
        judgeModel: 'judge-model',
        fingerprint: instructionsFingerprint('efficiency'),
        createdAt: new Date(NOW.getTime() - HOUR),
      })
  }
}

/** The factory's own calibration of efficiency (#1235), passed: a person failed a pass and the judge failed it. */
async function calibrated() {
  const [run] = await getDb()
    .insert(scorerCalibration)
    .values({
      scorer: 'efficiency',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency'),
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

describe('verdicts reach LoopTrace (#1670)', () => {
  it('queues one span per verdict, once, and sends a judge that could not tell as abstain', async () => {
    const taskId = await aTask(1)
    const passes = [await aPass(taskId), await aPass(taskId), await aPass(taskId, 'reviewer')]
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
    // A second pass judges nothing new, so it queues nothing.
    await scorePasses(deps, 'trial')
    expect(queued).toHaveLength(verdicts.length)

    const payload = await verdictPayloadOf(getDb(), verdicts[0]!.id)
    const span = payload!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!
    const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, Object.values(a.value)[0]]))
    expect(attrs[`eval.${verdicts[0]!.scorer}.label`]).toBe('abstain')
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

describe('only a judge LoopTrace calibrates against the outcome files in auto (#1670)', () => {
  beforeEach(async () => {
    await calibrated()
    await failures()
  })

  it('files for a scorer within every limit, and asks LoopTrace for the outcome as ground truth', async () => {
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toHaveLength(1)
    const created = seen.find((s) => s.path === '/v1/lens/evaluators' && s.method === 'POST')
    expect(created?.auth).toBe('Bearer loopscale_live_test')
    expect(created?.body).toEqual({
      name: 'efficiency',
      kind: 'rule',
      config: { predicate: '' },
      target: '',
      enabled: false,
      autoEnabled: false,
      sampling: 0,
    })
    const asked = seen.find((s) => s.path === '/v1/lens/evaluators/ev-efficiency/calibrations')
    expect(asked?.body).toEqual({
      from: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString(),
      to: NOW.toISOString(),
      groundTruth: { source: 'span_evaluation', name: 'outcome' },
      mapping: {
        pass: ['released'],
        fail: ['sent_back', 'reverted', 'ci_red', 'release_check_found'],
      },
      judgeLabels: {
        pass: ['efficient', 'minor_waste'],
        fail: ['significant_waste', 'severely_wasteful'],
      },
      truthResolution: 'worst',
    })
    const [row] = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(row).toMatchObject({
      outcome: 'answered',
      judgeModel: 'judge-model',
      fingerprint: instructionsFingerprint('efficiency'),
      looptraceId: 'cal-1',
      evaluatorId: 'ev-efficiency',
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
    evaluator = (name) => evaluatorRecord(name, { autoEnabled: true })
    const fake = new Fake()
    await scorePasses(fake.deps(), 'auto')
    expect(fake.opened).toEqual([])
    const [row] = (await rows()).filter((r) => r.scorer === 'efficiency')
    expect(row).toMatchObject({ outcome: 'refused' })
    expect(row!.reason).toContain('autoEnabled')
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
    expect(asked.filter((s) => s.path.includes('ev-efficiency'))).toHaveLength(1)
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
})
