import { withRecipe } from '../factory/recipe'
import { DEFAULT_CHECKS } from '../factory/evidence'
import { projectRecipe, type RecipeReader } from '../factory/overlay-store'
import { desc, eq, sql } from 'drizzle-orm'
import type { OverlayView } from '../../shared/repository-overlay'
import type { Database } from '../db'
import { repository, overlayAdjustment as adjustments } from '../db/schema'
import { appendInstructions, skills } from '../factory/overlay'
import { loadRepoConfig } from '../factory/repo-config'
import { activeConfiguration } from '../factory/role-instructions'
import { ActionRefused } from './actions'

export async function overlayView(
  db: Database,
  name: string,
  fetchRecipe: RecipeReader = projectRecipe,
): Promise<OverlayView> {
  const [repo] = await db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName})=lower(${name})`)
  if (!repo) throw new ActionRefused('Unknown repository')
  // Keep history and undo available through a GitHub outage. An unread recipe is not a missing recipe.
  const recipe = repo.checks?.length
    ? undefined
    : await fetchRecipe(repo.fullName).catch(() => null)
  const config = await loadRepoConfig(db, name)
  const checksUnavailable = !config.checks && (recipe === null || !!repo.checks?.length)
  const rows = await db
    .select()
    .from(adjustments)
    .where(eq(adjustments.repositoryId, repo.id))
    .orderBy(desc(adjustments.id))
  return {
    checks: checksUnavailable
      ? []
      : (withRecipe(config, recipe ?? undefined).checks ?? DEFAULT_CHECKS),
    checksUnavailable,
    inheritedChecks: !config.checks,
    fixes: config.fixes ?? [],
    instructions: appendInstructions(
      await activeConfiguration(db, name, 'instructions'),
      config.instructions,
    ),
    skills: skills.filter((role) => config.skills?.[role] !== false),
    runLimitMinutes: config.runLimitMs ? config.runLimitMs / 60000 : null,
    costLimitUsd: config.costLimitUsd ?? null,
    history: rows.map(
      ({ id, proposal, at, appliedAt, state, decision, before, after, receipt, revisionId }) => ({
        ...proposal,
        id,
        at: at.toISOString(),
        appliedAt: appliedAt?.toISOString() ?? null,
        state,
        decision,
        before,
        after,
        evaluation: !revisionId
          ? null
          : receipt
            ? 'passed'
            : state === 'refused'
              ? 'failed'
              : 'pending',
      }),
    ),
  }
}
