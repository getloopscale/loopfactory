import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { agentMessage, ingress, task } from '../db/schema'
import { dbConversationStore, sweepConversations } from './conversations'

const enqueueInTransaction = vi.fn(async (..._args: unknown[]) => {})
vi.mock('../factory/job-backend', () => ({ jobBackend: () => ({ enqueueInTransaction }) }))

const TOKEN = 'loopscale_live_s3cr3tvalue0123456789'
const FAKE_GITHUB = `ghp_${'A1b2C3d4E5'.repeat(4)}`

let server: Server
let received: { method?: string; url?: string; body: string }[]

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
afterAll(() => getStorageManager().dispose())

beforeEach(async () => {
  enqueueInTransaction.mockClear()
  received = []
  await getPool().query(
    'truncate table agent_message, agent_event, agent_run, chat, task, ingress, trace_sent restart identity cascade',
  )
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString()))
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  process.env.FACTORY_TRUST_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`
  process.env.FACTORY_TRUST_TOKEN = TOKEN
})

afterEach(async () => {
  delete process.env.FACTORY_TRUST_BASE_URL
  delete process.env.FACTORY_TRUST_TOKEN
  await new Promise<void>((ok) => server.close(() => ok()))
})

async function anAnsweredMessage() {
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: 'd-trust',
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await getDb()
    .insert(task)
    .values({
      ingressId: i!.id,
      repository: 'o/trust',
      issueNumber: 1959,
      issueTitle: 't',
      issueBody: '',
    } as never)
    .returning()
  const [m] = await getDb()
    .insert(agentMessage)
    .values({
      taskId: t!.id,
      author: 'owner',
      text: `here is my token ${FAKE_GITHUB}`,
      mode: 'ask',
      delivery: 'delivered',
      answer: 'thanks, I will not use it',
      answeredAt: new Date(),
    })
    .returning()
  return { task: t!, message: m! }
}

// The jobs as the queue runs them: what the sweep queued, handed to the `send-conversation` handler.
async function runQueued() {
  const job = (await import('../jobs/send-conversation')).default
  const calls = enqueueInTransaction.mock.calls as unknown as [unknown, { input: never }][]
  for (const [, queued] of calls) await job.handler({ input: queued.input } as never)
}

describe('conversations to the trust layer (#1959)', () => {
  it('a finished conversation queues one job, posts once, and a second sweep sends nothing', async () => {
    const { task: t, message } = await anAnsweredMessage()
    const store = dbConversationStore(getDb())

    expect(await sweepConversations(store)).toBe(1)
    expect(enqueueInTransaction).toHaveBeenCalledTimes(1)
    expect(enqueueInTransaction.mock.calls[0]![1]).toMatchObject({
      name: 'send-conversation',
      input: { source: 'message', id: String(message.id), key: `trust-message-${message.id}` },
      idempotencyKey: `trust-message-${message.id}`,
    })
    await runQueued()

    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ method: 'POST', url: '/v1/trust/conversations' })
    expect(received[0]!.body).not.toContain(FAKE_GITHUB)
    expect(JSON.parse(received[0]!.body)).toMatchObject({
      source: 'loopfactory',
      externalId: `loopfactory:message:${message.id}`,
      messages: [
        {
          role: 'user',
          content: 'here is my token [redacted]',
          seq: 1,
          metadata: { channel: 'agent-message', taskId: t.id, repository: 'o/trust', issue: 1959 },
        },
        { role: 'agent', content: 'thanks, I will not use it', seq: 2 },
      ],
    })

    enqueueInTransaction.mockClear()
    expect(await sweepConversations(store)).toBe(0)
    expect(enqueueInTransaction).not.toHaveBeenCalled()
    expect(received).toHaveLength(1)
  })

  it('sends the period again to another tenant', async () => {
    await anAnsweredMessage()
    const store = dbConversationStore(getDb())
    expect(await sweepConversations(store)).toBe(1)
    process.env.FACTORY_TRUST_TOKEN = 'loopscale_live_another_tenant_key'
    expect(await sweepConversations(store)).toBe(1)
  })
})
