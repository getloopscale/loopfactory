import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { and, eq } from 'drizzle-orm'
import type { Instructions } from '../../shared/repository-configuration'
import type { Database } from '../db'
import { configurationRevision as revisions, repository } from '../db/schema'

const pending = (id: number) =>
  and(eq(revisions.id, id), eq(revisions.section, 'instructions'), eq(revisions.state, 'pending'))

export async function candidate(db: Database, id: number) {
  const [row] = await db.select().from(revisions).where(pending(id))
  if (!row) throw new Error('Instruction revision is no longer pending')
  const instructions = row.value as Instructions
  const digest = createHash('sha256')
    .update(JSON.stringify([id, row.repositoryId, instructions]))
    .digest('hex')
  return { instructions, digest, repositoryId: row.repositoryId }
}

/** Written only by the check after a complete measured pass. The job also requires a successful exit. */
export async function measured(db: Database, id: number, fingerprint: string) {
  await db.update(revisions).set({ fingerprint }).where(pending(id))
}

export async function finishCheck(db: Database, id: number, passed: boolean) {
  return db.transaction(async (tx) => {
    const [found] = await tx.select().from(revisions).where(pending(id))
    if (!found) return false
    await tx
      .select({ id: repository.id })
      .from(repository)
      .where(eq(repository.id, found.repositoryId))
      .for('update')
    const [row] = await tx.select().from(revisions).where(pending(id))
    if (!row) return false
    if (!passed || !row.fingerprint) {
      await tx.update(revisions).set({ state: 'failed' }).where(pending(id))
      return false
    }
    await tx
      .update(revisions)
      .set({ state: 'previous' })
      .where(
        and(
          eq(revisions.repositoryId, row.repositoryId),
          eq(revisions.section, 'instructions'),
          eq(revisions.state, 'active'),
        ),
      )
    await tx.update(revisions).set({ state: 'active' }).where(pending(id))
    return true
  })
}

export async function evaluateConfiguration(db: Database, id: number, run = runCheck) {
  let passed = false
  try {
    const { digest } = await candidate(db, id)
    await run(id, digest)
    passed = true
  } catch {
    // Never send child output (which may contain provider data) to the owner or job logs.
  }
  return finishCheck(db, id, passed)
}

async function runCheck(id: number, digest: string) {
  await promisify(execFile)('pnpm', ['evals:check'], {
    env: { ...process.env, EVALS_REVISION: String(id), EVALS_DIGEST: digest },
    timeout: 4.25 * 60 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
  })
}
