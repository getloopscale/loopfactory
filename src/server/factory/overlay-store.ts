import { integrationBranch } from '../../shared/branches'
import { proofView } from './prove-checks'
import type { CheckSpec } from './evidence'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Adjustment, OverlayChange } from '../../shared/overlay'
import type { Database } from '../db'
import {
  configurationRevision as revisions,
  overlayAdjustment as adjustments,
  repository,
} from '../db/schema'
import { isFactoryRepository } from '../evals/cases'
import { candidate } from '../evals/configuration-check'
import { ActionRefused } from '../panel/actions'
import { fallbackCheck } from './test-proof'
import { DEFAULT_CHECKS } from './evidence'
import { activeChanges, additionalChecks, proposalSchema, protectedChange } from './overlay'
import { sample, verdict } from './overlay-measure'
import { SETTINGS_LOCK } from './settings'
import { githubAppFromEnv } from './deps'
import { createGithubApi } from '../github/pulls'
import { readRecipe, withRecipe } from './recipe'
import { projectSkills } from './skill-source'
import {
  SKILL_KEY,
  activeSkills,
  catalog,
  enableSkills,
  measuredCheckout,
  roleSelection,
  rolesFor,
} from './skill-catalog'

type Repo = typeof repository.$inferSelect
async function locked(db: Database, name: string, skill = false) {
  if (skill) await db.execute(sql`select pg_advisory_xact_lock(hashtext(${SKILL_KEY}))`)
  const [repo] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
    .for('update')
  if (!repo) throw new ActionRefused('Unknown repository')
  return repo
}
const inherited = {
  async recipe(name: string) {
    const { token } = await githubAppFromEnv().installationToken(name)
    return readRecipe(name, token)
  },
  checkout(repo: Repo) {
    return projectSkills(
      { github: githubAppFromEnv(), api: createGithubApi() },
      { name: repo.fullName, baseBranch: repo.baseBranch },
    )
  },
}

function held(repo: Repo, change: OverlayChange) {
  return isFactoryRepository(repo.fullName) && ['instruction', 'enableSkill'].includes(change.kind)
}

// Only an owner-requested, non-adopting proof may supply commands. An ordinary proof
// saves its checks immediately and cannot authorize re-adding one the owner later removed.
export function overlayProof(repo: Repo) {
  const proof = proofView(repo.checksProof, new Date())
  if (!proof?.verifyOnly || proof.overlayBranch !== integrationBranch(repo)) return
  return proof
}

function provenChecks(repo: Repo) {
  const proof = overlayProof(repo)
  if (!proof?.sha || proof.status !== 'done') return []
  return proof.results.filter((result) => result.status === 'passed')
}

function proven(repo: Repo, c: CheckSpec) {
  return provenChecks(repo).some((x) => x.name === c.name && x.command === c.command)
}

function taken(repo: Repo, name: string, base: CheckSpec[], checks: CheckSpec[]) {
  return (
    ['install', 'changeset'].includes(name) ||
    repo.integrationChecks?.some((x) => x.name === name) ||
    fallbackCheck(base)?.name === name ||
    checks.some((x) => x.name === name)
  )
}

export function availableChecks(repo: Repo, base: CheckSpec[], checks: CheckSpec[]) {
  return provenChecks(repo)
    .filter((c) => !taken(repo, c.name, base, checks))
    .map(({ name, command }) => ({ name, command }))
}

// GitHub reads can take seconds. Only use their results for the same project and branch,
// and recheck the owner's current settings and active adjustments under the lock.
async function inspect(db: Database, name: string, c: OverlayChange, reads: typeof inherited) {
  if (c.kind !== 'addCheck' && c.kind !== 'enableSkill') return
  const [repo] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
  if (!repo) throw new ActionRefused('Unknown repository')
  if (c.kind === 'addCheck') {
    if (repo.checks?.length || !proven(repo, c)) return
    const recipe = await reads.recipe(repo.fullName)
    return { id: repo.id, checks: withRecipe({ egress: [] }, recipe).checks ?? DEFAULT_CHECKS }
  }
  return { id: repo.id, branch: repo.baseBranch, checkout: await reads.checkout(repo) }
}
type Inspection = Awaited<ReturnType<typeof inspect>>

async function refusal(db: Database, repo: Repo, c: OverlayChange, snapshot: Inspection) {
  if (c.kind === 'addCheck') {
    if (!proven(repo, c)) return 'Only a check proven on this repository can be added.'
    const base = repo.checks?.length
      ? repo.checks
      : snapshot?.id === repo.id
        ? snapshot.checks
        : undefined
    if (!base) throw new ActionRefused('Repository changed. Reload before applying.')
    const checks = additionalChecks(base, await activeChanges(db, repo.fullName))
    if (taken(repo, c.name, base, checks)) return 'Cannot replace an existing or reserved check.'
  }
  if (c.kind === 'enableSkill') {
    const current = await activeSkills(db, repo.fullName)
    const entry = catalog(current).find((s) => s.id === c.id && !s.refused && !s.hooks)
    if (!entry || rolesFor(current, entry, repo.fullName).includes(c.role))
      return 'Unavailable or already enabled skill.'
    const config = enableSkills(current, repo.fullName, [c])
    if (!snapshot?.checkout || snapshot.id !== repo.id || snapshot.branch !== repo.baseBranch)
      throw new ActionRefused('Repository changed. Reload before applying.')
    const checkout = measuredCheckout(config, snapshot.checkout)
    const { duplicates } = roleSelection(config, repo.fullName, c.role, catalog(config, checkout))
    if (duplicates.size) return 'Conflicting skill name.'
  }
  return protectedChange(c)
}
async function measuring(db: Database, id: number) {
  const [found] = await db
    .select({ id: adjustments.id })
    .from(adjustments)
    .where(and(eq(adjustments.repositoryId, id), eq(adjustments.state, 'applied')))
  return !!found
}
async function application(db: Database, repo: Repo) {
  const appliedAt = new Date()
  return {
    state: 'applied' as const,
    appliedAt,
    before: await sample(db, repo.fullName, appliedAt, false),
  }
}

export async function proposeAdjustment(
  db: Database,
  input: unknown,
  actor: Pick<Adjustment, 'proposer' | 'identity'>,
  enqueue?: (id: number) => Promise<unknown>,
  reads = inherited,
) {
  const { repository: name, ...proposal } = proposalSchema.parse(input)
  const snapshot = await inspect(db, name, proposal.change, reads)
  return db.transaction(async (tx) => {
    const repo = await locked(tx, name, proposal.change.kind === 'enableSkill')
    const reason = await refusal(tx, repo, proposal.change, snapshot)
    const gated = held(repo, proposal.change)
    const auto = !reason && !gated && proposal.mode === 'auto' && !(await measuring(tx, repo.id))
    let revisionId: number | undefined
    if (gated && !reason) {
      if (!enqueue) throw new ActionRefused('An evaluation job is required.')
      const [revision] = await tx
        .insert(revisions)
        .values({ repositoryId: repo.id, section: 'overlay', state: 'pending', value: {} })
        .returning()
      revisionId = revision.id
      await enqueue(revisionId)
    }
    const [row] = await tx
      .insert(adjustments)
      .values({
        ...proposal,
        proposer: actor.proposer,
        identity: actor.identity,
        repositoryId: repo.id,
        revisionId,
        ...(reason
          ? { state: 'refused' as const, reason, decidedAt: new Date() }
          : auto
            ? await application(tx, repo)
            : { state: 'proposed' as const }),
      })
      .returning()
    return row
  })
}

/** Only the owner route calls this. Recheck both the policy and measured inputs at application. */
export async function ownerDecision(
  db: Database,
  name: string,
  id: number,
  action: 'apply' | 'undo',
  reads = inherited,
) {
  if (action === 'undo') {
    await db.transaction(async (tx) => {
      const repo = await locked(tx, name)
      const where = and(eq(adjustments.repositoryId, repo.id), eq(adjustments.id, id))
      const [row] = await tx.select().from(adjustments).where(where).for('update')
      if (!row) throw new ActionRefused('Unknown adjustment')
      if (row.state !== 'applied' && row.state !== 'kept')
        throw new ActionRefused('Adjustment is not active.')
      await tx
        .update(adjustments)
        .set({ state: 'undone', decidedAt: new Date(), reason: 'Undone by owner.' })
        .where(where)
    })
    await advance(db, name, reads)
    return
  }
  await apply(db, name, id, reads, false)
}

async function apply(
  db: Database,
  name: string,
  id: number,
  reads: typeof inherited,
  automaticOnly: boolean,
) {
  const [proposal] = await db
    .select({ change: adjustments.change, revision: adjustments.revisionId })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(and(eq(adjustments.id, id), sql`lower(${repository.fullName})=lower(${name})`))
  if (!proposal) throw new ActionRefused('Unknown adjustment')
  const snapshot = await inspect(db, name, proposal.change, reads)
  return db.transaction(async (tx) => {
    if (proposal.revision) {
      await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
      await tx.execute(sql`lock table repository in share mode`)
    }
    const repo = await locked(tx, name, proposal.change.kind === 'enableSkill')
    const where = and(eq(adjustments.repositoryId, repo.id), eq(adjustments.id, id))
    const [row] = await tx.select().from(adjustments).where(where).for('update')
    if (!row) throw new ActionRefused('Unknown adjustment')
    if (automaticOnly && (row.mode !== 'auto' || row.revisionId || held(repo, row.change)))
      return false
    if (row.state !== 'proposed' || (await measuring(tx, repo.id))) {
      if (automaticOnly) return true
      throw new ActionRefused('Only one adjustment may be measured at a time.')
    }
    const reason = await refusal(tx, repo, row.change, snapshot)
    if (reason) {
      await tx
        .update(adjustments)
        .set({ state: 'refused', reason, decidedAt: new Date() })
        .where(where)
      return false
    }
    if (!row.revisionId && held(repo, row.change))
      throw new ActionRefused('Factory agent configuration requires evaluation.')
    if (row.revisionId) {
      if (!row.evaluated || (await candidate(tx, row.revisionId)).digest !== row.evaluated)
        throw new ActionRefused(
          'A successful pnpm evals:check for this exact proposal is required.',
        )
      await tx.update(revisions).set({ state: 'previous' }).where(eq(revisions.id, row.revisionId))
    }
    await tx
      .update(adjustments)
      .set(await application(tx, repo))
      .where(where)
    return true
  })
}

// A failed read must neither reverse a completed undo nor strand other eligible proposals.
// The next hourly pass retries any proposal that could not be checked.
async function advance(db: Database, name: string, reads: typeof inherited) {
  const waiting = await db
    .select({ id: adjustments.id, repo: repository.id })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(and(sql`lower(${repository.fullName})=lower(${name})`, automatic))
    .orderBy(adjustments.id)
  if (!waiting.length || (await measuring(db, waiting[0].repo))) return
  for (const row of waiting) {
    try {
      if (await apply(db, name, row.id, reads, true)) return
    } catch (error) {
      console.error(
        'Overlay proposal deferred',
        row.id,
        error instanceof Error ? error.name : 'unknown',
      )
    }
  }
}

const automatic = and(
  eq(adjustments.mode, 'auto'),
  eq(adjustments.state, 'proposed'),
  isNull(adjustments.revisionId),
)

export async function measureOverlays(db: Database, reads = inherited) {
  const pending = await db
    .select({ row: adjustments, name: repository.fullName })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(eq(adjustments.state, 'applied'))
  for (const { row, name } of pending) {
    if (!row.before || !row.appliedAt) continue
    const after = await sample(db, name, row.appliedAt, true)
    const decision = verdict(row.before, after)
    await db
      .update(adjustments)
      .set({ after, ...decision, decidedAt: decision ? new Date() : undefined })
      .where(and(eq(adjustments.id, row.id), eq(adjustments.state, 'applied')))
  }
  const waiting = await db
    .selectDistinct({ name: repository.fullName })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(automatic)
  for (const { name } of waiting) await advance(db, name, reads)
}
