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
import { GET as me } from '../routes/panel/me'
import { POST as ownerSubscribe } from '../routes/panel/push/subscribe'
import { POST as boardSubscribe } from '../routes/requests/push/subscribe'
import { POST as boardStatus } from '../routes/requests/push/status'
import { POST as boardUnsubscribe } from '../routes/requests/push/unsubscribe'
import { AUTH_REFUSALS_IN_FORCE, settingStore } from '../factory/assist-provider'
import { jobBackend } from '../factory/job-backend'

import { pushConfig } from './config'
import { baselineDevice, baselineSubscription, pushPass, sendTest } from './pass'
import type { PushSender } from './send'
import {
  deliveredTo,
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
  const call = (route: { handler: unknown }, id: number, binding?: number) => {
    const handler = route.handler as (input: unknown) => Promise<unknown>
    return handler({
      ctx: { subject: { id: 'person:' + id, role: 'requester' } },
      request: new Request('https://panel.example'),
      body: binding === undefined ? { ...browser(1), allRequests: false } : { id: binding },
    })
  }
  vi.stubEnv('FACTORY_PUSH_PUBLIC_KEY', 'pub')
  vi.stubEnv('FACTORY_PUSH_PRIVATE_KEY', SECRET)
  vi.stubEnv('FACTORY_PANEL_ORIGIN', 'https://panel.example')
  try {
    await call(boardSubscribe, a.id)
    expect(await call(boardStatus, a.id)).toMatchObject({ subscribed: true })
    expect(await call(boardStatus, b.id)).toEqual({ subscribed: false })
    const { id } = (await call(boardSubscribe, b.id)) as { id: number }
    expect(await call(boardStatus, a.id)).toEqual({ subscribed: false })
    expect(await call(boardUnsubscribe, a.id, id)).toEqual({ ok: false })
    expect(await call(boardStatus, b.id)).toMatchObject({ subscribed: true })
    expect(await call(boardUnsubscribe, b.id, id)).toEqual({ ok: true })
    expect(await call(boardStatus, b.id)).toEqual({ subscribed: false })
  } finally {
    vi.unstubAllEnvs()
  }
})

it.each(['owner to person', 'person to person', 'person to owner'])(
  'requires both existing keys for %s transfer',
  async (direction) => {
    const db = getDb()
    const [a, b] = await people()
    const from = direction.startsWith('owner') ? null : a.id
    const to = direction.endsWith('owner') ? null : b.id
    const original = await saveSubscription(db, browser(1), undefined, from)
    await requestFor(1, a.id)
    await pushPass({ db, pool: pool(), config, sender: ok })
    const history = await deliveredTo(db, original.id)
    expect(history).toHaveLength(1)
    const route = to === null ? ownerSubscribe : boardSubscribe
    const handler = route.handler as unknown as (input: unknown) => Promise<unknown>
    const claim = (keys: ReturnType<typeof browser>['keys']) =>
      handler({
        ctx: { subject: to === null ? { id: 'owner' } : { id: 'person:' + to, role: 'requester' } },
        request: new Request('https://panel.example'),
        body: { ...browser(1), keys, allRequests: false },
      })
    vi.stubEnv('FACTORY_PUSH_PUBLIC_KEY', 'pub')
    vi.stubEnv('FACTORY_PUSH_PRIVATE_KEY', SECRET)
    vi.stubEnv('FACTORY_PANEL_ORIGIN', 'https://panel.example')
    try {
      for (const key of ['auth', 'p256dh']) {
        const rejection = await claim({ ...browser(1).keys, [key]: 'unrelated' })
        expect(await db.select().from(pushSubscription)).toMatchObject([
          { id: original.id, personId: from, ...browser(1).keys },
        ])
        expect(await deliveredTo(db, original.id)).toEqual(history)
        expect(rejection).toMatchObject({ status: 409 })
        expect(await (rejection as Response).json()).toEqual({
          error: 'Subscription could not be verified',
        })
      }
      await claim(browser(1).keys)
      expect(await subscriptionStatus(db, browser(1), to)).toMatchObject({ subscribed: true })
      expect(await subscriptionStatus(db, browser(1), from)).toEqual({ subscribed: false })
      expect(await deliveredTo(db, original.id)).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  },
)

it('keeps a PM baseline and delivered questions through demotion and restoration', async () => {
  const db = getDb()
  const [a, , pm] = await people()
  const live = await requestFor(1, a.id)
  await db.update(task).set({ stage: 'released' }).where(eq(task.id, live))
  await db.insert(stageEvent).values({ taskId: live, stage: 'released', detail: { tag: 'v1.0.0' } })
  const device = await saveSubscription(db, browser(1), undefined, pm.id, true, baselineDevice)
  const waiting = await requestFor(2, a.id)
  const sender = vi.fn(ok)
  const deps = { db, pool: pool(), config, sender }
  await pushPass(deps)
  expect(sender.mock.calls.map(([, p]) => p.body)).toEqual(['request 2'])
  const before = await deliveredTo(db, device.id)
  expect(before).toHaveLength(2)
  await db.update(panelPerson).set({ role: 'requester' }).where(eq(panelPerson.id, pm.id))
  await pushPass(deps)
  await db.update(panelPerson).set({ role: 'pm' }).where(eq(panelPerson.id, pm.id))
  await pushPass(deps)
  expect(sender).toHaveBeenCalledTimes(1)
  expect((await deliveredTo(db, device.id)).sort()).toEqual(before.sort())
  await db.update(question).set({ answer: 'yes' }).where(eq(question.taskId, waiting))
  await pushPass(deps)
  expect(await deliveredTo(db, device.id)).toHaveLength(1)
  await db
    .insert(question)
    .values({ taskId: waiting, body: 'Another?', commentId: '3', costUsd: 0 })
  await pushPass(deps)
  expect(sender).toHaveBeenCalledTimes(2)
})

it('keeps provider alerts and device removal scoped to the owner alongside a board subscription', async () => {
  const db = getDb()
  const [a] = await people()
  const owner = await subscribe(1)
  const person = await saveSubscription(db, browser(2), undefined, a.id)
  await removeSubscription(db, person.endpoint)
  await removeSubscriptionById(db, person.id)
  await removeSubscription(db, owner.endpoint, a.id)
  expect(await subscriptionStatus(db, browser(2), a.id)).toMatchObject({ id: person.id })
  expect((await listDevices(db)).map((d) => d.id)).toEqual([owner.id])
  const refusals = settingStore(() => db)
  const at = new Date()
  try {
    for (let i = 0; i < AUTH_REFUSALS_IN_FORCE; i++) await refusals.refused('anthropic', at, 'auth')
    const sender = vi.fn(ok)
    const deps = { db, pool: pool(), config, sender }
    await pushPass(deps)
    await pushPass(deps)
    expect(sender).toHaveBeenCalledTimes(1)
    expect(sender.mock.calls[0][0].endpoint).toBe(owner.endpoint)
    expect(sender.mock.calls[0][1]).toMatchObject({ tag: 'assist-anthropic', binding: owner.id })
  } finally {
    await refusals.accepted('anthropic', new Date(at.getTime() + 1))
  }
})

it('a delayed disable can remove only the binding shown by status', async () => {
  const db = getDb()
  const [a, b] = await people()
  const first = await saveSubscription(db, browser(1), undefined, a.id)
  const next = await saveSubscription(db, browser(1), undefined, b.id)
  const remove = boardUnsubscribe.handler as unknown as (input: unknown) => Promise<unknown>
  const disable = (id: number) =>
    remove({ ctx: { subject: { id: 'person:' + b.id, role: 'requester' } }, body: { id } })
  expect(await disable(first.id)).toEqual({ ok: false })
  expect(await subscriptionStatus(db, browser(1), b.id)).toMatchObject({ id: next.id })
  expect(await disable(next.id)).toEqual({ ok: true })
})

it('returns only the signed-in account’s permitted push bindings with the session', async () => {
  const db = getDb()
  const [a, b, pm] = await people()
  const owner = await subscribe(1)
  const device = await saveSubscription(db, browser(2), undefined, a.id)
  const manager = await saveSubscription(db, browser(3), undefined, pm.id, true)
  const read = (subject: unknown) =>
    (me.handler as unknown as (input: unknown) => Promise<{ pushBindings?: unknown }>)({
      ctx: { subject },
    })
  vi.stubEnv('GITHUB_APP_ID', '')
  try {
    expect((await read({ id: 'owner' })).pushBindings).toEqual([
      { id: owner.id, allRequests: false },
    ])
  } finally {
    vi.unstubAllEnvs()
  }
  expect((await read({ id: 'person:' + a.id, role: 'requester' })).pushBindings).toEqual([
    { id: device.id, allRequests: false },
  ])
  expect((await read({ id: 'person:' + b.id, role: 'requester' })).pushBindings).toEqual([])
  expect((await read({ id: 'person:' + pm.id, role: 'pm' })).pushBindings).toEqual([
    { id: manager.id, allRequests: true },
  ])
  expect((await read({ id: 'person:' + pm.id, role: 'requester' })).pushBindings).toEqual([
    { id: manager.id, allRequests: false },
  ])
  expect((await read({ id: 'person:' + pm.id, role: 'viewer' })).pushBindings ?? []).toEqual([])
  expect((await read(null)).pushBindings ?? []).toEqual([])
})
