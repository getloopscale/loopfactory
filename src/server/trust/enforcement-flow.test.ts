import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import job from '../jobs/report-enforcement'
import { onlyTools } from '../agents/hooks/only-tools'
import type { Database } from '../db'
import { trustEventsItem } from '../factory/doctor'
import { decideAdjustment, enforcementOfDecision } from '../factory/overlay-adjustment'
import { Transcript } from '../factory/transcript-store'
import { readTrustEvents } from '../factory/trust-health'
import { questionComment } from '../factory/waiting'

import {
  queueEnforcement,
  type EnforcementEvent,
  type EnqueueEnforcement,
  type ReportEnforcement,
} from './enforcement'

/**
 * The factory's refusals against a stub of the trust layer behind the console (#1960): each kind queued through its
 * own refusal site into a queue that keeps one job per key, as LoopZero's does, the jobs run, and the doctor reads
 * the log back.
 */

let server: Server
let env: Record<string, string>
let posted: unknown[]
let stored: Map<string, { policy: string }>

beforeEach(async () => {
  posted = []
  stored = new Map()
  server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/trust/enforcement-events') {
      let text = ''
      req.on('data', (chunk: Buffer) => (text += chunk.toString()))
      req.on('end', () => {
        const event = JSON.parse(text) as { idempotencyKey: string; policy: string }
        posted.push(event)
        // The service keeps one event per key.
        stored.set(event.idempotencyKey, { policy: event.policy })
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end('{}')
      })
      return
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/trust/enforcement-events?since=')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ events: [...stored.values()] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    // A fake console key, built at run time so no credential-shaped literal is in the source.
    FACTORY_TRUST_TOKEN: ['loopscale', 'live', 'flowtest'.repeat(3)].join('_'),
  }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await new Promise<void>((ok) => server.close(() => ok()))
})

it('posts each refusal once and the doctor shows the counts per policy', async () => {
  // A queue that, like LoopZero's, holds one job per idempotency key.
  const queue = new Map<string, EnforcementEvent>()
  const enqueue: EnqueueEnforcement = async (queued) => {
    if (!queue.has(queued.idempotencyKey)) queue.set(queued.idempotencyKey, queued.input)
  }
  const pending: Promise<unknown>[] = []
  const report: ReportEnforcement = (event) => {
    pending.push(queueEnforcement(event, env, enqueue))
  }

  // only_tools: the same refused call seen twice, and a second call.
  type Hook = (ctx: { name: string; args: object; runId: string; toolUseId: string }) => unknown
  const hook = onlyTools(['propose'], report).pre_tool_call as unknown as Hook
  hook({ name: 'shell', args: {}, runId: 'run-1', toolUseId: 'toolu_a' })
  hook({ name: 'shell', args: {}, runId: 'run-1', toolUseId: 'toolu_a' })
  hook({ name: 'write_file', args: {}, runId: 'run-1', toolUseId: 'toolu_b' })

  // public_text: a question whose links and HTML are broken.
  questionComment(7, 'see <b>[here](https://evil.example)</b>', { key: 'question/3', to: report })

  // redact_secrets: a step that held a token.
  const db = {
    select: () => ({ from: () => ({ where: async () => [{ last: 0 }] }) }),
    insert: () => ({ values: async () => {} }),
  } as unknown as Database
  const transcript = await Transcript.open(db, 7, report)
  transcript.sink(
    'builder',
    1,
  )({
    kind: 'tool_result',
    content: `token ${['ghp', 'a1B2c3D4e5'.repeat(4)].join('_')}`,
  })
  await transcript.flush()

  // overlay_gate: an adjustment that would loosen a gate.
  const refused = decideAdjustment({ kind: 'loosen_gate', gate: 'coverage' }, 'auto', {
    repository: 'o/r',
    approvedRecipeEgress: [],
    overlay: undefined,
  })
  report(enforcementOfDecision(11, refused)!)

  await Promise.all(pending)
  expect(queue.size).toBe(5)

  // The jobs run: each refusal is posted once.
  const jobs = [...queue.values()]
  for (const input of jobs) await job.handler({ input } as never)
  expect(posted).toHaveLength(5)
  expect(new Set(posted.map((e) => (e as EnforcementEvent).idempotencyKey)).size).toBe(5)
  // A job delivered again (a worker stopped before its ack) sends the same key: still one event in the log.
  await job.handler({ input: jobs[0] } as never)
  expect(stored.size).toBe(5)
  const sent = JSON.stringify(posted)
  for (const text of ['shell', 'write_file', 'evil.example', 'ghp_', 'coverage']) {
    expect(sent).not.toContain(text)
  }

  const item = trustEventsItem(await readTrustEvents(env, fetch))
  expect(item).toMatchObject({ id: 'trust_events', status: 'ok' })
  expect(item.say?.values).toEqual({
    counts: 'only_tools 2, overlay_gate 1, public_text 1, redact_secrets 1',
  })
})
