import { activeChanges, limits } from '../overlay/effective'
import { sql } from 'drizzle-orm'

import type { Database } from '../db'
import { repository } from '../db/schema'

import type { CheckSpec } from './evidence'
import type { ReleaseMode } from './deliver'
import type { SandboxImage } from './sandbox'

/** What the owner set for one repository. Every field is optional: absent means the factory's default. */
export type RepoConfig = {
  checks?: CheckSpec[]
  /** Checks run on the work merged with the integration branch, before it is integrated (not by the builder). */
  integrationChecks?: CheckSpec[]
  /** Commands that rewrite files and decide nothing, run before each round of checks. */
  fixes?: string[]
  /** `high: <glob>` / `medium: <glob>` lines; absent means the factory's default patterns (#470). */
  riskPatterns?: string[]
  /** Domains the sandbox may reach besides GitHub, the agent and the npm registry. */
  egress: string[]
  /** Domains of the project's recipe (`.factory/setup.json`) the owner approved in the panel. */
  approvedRecipeEgress?: string[]
  /** The branch work starts from and pull requests target; absent means the default branch. */
  baseBranch?: string
  /** The branch a release lands on; absent means the repository's default branch. */
  releaseBranch?: string
  /** False means the agent never asks, it decides and says what it assumed. Absent means it may ask. */
  askQuestions?: boolean
  harness?: string
  reviewer?: string
  releaseMode?: ReleaseMode
  /** The sandbox image; absent means the default one. */
  sandboxImage?: SandboxImage
  /** How long a run may last, in ms; absent means the factory's default. */
  runLimitMs?: number
  costLimitUsd?: number
  adjustments?: import('../../shared/overlay').Change[]
}

export const NO_CONFIG: RepoConfig = { egress: [] }

/**
 * A branch name the factory will pass to git: no leading dash (it would read as a flag), no `..`, no
 * empty path part, and not ending in `/` or `.lock`.
 */
export function validBranch(name: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.endsWith('/') &&
    !name.endsWith('.lock')
  )
}

/** A hostname the firewall can take: letters, digits, hyphens and dots, with at least one dot. */
export const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** The owner's settings for a repository, matched without regard to case as GitHub does. */
export async function loadRepoConfig(
  db: Database,
  fullName: string,
  taskId?: number,
  inheritedChecks?: CheckSpec[],
): Promise<RepoConfig> {
  // Serialize the read and its record with application, undo and measurement.
  return taskId === undefined
    ? readConfig(db, fullName)
    : db.transaction((tx) => readConfig(tx, fullName, taskId, inheritedChecks))
}

async function readConfig(
  db: Database,
  fullName: string,
  taskId?: number,
  inheritedChecks?: CheckSpec[],
): Promise<RepoConfig> {
  const query = db
    .select()
    .from(repository)
    .where(sql`lower(${repository.fullName}) = lower(${fullName})`)
  const [row] = await (taskId === undefined ? query : query.for('update'))
  if (!row) return NO_CONFIG
  const changes = await activeChanges(
    db,
    row.id,
    taskId,
    row.checks?.length ? row.checks : inheritedChecks,
  )
  const { minutes, usd } = limits(row, changes)
  return {
    checks: row.checks && row.checks.length > 0 ? row.checks : undefined,
    integrationChecks:
      row.integrationChecks && row.integrationChecks.length > 0 ? row.integrationChecks : undefined,
    fixes: row.fixes && row.fixes.length > 0 ? row.fixes : undefined,
    riskPatterns: row.riskPatterns && row.riskPatterns.length > 0 ? row.riskPatterns : undefined,
    egress: row.egress,
    approvedRecipeEgress: row.approvedRecipeEgress,
    baseBranch: row.baseBranch ?? undefined,
    releaseBranch: row.releaseBranch ?? undefined,
    askQuestions: row.askQuestions,
    harness: row.harness ?? undefined,
    reviewer: row.reviewer ?? undefined,
    releaseMode: row.releaseMode ?? undefined,
    sandboxImage: row.sandboxImage === 'browser' ? 'browser' : undefined,
    runLimitMs: minutes ? minutes * 60_000 : undefined,
    costLimitUsd: usd ?? undefined,
    adjustments: changes.length ? changes : undefined,
  }
}

/**
 * The labels the agent choice reads. An explicit `harness:` or `reviewer:` label on the issue wins, so
 * the repository's own choice is added only where the issue says nothing.
 */
export function labelsWithRepoChoice(labels: string[], config: RepoConfig): string[] {
  const has = (kind: string) => labels.some((l) => l.toLowerCase().startsWith(`${kind}:`))
  return [
    ...labels,
    ...(config.harness && !has('harness') ? [`harness:${config.harness}`] : []),
    ...(config.reviewer && !has('reviewer') ? [`reviewer:${config.reviewer}`] : []),
  ]
}
