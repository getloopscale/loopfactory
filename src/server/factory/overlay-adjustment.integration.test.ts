import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { AdjustmentProposer } from '../../shared/overlay'
import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  configurationRevision,
  ingress,
  overlayAdjustment,
  repository,
  stageEvent,
  task,
} from '../db/schema'
import { loadOverlay, overlaidInstructions } from './overlay'
import {
  applyAdjustment,
  measureAdjustments,
  proposeAdjustment,
  UNDONE_BY_OWNER,
  type Proposal,
} from './overlay-adjustment-store'
import { undoAdjustmentByOwner } from '../panel/overlay-adjustments'

const owner: AdjustmentProposer = { kind: 'person', name: 'owner' }
const specialist: AdjustmentProposer = { kind: 'specialist', name: 'tester' }

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table overlay_adjustment, configuration_revision, repository, task, ingress restart identity cascade',
  )
})
afterAll(async () => {
  await getPool().query(
    'truncate table overlay_adjustment, configuration_revision, repository, task, ingress restart identity cascade',
  )
  await getStorageManager().dispose()
})

async function seed(fullName: string, overlay?: object): Promise<number> {
  const [repo] = await getDb()
    .insert(repository)
    .values({ fullName, enabled: true })
    .returning({ id: repository.id })
  if (overlay)
    await getDb()
      .insert(configurationRevision)
      .values({ repositoryId: repo.id, section: 'overlay', value: overlay, state: 'active' })
  return repo.id
}

const proposal = (over: Partial<Proposal>): Proposal => ({
  repository: 'paulo/app',
  proposedBy: specialist,
  change: { kind: 'add_instruction', role: 'builder', text: 'Name the test you added.' },
  reason: 'Three reviews asked for it.',
  evidence: { tasks: [12, 14], findings: [3] },
  mode: 'auto',
  ...over,
})

describe('an overlay adjustment', () => {
  it('a refused adjustment leaves the overlay unchanged and is stored with its reason', async () => {
    const id = await seed('paulo/app', { instructions: { builder: 'Run pnpm lint.' } })

    const result = await proposeAdjustment(
      getDb(),
      proposal({ proposedBy: owner, change: { kind: 'remove_check', check: 'lint' } }),
    )

    expect(result.state).toBe('refused')
    const [row] = await getDb()
      .select()
      .from(overlayAdjustment)
      .where(eq(overlayAdjustment.id, result.id))
    expect(row).toMatchObject({
      state: 'refused',
      refusal: 'check',
      refusalDetail: 'An adjustment may never remove or replace a check (lint).',
      revisionId: null,
    })
    expect(await loadOverlay(getDb(), id)).toEqual({ instructions: { builder: 'Run pnpm lint.' } })
    expect(await getDb().select().from(configurationRevision)).toHaveLength(1)
  })

  it('applying changes the overlay loadOverlay returns, with the row in the same transaction', async () => {
    const id = await seed('paulo/app', { instructions: { builder: 'Run pnpm lint.' } })

    const result = await proposeAdjustment(getDb(), proposal({}))

    expect(result.state).toBe('applied')
    const overlay = await loadOverlay(getDb(), id)
    expect(overlaidInstructions({}, overlay).builder).toBe(
      'Run pnpm lint.\n\nName the test you added.',
    )
    const [row] = await getDb()
      .select()
      .from(overlayAdjustment)
      .where(eq(overlayAdjustment.id, result.id))
    expect(row).toMatchObject({
      state: 'applied',
      revisionId: result.revisionId,
      proposedBy: specialist,
      evidence: { tasks: [12, 14], findings: [3] },
    })
    const states = await getDb()
      .select({ state: configurationRevision.state })
      .from(configurationRevision)
      .orderBy(configurationRevision.id)
    expect(states.map((s) => s.state)).toEqual(['previous', 'active'])
  })

  it("on the factory's own repository stays proposed until the owner applies it", async () => {
    const id = await seed('getloopscale/loopfactory')

    const result = await proposeAdjustment(
      getDb(),
      proposal({ repository: 'getloopscale/loopfactory' }),
    )
    expect(result.state).toBe('proposed')
    expect(await loadOverlay(getDb(), id)).toBeUndefined()

    await expect(applyAdjustment(getDb(), result.id, specialist)).rejects.toThrow(/only the owner/)
    expect(await loadOverlay(getDb(), id)).toBeUndefined()

    expect((await applyAdjustment(getDb(), result.id, owner)).state).toBe('applied')
    expect(await loadOverlay(getDb(), id)).toEqual({
      instructions: { builder: 'Name the test you added.' },
    })
    await expect(applyAdjustment(getDb(), result.id, owner)).rejects.toThrow(/not proposed/)
  })
})

const DAY_MS = 86_400_000
let seeded = 0

/** A finished task of `paulo/app` created `days` after `at` (before it when negative), sent back or not. */
async function finishedTask(at: Date, days: number, sentBack: boolean) {
  const createdAt = new Date(at.getTime() + days * DAY_MS)
  const [i] = await getDb()
    .insert(ingress)
    .values({
      deliveryId: `adjustment-${++seeded}`,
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
      ingressId: i.id,
      repository: 'paulo/app',
      issueNumber: seeded,
      issueTitle: 't',
      stage: 'done',
      createdAt,
    })
    .returning({ id: task.id })
  await getDb()
    .insert(stageEvent)
    .values([
      { taskId: t.id, stage: 'intake', at: createdAt },
      ...(sentBack
        ? [
            {
              taskId: t.id,
              stage: 'build' as const,
              detail: { decision: 'request_changes' },
              at: new Date(createdAt.getTime() + 60_000),
            },
          ]
        : []),
      { taskId: t.id, stage: 'done', at: new Date(createdAt.getTime() + 120_000) },
    ])
}

/** `n` tasks on each side of `at`, the first `before` and `after` of them sent back. */
async function tasksAround(at: Date, n: number, before: number, after: number) {
  for (let k = 0; k < n; k++) await finishedTask(at, -1 - k * 0.5, k < before)
  for (let k = 0; k < n; k++) await finishedTask(at, 0.5 + k * 0.5, k < after)
}

async function adjustmentRow(id: number) {
  const [row] = await getDb().select().from(overlayAdjustment).where(eq(overlayAdjustment.id, id))
  return row
}

describe('measuring an applied adjustment', () => {
  it('an adjustment whose tasks are sent back more often is undone and the overlay a run reads is the one before it', async () => {
    const id = await seed('paulo/app', { instructions: { builder: 'Run pnpm lint.' } })
    const result = await proposeAdjustment(getDb(), proposal({}))
    const { appliedAt } = await adjustmentRow(result.id)
    expect(appliedAt).toBeInstanceOf(Date)
    await tasksAround(appliedAt!, 6, 1, 4)

    expect(await measureAdjustments(getDb(), new Date(appliedAt!.getTime() + 3 * DAY_MS))).toEqual({
      kept: [],
      undone: [],
      undecided: [],
    })
    const measured = await measureAdjustments(getDb(), new Date(appliedAt!.getTime() + 8 * DAY_MS))

    expect(measured.undone).toEqual([result.id])
    const row = await adjustmentRow(result.id)
    expect(row.state).toBe('undone')
    expect(row.measureReason).toContain('sent back')
    expect(row.measure?.worse).toEqual(['sent_back'])
    expect(await loadOverlay(getDb(), id)).toEqual({ instructions: { builder: 'Run pnpm lint.' } })
  })

  it('an adjustment whose measure did not get worse is kept', async () => {
    const id = await seed('paulo/app')
    const result = await proposeAdjustment(getDb(), proposal({}))
    const { appliedAt } = await adjustmentRow(result.id)
    await tasksAround(appliedAt!, 6, 2, 1)

    const measured = await measureAdjustments(getDb(), new Date(appliedAt!.getTime() + 8 * DAY_MS))

    expect(measured.kept).toEqual([result.id])
    const row = await adjustmentRow(result.id)
    expect(row.state).toBe('kept')
    expect(row.measureReason).toMatch(/^Kept/)
    expect(await loadOverlay(getDb(), id)).toEqual({
      instructions: { builder: 'Name the test you added.' },
    })
  })

  it('too few tasks leaves the adjustment applied with the reason', async () => {
    const id = await seed('paulo/app')
    const result = await proposeAdjustment(getDb(), proposal({}))
    const { appliedAt } = await adjustmentRow(result.id)
    await tasksAround(appliedAt!, 2, 0, 2)

    const measured = await measureAdjustments(getDb(), new Date(appliedAt!.getTime() + 8 * DAY_MS))

    expect(measured.undecided).toEqual([result.id])
    const row = await adjustmentRow(result.id)
    expect(row.state).toBe('applied')
    expect(row.measureReason).toContain('too few tasks')
    expect(row.measuredAt).toBeInstanceOf(Date)
    expect(await loadOverlay(getDb(), id)).toEqual({
      instructions: { builder: 'Name the test you added.' },
    })
  })
})

describe('the owner undoing an adjustment from the repository page', () => {
  it('a kept adjustment ends undone and the overlay is the one before it', async () => {
    const id = await seed('paulo/app', { instructions: { builder: 'Run pnpm lint.' } })
    const result = await proposeAdjustment(getDb(), proposal({}))
    const { appliedAt } = await adjustmentRow(result.id)
    await tasksAround(appliedAt!, 6, 2, 1)
    await measureAdjustments(getDb(), new Date(appliedAt!.getTime() + 8 * DAY_MS))
    expect((await adjustmentRow(result.id)).state).toBe('kept')

    expect(await undoAdjustmentByOwner(getDb(), 'paulo/app', result.id)).toEqual({
      id: result.id,
      state: 'undone',
    })
    const row = await adjustmentRow(result.id)
    expect(row.state).toBe('undone')
    expect(row.measureReason).toBe(UNDONE_BY_OWNER)
    expect(row.measure).not.toBeNull()
    expect(await loadOverlay(getDb(), id)).toEqual({ instructions: { builder: 'Run pnpm lint.' } })
  })

  it('refuses a proposed adjustment and one of another repository, and changes nothing', async () => {
    const id = await seed('paulo/app')
    await seed('paulo/other')
    const proposed = await proposeAdjustment(getDb(), proposal({ mode: 'trial' }))
    expect(proposed.state).toBe('proposed')
    await expect(undoAdjustmentByOwner(getDb(), 'paulo/app', proposed.id)).rejects.toThrow(
      'never applied',
    )
    const applied = await proposeAdjustment(getDb(), proposal({}))
    expect(await undoAdjustmentByOwner(getDb(), 'paulo/other', applied.id)).toBeNull()
    expect((await adjustmentRow(applied.id)).state).toBe('applied')
    expect(await loadOverlay(getDb(), id)).toEqual({
      instructions: { builder: 'Name the test you added.' },
    })
  })
})
