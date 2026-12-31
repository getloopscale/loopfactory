import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { agentEvent, ingress, task } from '../db/schema'
import job from '../jobs/export-conversation'
import { recordPass } from '../trace/record'

import { trustDestination } from './contract'
import { endedConversations, queueConversations } from './conversation-store'

type Queued = { name: string; input: Record<string, unknown>; idempotencyKey: string }
const queued: Queued[] = []
const enqueue = vi.fn(async (job: Queued) => {
  queued.push(job)
  return { jobId: String(queued.length) }
})
vi.mock('../factory/job-backend', () => ({
  jobBackend: () => ({ enqueue, enqueueInTransaction: enqueue }),
}))

// A fake GitHub token, built at run time so the source holds no credential-shaped literal.
const TOKEN = ['ghs', 'x'.repeat(36)].join('_')
const at = new Date(Date.UTC(2026, 11, 30, 9))

let server: Server
let posted: { url?: string; body: Record<string, unknown> }[]
let env: Record<string, string>

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

beforeEach(async () => {
  queued.length = 0
  posted = []
  await getPool().query(
    'truncate table trace_sent, agent_event, agent_run, chat_message, chat, task, ingress restart identity cascade',
  )
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
    req.on('end', () => {
      posted.push({ url: req.url, body: JSON.parse(raw) as Record<string, unknown> })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: ['loopscale', 'live', 'k'.repeat(20)].join('_'),
  }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await new Promise<void>((ok) => server.close(() => ok()))
})

async function aTask() {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: 'd-trust-1959',
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [row] = await getDb()
    .insert(task)
    .values({
      ingressId: i!.id,
      repository: 'o/trust',
      issueNumber: 1959,
      issueTitle: 't',
      issueBody: '',
    } as never)
    .returning()
  return row!
}

describe('a finished conversation reaches the observation plane (#1959)', () => {
  it('queues one job, posts it in the shape the service reads, and a second pass sends nothing', async () => {
    const t = await aTask()
    await getDb()
      .insert(agentEvent)
      .values([
        {
          taskId: t.id,
          role: 'builder',
          attempt: 1,
          seq: 1,
          kind: 'message',
          content: 'Reading.',
          at,
        },
        {
          taskId: t.id,
          role: 'builder',
          attempt: 1,
          seq: 2,
          kind: 'tool_result',
          // Stored as the transcript stores it, and redacted again on the way out.
          content: `token ${TOKEN}`,
          at,
        },
      ])
    const runId = await recordPass(
      getDb(),
      {
        taskId: t.id,
        role: 'builder',
        harness: 'claude',
        attempt: 1,
        durationMs: 10,
        ok: true,
        eventFrom: 1,
        eventTo: 2,
        at,
      },
      env,
    )

    const jobs = queued.filter((q) => q.name === 'export-conversation')
    expect(jobs).toEqual([
      expect.objectContaining({
        input: { kind: 'pass', runId },
        idempotencyKey: `trust-pass-${runId}`,
      }),
    ])

    await job.handler({ input: jobs[0]!.input } as never)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.url).toBe('/v1/trust/conversations')
    expect(posted[0]!.body).toMatchObject({
      conversationId: `pass-${runId}`,
      source: 'agent_pass',
      taskId: t.id,
      messages: [
        { role: 'assistant', content: 'Reading.' },
        { role: 'tool', content: 'token [redacted]' },
      ],
    })
    expect(JSON.stringify(posted[0]!.body)).not.toContain(TOKEN)

    // A second pass over the same conversation, for the same destination, queues and sends nothing.
    const host = trustDestination(env)!
    const swept = await endedConversations(getDb(), host, new Date(at.getTime() + 60_000))
    expect(swept).toEqual([{ kind: 'pass', runId }])
    expect(await queueConversations(getDb(), swept, { env })).toBe(0)
    expect(queued.filter((q) => q.name === 'export-conversation')).toHaveLength(1)

    // A job that failed for good gives its record back, and the next sweep queues it again.
    await job.onFailed!({
      jobId: 'j1',
      name: 'export-conversation',
      input: jobs[0]!.input,
      attempt: 5,
      error: 'down',
      reason: 'attempts_exhausted',
    })
    expect(await queueConversations(getDb(), swept, { env })).toBe(1)
  })

  it('sends an idle chat once, and a continued one with only its new messages', async () => {
    await getPool().query(
      `insert into chat (id, created_at, updated_at) values ('c1', now() - interval '2 hours', now() - interval '1 hour'),
       ('c2', now(), now())`,
    )
    await getPool().query(
      `insert into chat_message (chat_id, position, id, role, parts) values
       ('c1', 0, 'm0', 'user', '[{"type":"text","text":"hi"}]'),
       ('c1', 1, 'm1', 'assistant', '[{"type":"text","text":"hello"}]'),
       ('c2', 0, 'm2', 'user', '[{"type":"text","text":"still talking"}]')`,
    )
    const host = trustDestination(env)!
    const ended = () => endedConversations(getDb(), host)
    expect(await ended()).toEqual([{ kind: 'chat', chatId: 'c1', from: 0, messages: 2 }])
    expect(await queueConversations(getDb(), await ended(), { env })).toBe(1)
    expect(await queueConversations(getDb(), await ended(), { env })).toBe(0)

    // The owner comes back to it: only what was said since is sent, as a conversation of its own.
    await getPool().query(
      `insert into chat_message (chat_id, position, id, role, parts) values
       ('c1', 2, 'm3', 'user', '[{"type":"text","text":"one more"}]')`,
    )
    const refs = await ended()
    expect(refs).toEqual([{ kind: 'chat', chatId: 'c1', from: 2, messages: 3 }])
    expect(await queueConversations(getDb(), refs, { env })).toBe(1)
    await job.handler({ input: refs[0] } as never)
    expect(posted.at(-1)!.body).toMatchObject({
      conversationId: 'chat-c1@3',
      messages: [{ role: 'user', content: 'one more' }],
    })
  })
})
