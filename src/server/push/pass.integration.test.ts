import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  businessRequest,
  panelPerson,
  question,
  ingress,
  pushSubscription,
  stageEvent,
  task,
} from '../db/schema'
import { POST as boardSubscribe } from '../routes/requests/push/subscribe'
import { POST as boardStatus } from '../routes/requests/push/status'
import { POST as boardUnsubscribe } from '../routes/requests/push/unsubscribe'
import { jobBackend } from '../factory/job-backend'

import { pushConfig } from './config'
import { baselineDevice, baselineSubscription, pushPass, sendTest } from './pass'
import type { PushSender } from './send'
import {
  listDevices,
  removeSubscription,
  removeSubscriptionById,
  saveSubscription,
  subscriptionStatus,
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
    'truncate table business_request, panel_person, push_sent, push_subscription, stage_event, task, ingress restart identity cascade',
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
      deliveryId: 'd' + n,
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
      issueTitle: 'request ' + n,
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

const browser = (n: number) => ({
  endpoint: 'https://fcm.googleapis.com/fcm/send/' + n,
  keys: { auth: 'b', p256dh: 'a' },
})
async function people() {
  return getDb()
    .insert(panelPerson)
    .values([
      { provider: 'github', account: '1', label: 'A', role: 'requester' },
      { provider: 'github', account: '2', label: 'B', role: 'requester' },
      { provider: 'github', account: '3', label: 'C', role: 'pm' },
    ])
    .returning()
}
async function requestFor(n: number, personId: number) {
  const id = await waitingTask(n)
  await getDb()
    .insert(businessRequest)
    .values({
      submissionId: String(n),
      repository: 'Paulo/app',
      issueNumber: n,
      personId,
      title: 'request ' + n,
      kind: 'bug',
      digest: 'x',
    })
  await getDb()
    .insert(question)
    .values({ taskId: id, body: 'Why?', commentId: String(n), costUsd: 0 })
  return id
}

it('isolates two requesters, multiple devices, the PM and the owner across passes', async () => {
  const db = getDb()
  const [a, b, pm] = await people()
  const owner = await subscribe(1)
  await saveSubscription(db, browser(2), undefined, a.id)
  await saveSubscription(db, browser(3), undefined, b.id)
  await saveSubscription(db, browser(4), undefined, pm.id, true)
  await saveSubscription(db, browser(5), undefined, a.id)
  const first = await requestFor(1, a.id)
  const second = await requestFor(2, b.id)
  const sender = vi.fn(ok)
  const deps = { db, pool: pool(), config, sender }
  await pushPass(deps)
  await pushPass(deps)
  const bodies = (n: number) =>
    sender.mock.calls
      .filter(([s]) => s.endpoint === browser(n).endpoint)
      .map(([, p]) => p.body)
      .sort()
  expect(bodies(1)).toEqual(['Which database?', 'Which database?'])
  expect(bodies(2)).toEqual(['request 1'])
  expect(bodies(3)).toEqual(['request 2'])
  expect(bodies(4)).toEqual(['request 1', 'request 2'])
  expect(bodies(5)).toEqual(['request 1'])
  expect((await listDevices(db)).map((d) => d.id)).toEqual([owner.id])
  sender.mockClear()
  await sendTest(deps)
  expect(sender).toHaveBeenCalledTimes(1)
  expect(sender.mock.calls[0][0].endpoint).toBe(owner.endpoint)
  sender.mockClear()
  await db.update(panelPerson).set({ role: 'requester' }).where(eq(panelPerson.id, pm.id))
  await db.update(question).set({ answer: 'yes' }).where(eq(question.taskId, first))
  await db.update(task).set({ stage: 'released' }).where(eq(task.id, second))
  await db
    .insert(stageEvent)
    .values({ taskId: second, stage: 'released', detail: { tag: 'v2.1.0' } })
  await pushPass(deps)
  expect(bodies(4)).toEqual([])
  expect(bodies(2)).toEqual([])
  expect(bodies(3)).toEqual(['request 2 — v2.1.0'])
  await db.insert(question).values({ taskId: first, body: 'Again?', commentId: '3', costUsd: 0 })
  await pushPass(deps)
  expect(bodies(2)).toEqual(['request 1'])
  expect(bodies(5)).toEqual(['request 1'])
})

it('transfers a browser atomically and baselines the new account only once', async () => {
  const db = getDb()
  const [a, b] = await people()
  const body = browser(1)
  const owner = await subscribe(1)
  const bind = (id: number) => saveSubscription(db, body, undefined, id, false, baselineDevice)
  const first = await bind(a.id)
  expect(first.id).not.toBe(owner.id)
  await requestFor(1, b.id)
  const next = await bind(b.id)
  expect(next.id).not.toBe(first.id)
  expect(await subscriptionStatus(db, body, a.id)).toEqual({ subscribed: false })
  expect(
    await subscriptionStatus(db, { ...body, keys: { ...body.keys, auth: 'wrong' } }, b.id),
  ).toEqual({ subscribed: false })
  await removeSubscription(db, body.endpoint, a.id)
  await removeSubscriptionById(db, next.id)
  expect(await subscriptionStatus(db, body, b.id)).toEqual({
    subscribed: true,
    id: next.id,
    allRequests: false,
  })
  await requestFor(2, b.id)
  expect((await bind(b.id)).id).toBe(next.id)
  const sender = vi.fn(ok)
  await pushPass({ db, pool: pool(), config, sender })
  expect(sender.mock.calls.map(([, p]) => p.body)).toEqual(['request 2'])
  await db.delete(panelPerson).where(eq(panelPerson.id, b.id))
  expect(await db.select().from(pushSubscription)).toHaveLength(0)
})

it.each([404, 410])('removes just the gone person device on %i', async (status) => {
  const db = getDb()
  const [a] = await people()
  await saveSubscription(db, browser(1), undefined, a.id)
  await saveSubscription(db, browser(2), undefined, a.id)
  await requestFor(1, a.id)
  const sender: PushSender = async (target) =>
    target.endpoint === browser(1).endpoint ? { ok: false, status, reason: 'gone' } : { ok: true }
  expect(await pushPass({ db, pool: pool(), config, sender })).toMatchObject({
    sent: 1,
    removed: 1,
  })
  expect((await db.select().from(pushSubscription)).map((s) => s.endpoint)).toEqual([
    browser(2).endpoint,
  ])
})

it.each([200, 410])(
  'ignores a late %i and stops sending when a device changes hands',
  async (status) => {
    const db = getDb()
    const [a, b] = await people()
    const old = await saveSubscription(db, browser(1), undefined, a.id)
    await requestFor(1, a.id)
    await requestFor(2, a.id)
    const sender = vi.fn<PushSender>(async () => {
      await saveSubscription(db, browser(1), undefined, b.id, false, baselineDevice)
      return status === 200 ? { ok: true } : { ok: false, status, reason: 'gone' }
    })
    await pushPass({ db, pool: pool(), config, sender })
    expect(sender).toHaveBeenCalledTimes(1)
    expect(sender.mock.calls[0][1].binding).toBe(old.id)
    const [current] = await db.select().from(pushSubscription)
    expect(current.personId).toBe(b.id)
    expect(current.lastSuccessAt).toBeNull()
  },
)

it('limits a PM to their own requests until opt-in and restores that limit on opt-out', async () => {
  const db = getDb()
  const [a, , pm] = await people()
  const scope = (all: boolean) =>
    saveSubscription(db, browser(1), undefined, pm.id, all, baselineDevice)
  const sender = vi.fn(ok)
  const deps = { db, pool: pool(), config, sender }
  await scope(false)
  await requestFor(1, a.id)
  await requestFor(2, pm.id)
  await pushPass(deps)
  await scope(true)
  await requestFor(3, a.id)
  await pushPass(deps)
  await scope(false)
  await requestFor(4, a.id)
  await pushPass(deps)
  expect(sender.mock.calls.map(([, payload]) => payload.body)).toEqual(['request 2', 'request 3'])
  expect(sender.mock.calls[1][1].requiresPm).toBe(true)
})

it('binds the board routes to the authenticated subject when the same browser signs in again', async () => {
  const [a, b] = await people()
  const call = (route: { handler: unknown }, id: number) => {
    const handler = route.handler as (input: unknown) => Promise<unknown>
    return handler({
      ctx: { subject: { id: 'person:' + id, role: 'requester' } },
      request: new Request('https://panel.example'),
      body: { ...browser(1), allRequests: false },
    })
  }
  vi.stubEnv('FACTORY_PUSH_PUBLIC_KEY', 'pub')
  vi.stubEnv('FACTORY_PUSH_PRIVATE_KEY', SECRET)
  vi.stubEnv('FACTORY_PANEL_ORIGIN', 'https://panel.example')
  try {
    await call(boardSubscribe, a.id)
    expect(await call(boardStatus, a.id)).toMatchObject({ subscribed: true })
    expect(await call(boardStatus, b.id)).toEqual({ subscribed: false })
    await call(boardSubscribe, b.id)
    expect(await call(boardStatus, a.id)).toEqual({ subscribed: false })
    expect(await call(boardUnsubscribe, a.id)).toEqual({ ok: false })
    expect(await call(boardStatus, b.id)).toMatchObject({ subscribed: true })
    expect(await call(boardUnsubscribe, b.id)).toEqual({ ok: true })
    expect(await call(boardStatus, b.id)).toEqual({ subscribed: false })
  } finally {
    vi.unstubAllEnvs()
  }
})
