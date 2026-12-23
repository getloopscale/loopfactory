import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  ingress,
  pushSubscription,
  stageEvent,
  task,
  panelPerson,
  businessRequest,
  question,
  pushSent,
} from '../db/schema'
import { jobBackend } from '../factory/job-backend'

import { pushConfig } from './config'
import { baselineSubscription, pushPass, sendTest } from './pass'
import type { PushSender } from './send'
import {
  saveSubscription,
  listDevices,
  removeSubscription,
  removeSubscriptionById,
  subscriptionStatus,
  SubscriptionMismatch,
} from './store'

const SECRET = 'PRIVATE-KEY-DO-NOT-LEAK'
const config = pushConfig({
  FACTORY_PUSH_PUBLIC_KEY: 'pub',
  FACTORY_PUSH_PRIVATE_KEY: SECRET,
  FACTORY_PANEL_ORIGIN: 'https://panel.example',
})

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table panel_person, business_request, push_sent, push_subscription, stage_event, task, ingress restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

async function subscribe(n: number) {
  return saveSubscription(
    getDb(),
    { endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'a', auth: 'b' } },
    'Mozilla/5.0 (X11; Linux) Chrome/120 Safari/537',
  )
}

async function waitingTask(n = 1) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: String(n),
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'c',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i.id,
      repository: 'paulo/app',
      issueNumber: n,
      issueTitle: 'x',
      stage: 'waiting',
    })
    .returning({ id: task.id })
  await db.insert(stageEvent).values({
    taskId: t.id,
    stage: 'waiting',

    detail: { question: 'Which database?' },
  })
  return t.id
}

const ok: PushSender = async () => ({ ok: true })
const pool = () => getPool()

describe('pushPass', () => {
  it('sends nothing without the keys', async () => {
    await subscribe(1)
    await waitingTask()
    const sender = vi.fn(ok)
    await pushPass({ db: getDb(), pool: pool(), config: null, sender })
    expect(sender).not.toHaveBeenCalled()
  })

  it('subscribing twice with one endpoint keeps one row', async () => {
    await subscribe(1)
    await subscribe(1)
    expect(await getDb().select().from(pushSubscription)).toHaveLength(1)
  })

  it('sends a waiting task once to each device, and a second pass sends none', async () => {
    await subscribe(1)
    await subscribe(2)
    await waitingTask()
    const sender = vi.fn(ok)
    const first = await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(first?.sent).toBe(2)
    expect(sender).toHaveBeenCalledTimes(2)
    expect(sender.mock.calls[0][1].body).toBe('Which database?')
    await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(sender).toHaveBeenCalledTimes(2)
  })

  it('removes an endpoint that answers 410 and still sends to the others', async () => {
    await subscribe(1)
    await subscribe(2)
    await waitingTask()
    const sender: PushSender = async (target) =>
      target.endpoint.endsWith('/1') ? { ok: false, status: 410, reason: 'gone' } : { ok: true }
    const result = await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(result).toMatchObject({ sent: 1, removed: 1 })
    const left = await getDb().select().from(pushSubscription)
    expect(left.map((s) => s.endpoint)).toEqual(['https://fcm.googleapis.com/fcm/send/2'])
  })

  it('retries a transient failure at the next pass and logs no key', async () => {
    await subscribe(1)
    await waitingTask()
    const log = vi.fn()
    const down: PushSender = async () => ({
      ok: false,
      status: 503,
      reason: 'push service answered 503',
    })
    await pushPass({ db: getDb(), pool: pool(), config, sender: down, log })
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET)
    const sender = vi.fn(ok)
    const again = await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(again?.sent).toBe(1)
  })

  it('does not send an item again when its task gets another event, and sends it again after it left', async () => {
    await subscribe(1)
    const id = await waitingTask()
    const sender = vi.fn(ok)
    await pushPass({ db: getDb(), pool: pool(), config, sender })
    await getDb()
      .insert(stageEvent)
      .values({ taskId: id, stage: 'waiting', detail: { question: 'Which database?' } })
    await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(sender).toHaveBeenCalledTimes(1)
    await getDb().update(task).set({ stage: 'intake' })
    await pushPass({ db: getDb(), pool: pool(), config, sender })
    await getDb().update(task).set({ stage: 'waiting' })
    await getDb()
      .insert(stageEvent)
      .values({ taskId: id, stage: 'waiting', detail: { question: 'Again?' } })
    await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(sender).toHaveBeenCalledTimes(2)
  })

  it('a device that subscribes after an item hears only what is new', async () => {
    await waitingTask()
    const late = await subscribe(9)
    await baselineSubscription(getDb(), late.id)
    const sender = vi.fn(ok)
    await pushPass({ db: getDb(), pool: pool(), config, sender })
    expect(sender).not.toHaveBeenCalled()
  })

  it('destroys the client when the unlock fails', async () => {
    await subscribe(1)
    const release = vi.fn()
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_unlock')) throw new Error('connection lost')
      return { rows: [{ taken: true }] }
    })
    const fake = { connect: async () => ({ query, release }) } as never
    await pushPass({ db: getDb(), pool: fake, config, sender: ok })
    expect(release).toHaveBeenCalledWith(true)
  })
})

const device = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${n}`,
  keys: { p256dh: 'a', auth: 'b' },
})
async function person(account: string, role: 'pm' | 'requester' = 'requester') {
  const [row] = await getDb()
    .insert(panelPerson)
    .values({ provider: 'github', account, label: account, role })
    .returning()
  return row.id
}

async function request(n: number, personId: number) {
  const id = await waitingTask(n)
  await getDb()
    .insert(businessRequest)
    .values({
      submissionId: String(n),
      repository: 'Paulo/App',
      issueNumber: n,
      title: 'Request ' + n,
      kind: 'feature',
      digest: 'digest',
      personId,
    })
  await ask(id, 1)
  return id
}
const ask = (taskId: number, n: number) =>
  getDb()
    .insert(question)
    .values({ taskId, body: 'Question ' + n, commentId: taskId + '-' + n, costUsd: 0 })
const register = (n: number, personId: number | null, allRequests = false) =>
  saveSubscription(getDb(), device(n), undefined, { personId, allRequests }, baselineSubscription)
const pass = (sender: PushSender) => pushPass({ db: getDb(), pool: pool(), config, sender })

describe('business request notifications', () => {
  it('isolates two requesters, their devices, PM scope and the owner across questions and releases', async () => {
    const db = getDb()
    const a = await person('a'),
      b = await person('b'),
      pm = await person('pm', 'pm')
    await register(1, a)
    await register(2, b)
    await register(3, a)
    await register(4, pm)
    await register(5, pm, true)
    const owner = await register(6, null)
    const first = await request(1, a)
    await request(2, b)
    await waitingTask(3)
    const sender = vi.fn(ok)
    await pass(sender)
    await pass(sender)
    const bodies = (n: number) =>
      sender.mock.calls
        .filter(([target]) => target.endpoint === device(n).endpoint)
        .map(([, payload]) => payload.body)
        .sort()
    expect(bodies(1)).toEqual(['Request 1'])
    expect(bodies(2)).toEqual(['Request 2'])
    expect(bodies(3)).toEqual(['Request 1'])
    expect(bodies(4)).toEqual([])
    expect(bodies(5)).toEqual(['Request 1', 'Request 2'])
    expect(bodies(6)).toEqual(['Which database?', 'Which database?', 'Which database?'])
    expect((await listDevices(db)).map((d) => d.id)).toEqual([owner.id])
    sender.mockClear()
    await sendTest({ db, config, sender })
    expect(sender).toHaveBeenCalledTimes(1)
    expect(sender.mock.calls[0][0].endpoint).toBe(device(6).endpoint)
    sender.mockClear()
    await db.update(panelPerson).set({ role: 'requester' }).where(eq(panelPerson.id, pm))
    await db.update(question).set({ answer: 'yes' }).where(eq(question.taskId, first))
    await pass(sender)
    expect(bodies(1)).toEqual([])
    await ask(first, 2)
    await pass(sender)
    expect(bodies(1)).toEqual(['Request 1'])
    sender.mockClear()
    await db.update(task).set({ stage: 'released' }).where(eq(task.id, first))
    await db
      .insert(stageEvent)
      .values({ taskId: first, stage: 'released', detail: { tag: 'v1', publishing: true } })
    await pass(sender)
    expect(bodies(1)).toEqual([])
    await db.insert(stageEvent).values({
      taskId: first,
      stage: 'released',
      detail: { tag: 'a@1.0.0, b@2.0.0', versions: ['a@1.0.0'] },
    })
    await pass(sender)
    await pass(sender)
    expect(bodies(1)).toEqual(['Request 1 — a@1.0.0'])
    expect(bodies(3)).toEqual(bodies(1))
    expect(bodies(2)).toEqual([])
    expect(bodies(5)).toEqual([])
  })

  it('rebinds an endpoint only with its keys, baselines the recipient and rejects stale removals', async () => {
    const db = getDb()
    const a = await person('a'),
      b = await person('b')
    const owner = await register(1, null)
    await request(1, a)
    const second = await request(2, b)
    const alice = await register(1, a)
    expect(alice.id).not.toBe(owner.id)
    const wrong = { ...device(1), keys: { p256dh: 'wrong', auth: 'wrong' } }
    await expect(
      saveSubscription(db, wrong, undefined, { personId: b, allRequests: false }),
    ).rejects.toThrow(SubscriptionMismatch)
    expect(await subscriptionStatus(db, wrong, a)).toEqual({ id: null })
    expect(await subscriptionStatus(db, device(1), b)).toEqual({ id: null })
    const bob = await register(1, b)
    expect(bob.id).not.toBe(alice.id)
    expect((await register(1, b)).id).toBe(bob.id)
    await removeSubscription(db, bob.endpoint, a)
    await removeSubscriptionById(db, bob.id)
    expect(await subscriptionStatus(db, device(1), b)).toEqual({
      id: bob.id,
      allRequests: false,
    })
    const sender = vi.fn(ok)
    await pass(sender)
    expect(sender).not.toHaveBeenCalled()
    await ask(second, 2)
    await pass(sender)
    expect(sender.mock.calls[0][1]).toMatchObject({ body: 'Request 2', subscriptionId: bob.id })
    await db.delete(panelPerson).where(eq(panelPerson.id, b))
    expect(await db.select().from(pushSubscription)).toEqual([])
    expect(await db.select().from(pushSent)).toEqual([])
  })

  it('stops an in-flight pass when a shared browser is reassigned between sends', async () => {
    const a = await person('a')
    const b = await person('b')
    await register(1, a)
    await request(1, a)
    await request(2, a)
    const sender = vi.fn(async () => {
      await register(1, b)
      return { ok: true } as const
    })
    await pass(sender)
    expect(sender).toHaveBeenCalledOnce()
    expect(await getDb().select().from(pushSent)).toEqual([])
  })

  it.each([404, 410])(
    'removes a gone person device (%i) and retries a temporary failure',
    async (status) => {
      const a = await person('a')
      await register(1, a)
      await register(2, a)
      await request(1, a)
      expect(
        await pass(async (target) => ({
          ok: false,
          status: target.endpoint === device(1).endpoint ? status : 503,
          reason: 'failed',
        })),
      ).toMatchObject({ removed: 1, failed: 1 })
      expect(await pass(ok)).toMatchObject({ sent: 1 })
    },
  )
})
