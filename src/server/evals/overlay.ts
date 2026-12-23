import { readFileSync } from 'node:fs'
import { optionsFor } from '../factory/engine-models'
import { effectiveEnv } from '../factory/settings'
import { labelsWithRepoChoice, loadRepoConfig } from '../factory/repo-config'
import { agentSetup } from './suite'
import type { EvalCase } from './cases'
import { fingerprint } from './check-receipt'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, eq } from 'drizzle-orm'
import type { Database } from '../db'
import { overlayAdjustment as adjustments, repository } from '../db/schema'
import { current, needsEvaluation } from '../overlay/policy'

type Candidate = typeof adjustments.$inferSelect

// Hash the stored JSONB representation so both readers use the same key order.
export function candidateKey(row: Pick<Candidate, 'id' | 'repositoryId' | 'before' | 'after'>) {
  return createHash('sha256')
    .update(JSON.stringify([row.id, row.repositoryId, row.before, row.after]))
    .digest('hex')
}

export async function candidateForCheck(db: Database, value: string) {
  const [found] = await db
    .select({ row: adjustments, project: repository })
    .from(adjustments)
    .innerJoin(repository, eq(repository.id, adjustments.repositoryId))
    .where(and(eq(adjustments.id, Number(value)), eq(adjustments.state, 'proposed')))
  if (
    !found ||
    !needsEvaluation(found.project.fullName, found.row.proposal.change) ||
    !isDeepStrictEqual(current(found.project), found.row.before)
  )
    throw new Error('Expected a current factory overlay proposal')
  return found.row
}

export function requireCoverage(
  row: Pick<Candidate, 'before' | 'after'>,
  exercised: ReadonlySet<string>,
) {
  const { before, after } = row
  // Include roles present in older stored candidates, even if no longer selectable.
  const previous = new Map(Object.entries(before.instructions))
  const next = new Map(Object.entries(after.instructions))
  const roles = new Set([...previous.keys(), ...next.keys(), ...before.skills, ...after.skills])
  const required = [...roles].filter(
    (role) =>
      previous.get(role) !== next.get(role) ||
      before.skills.some((skill) => skill === role) !==
        after.skills.some((skill) => skill === role),
  )
  for (const field of ['fixes', 'extraChecks', 'runLimitMinutes', 'costLimitUsd'] as const)
    if (!isDeepStrictEqual(before[field], after[field])) required.push(field)
  const missing = required.filter((key) => !exercised.has(key))
  if (missing.length) throw new Error('Quick cases did not exercise ' + missing.join(', '))
}

export async function evaluationAgents(
  db: Database,
  fixture: string,
  issueLabels: string[],
  candidate?: Candidate,
) {
  const { factoryDeps } = await import('../factory/deps')
  const effective = await effectiveEnv(db)
  const deps = factoryDeps(effective)
  // The agents a task of this repository gets: the issue's labels, then the owner's choice for the repository.
  // The case supplies the work. The project being evaluated chooses its agents.
  let name = fixture
  if (candidate) {
    const [project] = await db
      .select({ name: repository.fullName })
      .from(repository)
      .where(eq(repository.id, candidate.repositoryId))
    if (!project) throw new Error('Missing evaluation repository')
    name = project.name
  }
  const config = await loadRepoConfig(db, name)
  const labels = labelsWithRepoChoice(issueLabels, config)
  const builder = typeof deps.harness === 'function' ? deps.harness(labels) : deps.harness
  const chosen =
    typeof deps.reviewer === 'function' ? deps.reviewer(labels, builder.name) : deps.reviewer
  const planner = deps.planner?.(labels, builder.name)
  const merger = candidate && candidate.before.instructions.merger !== candidate.after.instructions.merger
    ? (typeof deps.merger === 'function' ? deps.merger(labels) : deps.merger) ?? builder
    : undefined
  // `null` is a security agent that could not start: every approval is then blocked, as in `Run`.
  const security = deps.security ? ((await deps.security(labels)) ?? null) : undefined
  const reviewer = chosen ?? builder
  // The lens the factory would run for this task: the reviewer's agent unless one is chosen (#701).
  const lens = deps.lens?.(reviewer.name)

  return { deps, config, effective, builder, reviewer, planner, security, lens, merger }
}

export async function currentSetup(db: Database, cases: EvalCase[], candidate?: Candidate) {
  const setup: Record<string, string> = {}
  const seen = new Set<string>()
  for (const c of cases) {
    const key = candidate ? JSON.stringify([c.repository, c.labels]) : c.repository
    if (seen.has(key)) continue
    seen.add(key)
    const { builder, reviewer, planner, security, lens, effective, merger: selectedMerger } = await evaluationAgents(
      db,
      c.repository,
      candidate ? c.labels : [],
      candidate,
    )
    // A fallback uses builder model options. An explicitly selected merger
    // gets its own options even when it uses the very same engine.
    const merger = selectedMerger
      ? (selectedMerger === builder ? undefined : selectedMerger.name)
      : (effective.FACTORY_MERGER === builder.name ? undefined : effective.FACTORY_MERGER)
    const one = agentSetup(
      effective,
      builder.name,
      reviewer.name,
      optionsFor,
      planner?.name,
      merger,
      security?.name,
      lens?.name,
    )
    for (const [k, v] of Object.entries(one)) setup[key + ' ' + k] = v
  }
  if (candidate) {
    setup.overlay = candidateKey(candidate)
    setup.lensMode = process.env.FACTORY_LENS_MODE ?? 'trial'
    setup.testProofMode = process.env.FACTORY_TEST_PROOF_MODE ?? 'trial'
  }
  return setup
}

export async function candidateFingerprint(db: Database, row: Candidate) {
  const cases = readFileSync('evals/cases.json', 'utf8')
  const quick = (JSON.parse(cases) as EvalCase[]).filter((c) => c.quick)
  if (!quick.length) throw new Error('The evaluation quick set is empty')
  return fingerprint({
    root: process.cwd(),
    cases,
    baseline: readFileSync('evals/baseline.json', 'utf8'),
    setup: await currentSetup(db, quick, row),
  })
}

export async function eligible(
  db: Database,
  project: typeof repository.$inferSelect,
  row: Candidate,
) {
  if (
    !row.evaluation ||
    row.state !== 'proposed' ||
    !isDeepStrictEqual(current(project), row.before)
  )
    return false
  try {
    return row.evaluation === (await candidateFingerprint(db, row))
  } catch (error) {
    console.error(
      'Cannot verify overlay evaluation',
      row.id,
      error instanceof Error ? error.name : 'unknown',
    )
    return false
  }
}

export async function recordCandidatePass(
  db: Database,
  row: Candidate,
  print: string,
  exercised: ReadonlySet<string>,
) {
  requireCoverage(row, exercised)
  if (print !== (await candidateFingerprint(db, row)))
    throw new Error('Evaluation inputs changed during the check')
  const [saved] = await db
    .update(adjustments)
    .set({ evaluation: print })
    .where(and(eq(adjustments.id, row.id), eq(adjustments.state, 'proposed')))
    .returning({ id: adjustments.id })
  if (!saved) throw new Error('The proposal is no longer pending')
}
