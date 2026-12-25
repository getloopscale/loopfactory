import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { OverlayView } from '../../shared/overlay'
import type { Database } from '../db'
import {
  repository,
  overlayAdjustment as adjustments,
  configurationRevision as revisions,
} from '../db/schema'
import { additionalChecks, proposalSchema } from '../factory/overlay'
import {
  ownerDecision,
  proposeAdjustment,
  overlayProof,
  availableChecks,
} from '../factory/overlay-store'
import { DEFAULT_CHECKS } from '../factory/evidence'
import { loadRepoConfig } from '../factory/repo-config'
import { readRecipe, withRecipe } from '../factory/recipe'
import { DEFAULT_TIMEOUTS } from '../factory/run'
import { activeConfiguration } from '../factory/role-instructions'
import { activeSkills, catalog, measuredCheckout, rolesFor } from '../factory/skill-catalog'
import { projectSkills, type SkillAccess } from '../factory/skill-source'
import { ActionRefused } from './actions'

export const overlayAction = z.discriminatedUnion('action', [
  proposalSchema.extend({ action: z.literal('propose') }),
  z.strictObject({
    action: z.enum(['apply', 'undo']),
    id: z.number().int().positive(),
    repository: z.string().min(1).max(201),
  }),
])
export async function changeOverlay(
  db: Database,
  input: z.output<typeof overlayAction>,
  enqueue: (id: number) => Promise<unknown>,
) {
  const { action, ...body } = input
  if (action === 'propose') {
    const { id, state } = await proposeAdjustment(
      db,
      body,
      { proposer: 'person', identity: 'owner' },
      enqueue,
    )
    return { id, state }
  }
  await ownerDecision(db, input.repository, input.id, action)
  return { id: input.id }
}

export async function overlayView(
  db: Database,
  name: string,
  access?: SkillAccess,
): Promise<OverlayView> {
  const [repo] = await db.select().from(repository).where(eq(repository.fullName, name))
  if (!repo) throw new ActionRefused('Unknown repository')
  const config = await loadRepoConfig(db, name)
  const skills = await activeSkills(db, name, config.adjustments ?? [])
  const entries = catalog(skills)
  let incomplete = !access
  let checksKnown = !!config.checks
  if (access) {
    try {
      const checkout = await projectSkills(access, { name, baseBranch: repo.baseBranch })
      entries.push(
        ...catalog({ ...skills, sources: [] }, measuredCheckout(skills, checkout)).filter(
          (s) => s.checkout,
        ),
      )
    } catch {
      incomplete = true
    }
    if (!config.checks) {
      try {
        const { token } = await access.github.installationToken(name)
        config.checks = withRecipe(config, await readRecipe(name, token)).checks
        checksKnown = true
      } catch {
        incomplete = true
      }
    }
  }
  const rows = await db
    .select({ row: adjustments, revision: revisions.state })
    .from(adjustments)
    .leftJoin(revisions, eq(revisions.id, adjustments.revisionId))
    .where(eq(adjustments.repositoryId, repo.id))
    .orderBy(desc(adjustments.id))
  const base = config.checks ?? DEFAULT_CHECKS
  const checks = additionalChecks(base, config.adjustments)
  const proof = overlayProof(repo)
  return {
    incomplete,
    instructions: await activeConfiguration(db, name, 'instructions', config.adjustments ?? []),
    checks,
    proofStatus:
      proof?.status === 'done' && !proof.results.some((x) => x.status === 'passed')
        ? 'failed'
        : proof?.status,
    proven: checksKnown ? availableChecks(repo, base, checks) : [],
    fixes: config.fixes ?? [],
    runLimitMinutes: (config.runLimitMs ?? DEFAULT_TIMEOUTS.sandboxMs) / 60000,
    costLimitUsd: config.costLimitUsd,
    skills: entries
      .filter((s) => !s.refused)
      .map((s) => ({
        id: s.id,
        roles: rolesFor(skills, s, name),
        eligible: !s.checkout && !s.hooks,
      })),
    history: rows.map(({ row, revision }) => ({
      id: row.id,
      at: row.at.toISOString(),
      proposer: row.proposer,
      identity: row.identity,
      change: row.change,
      why: row.why,
      evidence: row.evidence,
      mode: row.mode,
      state: row.state,
      reason: row.reason,
      before: row.before,
      after: row.after,
      evaluation: !row.revisionId
        ? null
        : revision === 'failed'
          ? 'failed'
          : row.evaluated
            ? 'passed'
            : 'pending',
    })),
  }
}
