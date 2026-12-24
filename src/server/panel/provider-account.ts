import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { QueueClient } from 'loopzero/server/jobs'

import type { AccountResult, KeyProvider, TemplateProgress } from '../../shared/panel'
import { getDb, getPool, type Database } from '../db'
import * as schema from '../db/schema'
import { clearProviderRefusal } from '../factory/assist-provider'
import { prepareTemplates } from '../factory/e2b-template-build'
import { AHEAD_OF_RUNS } from '../factory/job-backend'
import {
  discardCandidate,
  readCandidate,
  refreshModelKeys,
  saveKey,
  stageCandidate,
  storedKey,
} from '../factory/provider-keys'
import { resumeAfterAccountChange } from '../factory/provider-pause-store'
import { checkProviderKey } from './setup-probes'

const STATE = 'setup.e2b_build'
type Build = { id: string; progress: TemplateProgress }

async function current(db: Database): Promise<Build | undefined> {
  const [row] = await db.select().from(schema.setting).where(eq(schema.setting.key, STATE))
  return row ? (JSON.parse(row.value) as Build) : undefined
}

export async function buildProgress(db: Database) {
  return (await current(db))?.progress
}

async function record(db: Database, build: Build) {
  const value = JSON.stringify(build)
  const updatedAt = new Date()
  await db
    .insert(schema.setting)
    .values({ key: STATE, value, updatedAt })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value, updatedAt } })
}

async function lock(db: Database) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${STATE}))`)
}

async function queueBuild(key: string, queue: QueueClient): Promise<AccountResult> {
  const id = randomUUID()
  const client = await getPool().connect()
  try {
    stageCandidate(id, key)
    await drizzle(client, { schema }).transaction(async (tx) => {
      const db = tx as unknown as Database
      await lock(db)
      await record(db, { id, progress: 'queued' })
      await queue.enqueueInTransaction(
        client,
        'prepare-e2b-account',
        { id },
        { idempotencyKey: 'prepare-e2b-' + id, ...AHEAD_OF_RUNS },
      )
    })
    return { state: 'queued' }
  } catch {
    discardCandidate(id)
    return { state: 'failed' }
  } finally {
    client.release()
  }
}

async function activate(db: Database, provider: KeyProvider, key: string, id?: string) {
  if (provider === 'e2b' || provider === 'vercel') {
    if ((process.env.FACTORY_SANDBOX?.trim() || 'vercel') === provider)
      await resumeAfterAccountChange(db)
  } else {
    await clearProviderRefusal(db, provider)
  }
  saveKey(provider, key, process.env, id)
  if (provider !== 'e2b' && provider !== 'vercel') refreshModelKeys()
}

export async function changeAccount(
  provider: KeyProvider,
  key: string,
  queue: QueueClient,
): Promise<AccountResult> {
  if (provider === 'vercel' && (!process.env.VERCEL_TEAM_ID || !process.env.VERCEL_PROJECT_ID))
    return { state: 'projectMissing' }
  const result = await checkProviderKey(provider, key)
  if (!result) return { state: 'unavailable' }
  if (result.state === 'refused') return result
  if (provider === 'e2b') return queueBuild(key, queue)
  await getDb().transaction((tx) => activate(tx as unknown as Database, provider, key))
  return { state: 'saved' }
}

/** Lock only the state transitions. A superseded job cannot activate its candidate. */
export async function prepareAccount(id: string, interrupted: boolean, prepare = prepareTemplates) {
  const update = async (step: TemplateProgress | 'activate') =>
    getDb().transaction(async (tx) => {
      const db = tx as unknown as Database
      await lock(db)
      const build = await current(db)
      if (build?.id !== id || build.progress === 'failed') return false
      // A worker may have stopped after the rename but before the transaction committed.
      const active = storedKey('e2b')
      if (step === 'activate' || active?.id === id) {
        await db.delete(schema.setting).where(eq(schema.setting.key, STATE))
        await activate(db, 'e2b', active?.id === id ? active.key : readCandidate(id), id)
        return false
      }
      await record(db, { id, progress: step })
      return true
    })
  try {
    if (interrupted) {
      await update('failed')
      return
    }
    await prepare(readCandidate(id), async (step) => {
      if (!(await update(step))) throw new Error('Account change superseded')
    })
    await update('activate')
  } catch {
    await update('failed')
  } finally {
    discardCandidate(id)
  }
}
