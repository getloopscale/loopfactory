import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  businessRequest,
  panelPerson,
  question,
  ingress,
  pushSubscription,
  pushSent,
  stageEvent,
  task,
} from '../db/schema'
import { settingStore } from '../factory/assist-provider'
import { jobBackend } from '../factory/job-backend'

import { requestItems } from './business'
import { pushConfig } from './config'
import { baselineSubscription, pushPass, sendTest } from './pass'
import { PushAction, pushAction } from './subscription'
import type { PushSender } from './send'
import {
  listDevices,
  removeSubscription,
  removeSubscriptionById,
  saveSubscription,
  subscriptionFor,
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
      deliveryId: `d${n}`,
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
    expect(sender.mock.calls[0][1]).toEqual({ subscriptionId: 1, deliveryId: 1 })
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
    await baselineSubscription(getDb(), late)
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

const device = (id: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
  keys: { p256dh: 'a', auth: 'b' },
})
const alice = { id: 'person:1', role: 'requester' }
const bob = { id: 'person:2', role: 'requester' }

describe('board delivery', () => {
  beforeEach(async () => {
    vi.stubEnv('FACTORY_PUSH_PUBLIC_KEY', 'pub')
    vi.stubEnv('FACTORY_PUSH_PRIVATE_KEY', SECRET)
    vi.stubEnv('FACTORY_PANEL_ORIGIN', 'https://panel.example')
    await getDb()
      .insert(panelPerson)
      .values([
        { provider: 'github', account: '1', label: 'Alice', role: 'requester' },
        { provider: 'github', account: '2', label: 'Bob', role: 'requester' },
        { provider: 'github', account: '3', label: 'PM', role: 'pm' },
      ])
  })
  afterEach(() => vi.unstubAllEnvs())

  async function request(n: number) {
    const id = await waitingTask(n)
    await getDb()
      .insert(businessRequest)
      .values({
        submissionId: String(n),
        repository: 'Paulo/app',
        issueNumber: n,
        personId: n,
        kind: 'feature',
        title: 'request',
        digest: 'd',
      })
    await getDb()
      .insert(question)
      .values({ taskId: id, body: 'Which database?', commentId: String(n), costUsd: 0 })
    return id
  }

  it.each(['request', 'inbox', 'alert', 'test'])(
    'retries an unacknowledged %s reference and stops after display',
    async (kind) => {
      const db = getDb()
      const owner = { id: 'owner' }
      const subject = kind === 'request' ? alice : owner
      const sub = await saveSubscription(db, device(1), undefined, kind === 'request' ? 1 : null)
      const sender = vi.fn(ok)
      const pass = () => pushPass({ db, pool: pool(), config, sender })
      const store = settingStore(() => db)
      try {
        if (kind === 'alert')
          for (let i = 0; i < 3; i++) await store.refused('openrouter', new Date(), 'auth')
        if (kind === 'inbox') await waitingTask()
        if (kind === 'request') await request(1)
        if (kind === 'test') await sendTest({ db, config, sender })
        else await pass()
        expect(sender).toHaveBeenCalledOnce()
        const ref = sender.mock.calls[0][1]
        expect(ref).toEqual({ subscriptionId: sub.id, deliveryId: expect.any(Number) })
        if (!('deliveryId' in ref)) throw new Error('missing reference')
        const display = { push: 'display' as const, device: device(1), ...ref }
        expect(await pushAction(db, bob, display)).toMatchObject({ status: 403 })
        expect((await pass())?.sent).toBe(0)
        await db.update(pushSent).set({ retryAt: new Date(0) })
        expect((await pass())?.sent).toBe(1)
        expect(sender.mock.calls[1][1]).toEqual(ref)
        expect(await pushAction(db, subject, display)).toMatchObject({
          title: expect.any(String),
          body: expect.any(String),
        })
        expect(await pushAction(db, bob, { ...display, push: 'ack' })).toMatchObject({
          status: 403,
        })
        expect(
          await pushAction(db, subject, PushAction.parse({ ...display, push: 'ack' })),
        ).toMatchObject({ ok: true })
        expect(await pushAction(db, subject, display)).toMatchObject({ status: 403 })
        expect((await pass())?.sent).toBe(0)
        expect(await subscriptionFor(db, device(1), sub.personId)).toBeDefined()
      } finally {
        if (kind === 'alert') await store.accepted('openrouter', new Date(Date.now() + 1000))
      }
    },
  )

  it('holds no item for a released task with no request, and one once its issue has a request (#1980)', async () => {
    const db = getDb()
    const id = await waitingTask(5)
    await db.update(task).set({ stage: 'released' }).where(eq(task.id, id))
    await db.insert(stageEvent).values({ taskId: id, stage: 'released', detail: { tag: 'v1.0.0' } })
    expect(await requestItems(db)).toEqual([])
    await db.insert(businessRequest).values({
      submissionId: '5',
      repository: 'Paulo/app',
      issueNumber: 5,
      personId: 1,
      kind: 'feature',
      title: 'request',
      digest: 'd',
    })
    expect(await requestItems(db)).toMatchObject([{ taskId: id, versions: ['v1.0.0'] }])
  })

  it('keeps an early display acknowledgement when the provider response arrives late', async () => {
    const db = getDb()
    await subscribe(1)
    await waitingTask()
    const sender: PushSender = async (_, ref) => {
      if (!('deliveryId' in ref)) throw new Error('missing reference')
      const display = { push: 'display' as const, device: device(1), ...ref }
      expect(await pushAction(db, { id: 'owner' }, display)).toMatchObject({
        body: 'Which database?',
      })
      await pushAction(db, { id: 'owner' }, { ...display, push: 'ack' })
      return { ok: false, status: 503, reason: 'response lost' }
    }
    await pushPass({ db, pool: pool(), config, sender, log: vi.fn() })
    expect((await pushPass({ db, pool: pool(), config, sender: ok }))?.sent).toBe(0)
  })

  it('isolates two requesters, two devices, the opt-in PM and the owner across passes', async () => {
    const db = getDb()
    await subscribe(9)
    for (const [n, person] of [
      [1, 1],
      [2, 2],
      [3, 1],
      [4, 3],
      [5, 3],
    ]) {
      await saveSubscription(db, device(n), undefined, person, n === 5, baselineSubscription)
    }
    const sender = vi.fn(ok)
    const pass = () => pushPass({ db, pool: pool(), config, sender })
    const first = await request(1)
    await request(2)
    await pass()
    await pass()
    const deliveries = await db.select().from(pushSent)
    const sent = sender.mock.calls.map(([target, ref]) => [
      target.endpoint.split('/').pop(),
      'deliveryId' in ref && deliveries.find((row) => row.id === ref.deliveryId)?.identity,
    ])
    expect(sent.sort()).toEqual(
      [
        ['9', '1:question'],
        ['9', '2:question'],
        ['1', 'request:1:answer:1'],
        ['2', 'request:2:answer:2'],
        ['3', 'request:1:answer:1'],
        ['5', 'request:1:answer:1'],
        ['5', 'request:2:answer:2'],
      ].sort(),
    )
    expect(await listDevices(db)).toHaveLength(1)
    expect(await sendTest({ db, config, sender: ok })).toMatchObject({ sent: 1 })
    const show = {
      push: 'display' as const,
      device: device(1),
      subscriptionId: 2,
      deliveryId: deliveries.find((row) => row.subscriptionId === 2)!.id,
    }
    expect(await pushAction(db, alice, show)).toMatchObject({ title: 'Needs your answer' })
    expect(await pushAction(db, bob, show)).toMatchObject({ status: 403 })
    expect(
      await pushAction(db, alice, {
        ...show,
        deliveryId: deliveries.find((row) => row.subscriptionId === 3)!.id,
      }),
    ).toMatchObject({
      status: 403,
    })
    expect(
      await pushAction(
        db,
        { id: 'owner' },
        {
          ...show,
          device: device(9),
          subscriptionId: 1,
          deliveryId: deliveries.find(
            (row) => row.subscriptionId === 1 && row.identity === '1:question',
          )!.id,
        },
      ),
    ).toMatchObject({ body: 'Which database?' })
    await db.update(panelPerson).set({ role: 'requester' }).where(eq(panelPerson.id, 3))
    await db.update(question).set({ answer: 'yes' })
    expect(await pushAction(db, alice, show)).toMatchObject({ status: 403 })
    await db.update(task).set({ stage: 'released' }).where(eq(task.id, first))
    for (const detail of [
      { publishing: true, tag: 'v1' },
      { published: false, tag: 'v1' },
    ]) {
      await db.insert(stageEvent).values({ taskId: first, stage: 'released', detail })
      expect((await pass())?.sent).toBe(0)
    }
    await db.insert(stageEvent).values({
      taskId: first,
      stage: 'released',
      detail: { tag: 'app@1.2.3, other@2', versions: ['app@1.2.3'] },
    })
    expect((await pass())?.sent).toBe(2)
    expect(
      await pushAction(db, alice, {
        ...show,
        deliveryId: (await db.select().from(pushSent).where(eq(pushSent.subscriptionId, 2)))[0].id,
      }),
    ).toMatchObject({
      title: 'Live',
      body: 'x — app@1.2.3',
    })
    expect((await pass())?.sent).toBe(0)
  })

  it('checks device keys, changes ownership only on opt-in and baselines the replacement', async () => {
    const db = getDb()
    const old = await subscribe(1)
    const d = device(1)
    await request(2)
    const status = { push: 'status' as const, owner: false, device: d }
    expect(await pushAction(db, alice, status)).toMatchObject({ subscribed: false })
    await pushAction(db, alice, { push: 'subscribe', device: d, allRequests: false })
    expect(await pushAction(db, alice, status)).toMatchObject({ subscribed: true })
    expect(
      await pushAction(db, alice, {
        ...status,
        device: { ...d, keys: { ...d.keys, auth: 'different' } },
      }),
    ).toMatchObject({ subscribed: false })
    const a = await subscriptionFor(db, d, 1)
    expect(a.id).not.toBe(old.id)
    expect(await removeSubscriptionById(db, a.id)).toEqual([])
    expect(await removeSubscription(db, d.endpoint)).toEqual([])
    expect(await subscriptionFor(db, d, 1)).toBeDefined()
    await pushAction(db, bob, { push: 'subscribe', device: d, allRequests: false })
    expect(await pushAction(db, alice, { push: 'unsubscribe', device: d })).toMatchObject({
      status: 403,
    })
    expect(await pushAction(db, alice, status)).toMatchObject({ subscribed: false })
    expect(await pushAction(db, bob, status)).toMatchObject({ subscribed: true })
    expect((await pushPass({ db, pool: pool(), config, sender: ok }))?.sent).toBe(0)
    await subscribe(1)
    expect(await listDevices(db)).toHaveLength(1)
    expect(await subscriptionFor(db, d, 2)).toBeUndefined()
  })

  it.each([404, 410])(
    'removes only the gone device on %i, even during transfer',
    async (status) => {
      const db = getDb()
      await saveSubscription(db, device(1), undefined, 1)
      await saveSubscription(db, device(2), undefined, 1)
      await request(1)
      await pushPass({
        db,
        pool: pool(),
        config,
        sender: async (target) => {
          if (target.endpoint === device(1).endpoint)
            await saveSubscription(db, device(1), undefined, 2)
          return { ok: false, status, reason: 'gone' }
        },
      })
      expect(await subscriptionFor(db, device(1), 2)).toBeDefined()
      expect(await subscriptionFor(db, device(2), 1)).toBeUndefined()
    },
  )

  it('notifies again for a later question and drops the device when its person is removed', async () => {
    const db = getDb()
    const id = await request(1)
    await saveSubscription(db, device(1), undefined, 1, false, baselineSubscription)
    const pass = () => pushPass({ db, pool: pool(), config, sender: ok })
    expect((await pass())?.sent).toBe(0)
    await db.update(question).set({ answer: 'yes' })
    expect((await pass())?.sent).toBe(0)
    await db.insert(question).values({ taskId: id, body: 'Where?', commentId: '2', costUsd: 0 })
    expect((await pass())?.sent).toBe(1)
    expect((await pass())?.sent).toBe(0)
    await db.delete(panelPerson).where(eq(panelPerson.id, 1))
    expect(await db.select().from(pushSubscription)).toEqual([])
  })
})
