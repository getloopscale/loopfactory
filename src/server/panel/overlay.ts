import { DEFAULT_CHECKS } from '../factory/evidence'
import { desc, eq } from 'drizzle-orm'
import type { OverlayView } from '../../shared/overlay'
import type { Database } from '../db'
import { configurationRevision, overlayAdjustment as adjustments, repository } from '../db/schema'
import { activeConfiguration } from '../factory/role-instructions'
import { activeSkills, catalog, rolesFor, withSkillEnables } from '../factory/skill-catalog'
import { activeChanges, checksFor, instructionsFor, limits } from '../overlay/effective'

export async function overlayView(
  db: Database,
  repo: typeof repository.$inferSelect,
): Promise<OverlayView> {
  const changes = await activeChanges(db, repo.id)
  const config = withSkillEnables(await activeSkills(db, repo.fullName), repo.fullName, changes)
  const history = await db
    .select({ row: adjustments, revision: configurationRevision.state })
    .from(adjustments)
    .leftJoin(configurationRevision, eq(adjustments.revisionId, configurationRevision.id))
    .where(eq(adjustments.repositoryId, repo.id))
    .orderBy(desc(adjustments.id))
  return {
    ...limits(repo, changes),
    checks: checksFor(repo.checks ?? [], changes),
    inherited: !repo.checks?.length,
    defaults: repo.checks?.length ? undefined : DEFAULT_CHECKS,
    fixes: repo.fixes ?? [],
    skills: catalog(config)
      .filter((s) => !s.refused)
      .map((s) => ({ id: s.id, roles: rolesFor(config, s, repo.fullName) }))
      .filter((s) => s.roles.length),
    instructions: instructionsFor(
      await activeConfiguration(db, repo.fullName, 'instructions'),
      changes,
    ),
    history: history.map(({ row, revision }) => ({
      id: row.id,
      at: row.at.toISOString(),
      proposer: row.proposer,
      mode: row.mode,
      state: row.state,
      why: row.why,
      change: row.change,
      evidence: row.evidence,
      reason: row.reason,
      before: row.before,
      after: row.after,
      evaluation: !row.revisionId
        ? null
        : revision === 'failed'
          ? 'failed'
          : row.receipt
            ? 'passed'
            : 'pending',
    })),
  }
}
