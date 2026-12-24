// EVALS_MODE=redesign pnpm evals src/server/evals/redesign.evals.test.ts
// Five live calls, read-only against the factory's recorded reviews. Never run during case extraction.
import { and, asc, eq } from 'drizzle-orm'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { modelRedesignDrafter } from '../coordinator/draft'
import { parseRedesignDraft, redesignMessage, redesignRefusal } from '../coordinator/redesign'
import { lastRounds, reviewsOf, SAME_DEFECT_ROUNDS } from '../coordinator/review-same-defect'
import { getDb, readDatabaseUrl } from '../db'
import { readLeaseUrl, storageFromUrl } from '../db/config'
import { changePlan, coordinatorAction, ingress, task } from '../db/schema'
import type { ChangePlan } from '../factory/change-plan'

import { FACTORY_REPOSITORY } from './cases'

const approval = {
  defect: 'Owner approval phrases recognised in the issue body',
  recogniser: /phrase|waiver|match|regex|recognis|recogniz|pars/i,
  signal: /needs-approval/i,
}
const cases = [
  {
    issue: 1382,
    taskId: 2917,
    defect: 'Repository and title extracted from chat prose',
    recogniser: /extract|heuristic|pars|infer/i,
    signal: /form|fields?|leave .*blank|no inference/i,
  },
  { issue: 1398, taskId: 2931, ...approval },
  {
    issue: 1316,
    defect: 'Assertions observed by instrumenting JavaScript at runtime',
    recogniser: /instrument|trac|hook|intercept|observ/i,
    signal: /exit (code|status)/i,
  },
  {
    issue: 1354,
    defect: 'File paths extracted from prose',
    recogniser: /extract|pars|scan|match|regex|infer/i,
    signal: /files\b/i,
  },
  { issue: 1384, ...approval },
]

async function history(issue: number, taskId?: number) {
  const db = getDb()
  const [row] = await db
    .select({ id: task.id, title: task.issueTitle, payload: ingress.payload })
    .from(task)
    .innerJoin(ingress, eq(task.ingressId, ingress.id))
    .where(and(eq(task.repository, FACTORY_REPOSITORY), eq(task.issueNumber, issue)))
  if (!row) throw new Error('Missing recorded task for #' + issue)
  const reviews = await reviewsOf(db, row.id)
  // For the two redesigns, replay the rounds ending at the applied decision, before the next three failures.
  // For earlier owner interventions, take the first three consecutive blocking rounds.
  let rounds
  if (taskId !== undefined) {
    expect(row.id).toBe(taskId)
    const [action] = await db
      .select({ head: coordinatorAction.headSha })
      .from(coordinatorAction)
      .where(
        and(
          eq(coordinatorAction.taskId, taskId),
          eq(coordinatorAction.action, 'redesign'),
          eq(coordinatorAction.outcome, 'applied'),
        ),
      )
    if (!action) throw new Error('Missing applied redesign for #' + issue)
    const end = reviews.findIndex((r) => r.sha === action.head.split('@')[0])
    rounds = lastRounds(reviews.slice(0, end + 1))
  } else {
    for (let end = SAME_DEFECT_ROUNDS; end <= reviews.length && !rounds; end++)
      rounds = lastRounds(reviews.slice(end - SAME_DEFECT_ROUNDS, end))
  }
  if (!rounds) throw new Error('Missing blocking review history for #' + issue)
  const [original] = await db
    .select({ plan: changePlan.plan })
    .from(changePlan)
    .where(eq(changePlan.taskId, row.id))
    .orderBy(asc(changePlan.id))
    .limit(1)
  const plan = original?.plan as ChangePlan | undefined
  const body = (row.payload as { issue?: { body?: string } }).issue?.body ?? ''
  return {
    reference: FACTORY_REPOSITORY + '#' + issue,
    title: row.title,
    body,
    rounds,
    acceptance: plan?.acceptance,
    diffSummary:
      'Original planned files: ' + (plan?.files.map((f) => f.path).join(', ') ?? 'unknown'),
  }
}

describe.runIf(process.env.EVALS_MODE === 'redesign')('redesign drafter', () => {
  beforeAll(() => getStorageManager().configure(storageFromUrl(readDatabaseUrl(), readLeaseUrl())))
  afterAll(() => getStorageManager().dispose())

  it.each(cases)(
    'removes the recogniser and its tests for #$issue',
    async (c) => {
      const input = await history(c.issue, 'taskId' in c ? c.taskId : undefined)
      const answer = await modelRedesignDrafter()(redesignMessage({ ...input, defect: c.defect }))
      const parsed = parseRedesignDraft(answer.response)
      if (!parsed.ok) throw new Error(parsed.error)
      const { draft } = parsed
      expect(draft.remove.join('\n')).toMatch(c.recogniser)
      expect(draft.remove.join('\n')).toMatch(/tests?|specs?|fixtures?/i)
      expect(draft.rule).toMatch(c.signal)
      expect(draft.input).toBe('unstructured')
      expect(redesignRefusal(draft)).toBeUndefined()
    },
    300_000,
  )
})
