import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  businessRequest,
  ingress,
  panelPerson,
  pushSent,
  pushSubscription,
  stageEvent,
  task,
} from '../db/schema'
import { jobBackend } from '../factory/job-backend'

import { pushConfig } from './config'
import { baselineSubscription, pushPass, sendTest, subscribeDevice } from './pass'
import type { PushSender } from './send'
import { isSubscribed, listDevices, saveSubscription, setEveryRequest } from './store'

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
    'truncate table push_sent, push_subscription, business_request, panel_person, stage_event, task, ingress restart identity cascade',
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

async function waitingTask() {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: 'd1',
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
      issueNumber: 1,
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

describe('pushPass for the people on the board (#1196)', () => {
  const UA = 'Mozilla/5.0 (iPhone) Safari/604'
  const endpoint = (n: number) => `https://fcm.googleapis.com/fcm/send/p${n}`

  async function person(account: string, role: 'requester' | 'pm') {
    const [row] = await getDb()
      .insert(panelPerson)
      .values({ provider: 'github', account, label: account, role })
      .returning({ id: panelPerson.id })
    return row.id
  }

  const device = (n: number, owner: number | null) =>
    subscribeDevice(getDb(), { endpoint: endpoint(n), keys: { p256dh: 'a', auth: 'b' } }, UA, owner)

  /** A request `personId` created, on issue `issueNumber`, with its task at the last of `events`. */
  async function request(
    personId: number,
    issueNumber: number,
    events: { stage: string; detail?: Record<string, unknown> }[],
  ) {
    const db = getDb()
    await db.insert(businessRequest).values({
      submissionId: `s-${issueNumber}`,
      repository: 'paulo/app',
      issueNumber,
      personId,
      kind: 'bug',
      title: `Request ${issueNumber}`,
      digest: 'd',
    })
    const [i] = await db
      .insert(ingress)
      .values({
        deliveryId: `d-${issueNumber}`,
        event: 'issues',
        repository: 'paulo/app',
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
        issueNumber,
        issueTitle: `Request ${issueNumber}`,
        stage: events.at(-1)!.stage as never,
      })
      .returning({ id: task.id })
    for (const e of events)
      await db
        .insert(stageEvent)
        .values({ taskId: t.id, stage: e.stage as never, detail: e.detail ?? null })
    return t.id
  }

  const waiting = [{ stage: 'intake' }, { stage: 'waiting', detail: { question: 'Which?' } }]
  const live = [
    { stage: 'intake' },
    { stage: 'done', detail: { mergedSha: 'm' } },
    { stage: 'released', detail: { tag: 'v1.4.0' } },
  ]

  /** What each endpoint was sent, by its number. */
  function recorder() {
    const got = new Map<string, { title: string; body: string }[]>()
    const sender = vi.fn<PushSender>(async (target, payload) => {
      const list = got.get(target.endpoint) ?? []
      list.push({ title: payload.title, body: payload.body })
      got.set(target.endpoint, list)
      return { ok: true }
    })
    return { sender, of: (n: number) => got.get(endpoint(n)) ?? [] }
  }

  const pass = (sender: PushSender) => pushPass({ db: getDb(), pool: pool(), config, sender })

  it("never sends a requester's device a push about another person's request", async () => {
    const alice = await person('alice', 'requester')
    const bob = await person('bob', 'requester')
    await device(1, alice)
    await device(2, bob)
    await device(3, null)
    await request(alice, 10, waiting)
    await request(bob, 11, live)
    const { sender, of } = recorder()
    await pass(sender)
    expect(of(1)).toEqual([{ title: 'Your request needs your answer', body: 'Request 10' }])
    expect(of(2)).toEqual([
      { title: 'Your request is live', body: 'Request 11: shipped in v1.4.0' },
    ])
    // The owner's device gets the inbox as before, and nothing of the board.
    expect(of(3)).toEqual([{ title: 'A task asks a question', body: 'Which?' }])
  })

  it('sends a PM their own requests, and every one once they choose so', async () => {
    const alice = await person('alice', 'requester')
    const pm = await person('pm', 'pm')
    await device(1, pm)
    await request(alice, 10, waiting)
    await request(pm, 11, live)
    const { sender, of } = recorder()
    await pass(sender)
    expect(of(1).map((m) => m.body)).toEqual(['Request 11: shipped in v1.4.0'])
    await setEveryRequest(getDb(), pm, true)
    await pass(sender)
    expect(of(1).map((m) => m.title)).toEqual([
      'Your request is live',
      'A request needs your answer',
    ])
  })

  it('ignores the choice of every request once the PM is a requester', async () => {
    const alice = await person('alice', 'requester')
    const pm = await person('pm', 'requester')
    await setEveryRequest(getDb(), pm, true)
    await device(1, pm)
    await request(alice, 10, waiting)
    const { sender, of } = recorder()
    await pass(sender)
    expect(of(1)).toEqual([])
  })

  it('sends an item once per device, again after it left and came back, and deletes a gone device', async () => {
    const alice = await person('alice', 'requester')
    await device(1, alice)
    await device(2, alice)
    const id = await request(alice, 10, waiting)
    const { sender, of } = recorder()
    await pass(sender)
    await pass(sender)
    expect(of(1)).toHaveLength(1)
    expect(of(2)).toHaveLength(1)
    await getDb().update(task).set({ stage: 'intake' }).where(eq(task.id, id))
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'intake' })
    await pass(sender)
    await getDb().update(task).set({ stage: 'waiting' }).where(eq(task.id, id))
    await getDb().insert(stageEvent).values({ taskId: id, stage: 'waiting' })
    const gone: PushSender = async (target, payload) =>
      target.endpoint === endpoint(2)
        ? { ok: false, status: 404, reason: 'gone' }
        : sender(target, payload)
    expect(await pass(gone)).toMatchObject({ sent: 1, removed: 1 })
    expect(of(1)).toHaveLength(2)
    const left = await getDb().select().from(pushSubscription)
    expect(left.map((s) => s.endpoint)).toEqual([endpoint(1)])
  })

  it('a device subscribed while a request waits hears only what is new', async () => {
    const alice = await person('alice', 'requester')
    await request(alice, 10, waiting)
    await device(1, alice)
    const { sender, of } = recorder()
    await pass(sender)
    expect(of(1)).toEqual([])
  })

  it('gives a browser to whoever subscribed it last, and that one hears only their own', async () => {
    const alice = await person('alice', 'requester')
    const bob = await person('bob', 'requester')
    await device(1, alice)
    await request(alice, 10, waiting)
    const { sender, of } = recorder()
    await pass(sender)
    expect(of(1)).toHaveLength(1)
    await device(1, bob)
    expect(await isSubscribed(getDb(), endpoint(1), alice)).toBe(false)
    expect(await isSubscribed(getDb(), endpoint(1), bob)).toBe(true)
    await request(alice, 12, waiting)
    await request(bob, 11, waiting)
    await pass(sender)
    expect(of(1).map((m) => m.body)).toEqual(['Request 10', 'Request 11'])
    expect(await getDb().select().from(pushSubscription)).toHaveLength(1)
  })

  /** What the push record holds for an endpoint, whoever holds it. */
  const sentTo = async (n: number) =>
    (
      await getDb()
        .select({ identity: pushSent.identity })
        .from(pushSent)
        .innerJoin(pushSubscription, eq(pushSubscription.id, pushSent.subscriptionId))
        .where(eq(pushSubscription.endpoint, endpoint(n)))
    ).map((r) => r.identity)

  it('never sends a browser another person took during the pass what was meant for its previous holder', async () => {
    const alice = await person('alice', 'requester')
    const bob = await person('bob', 'requester')
    await device(1, alice)
    await device(2, alice)
    await request(alice, 10, waiting)
    const { sender: record, of } = recorder()
    // Bob signs in on the second browser and turns notifications on while the pass sends to the first.
    const sender = vi.fn<PushSender>(async (target, payload) => {
      if (target.endpoint === endpoint(1)) await device(2, bob)
      return record(target, payload)
    })
    await pass(sender)
    expect(of(1).map((m) => m.body)).toEqual(['Request 10'])
    expect(of(2)).toEqual([])
    expect(await sentTo(2)).toEqual([])
    expect(await isSubscribed(getDb(), endpoint(2), bob)).toBe(true)
    await request(bob, 11, waiting)
    await pass(record)
    expect(of(2).map((m) => m.body)).toEqual(['Request 11'])
  })

  it('never sends the inbox or a test to a browser a person took from the owner during the pass', async () => {
    const alice = await person('alice', 'requester')
    await device(3, null)
    await device(4, null)
    await waitingTask()
    const { sender: record, of } = recorder()
    const takeFourth: PushSender = async (target, payload) => {
      if (target.endpoint === endpoint(3)) await device(4, alice)
      return record(target, payload)
    }
    await pass(takeFourth)
    expect(of(3)).toHaveLength(1)
    expect(of(4)).toEqual([])
    expect(await sentTo(4)).toEqual([])

    await device(4, null)
    const gone: PushSender = async (target, payload) => {
      if (target.endpoint === endpoint(3)) await device(4, alice)
      return target.endpoint === endpoint(4)
        ? { ok: false, status: 410, reason: 'gone' }
        : record(target, payload)
    }
    expect(await sendTest({ db: getDb(), config, sender: gone })).toMatchObject({
      sent: 1,
      removed: 0,
    })
    expect(await isSubscribed(getDb(), endpoint(4), alice)).toBe(true)
  })

  it('sends a PM made a requester during the pass nothing more of the requests of others', async () => {
    const alice = await person('alice', 'requester')
    const pm = await person('pm', 'pm')
    await setEveryRequest(getDb(), pm, true)
    await device(1, pm)
    await device(2, pm)
    await request(alice, 10, waiting)
    const { sender: record, of } = recorder()
    const sender: PushSender = async (target, payload) => {
      if (target.endpoint === endpoint(1))
        await getDb().update(panelPerson).set({ role: 'requester' }).where(eq(panelPerson.id, pm))
      return record(target, payload)
    }
    await pass(sender)
    expect(of(1)).toHaveLength(1)
    expect(of(2)).toEqual([])
    await pass(record)
    expect(of(2)).toEqual([])
  })

  it('makes a change of hands wait for the delivery under way, and forget what it recorded', async () => {
    const alice = await person('alice', 'requester')
    const bob = await person('bob', 'requester')
    await device(1, alice)
    await request(alice, 10, waiting)
    let transfer: Promise<unknown> | undefined
    let done = false
    const sender: PushSender = async () => {
      transfer = device(1, bob).then(() => (done = true))
      await new Promise((resolve) => setTimeout(resolve, 200))
      // Bob's subscription waits for the row this delivery holds.
      expect(done).toBe(false)
      return { ok: true }
    }
    expect(await pass(sender)).toMatchObject({ sent: 1 })
    await transfer
    expect(await isSubscribed(getDb(), endpoint(1), bob)).toBe(true)
    // What Alice was told is not what Bob was told: the record of it is gone with her.
    expect(await sentTo(1)).toEqual([])
  })

  it("keeps a person's devices out of the owner's list and test, and drops them with the person", async () => {
    const alice = await person('alice', 'requester')
    await device(1, alice)
    await device(2, null)
    expect((await listDevices(getDb())).map((d) => d.id)).toHaveLength(1)
    const sender = vi.fn(ok)
    expect(await sendTest({ db: getDb(), config, sender })).toMatchObject({ sent: 1 })
    expect(sender.mock.calls[0][0].endpoint).toBe(endpoint(2))
    await getDb().delete(panelPerson).where(eq(panelPerson.id, alice))
    const left = await getDb().select().from(pushSubscription)
    expect(left.map((s) => s.endpoint)).toEqual([endpoint(2)])
  })
})
