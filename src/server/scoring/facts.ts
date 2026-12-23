import { and, asc, avg, desc, eq, gte, inArray, isNotNull, isNull, lte } from 'drizzle-orm'

import type { Database } from '../db'
import { agentRun, improvementProposal, scorerBackfill, scorerVerdict, task } from '../db/schema'

import {
  JUDGE_WINDOW_MS,
  SETTLE_MS,
  pairKey,
  type GroupFacts,
  type JudgeablePass,
  type OpenFailure,
} from './decide'
import type { ListedVerdict, Rate } from './proposal'
import { SCORED_ROLES, isScoredRole, scorerOf, type ScoredRole, type ScorerKey } from './scorers'

/** Reads what `decide.ts` decides over, and decides nothing. A read that fails is a fact that was not read. */

/** How far back a failed verdict still counts toward a proposal, and how far back a pass rate looks. */
export const RATE_WINDOW_MS = 30 * 24 * 60 * 60_000
/** The most passes one cron pass looks at, newest first. */
const PASSES_READ = 3_000

export type IssueState = (repository: string, number: number) => Promise<'open' | 'closed'>

/**
 * The finished passes of a period a scorer may judge, newest first: a pass of a task, not an answer to the
 * owner, not one its account's quota stopped, and settled. With them, the pairs already judged.
 */
export async function judgeableBetween(
  db: Database,
  from: Date,
  to: Date,
  now: Date,
): Promise<{ passes: JudgeablePass[]; judged: Set<string> }> {
  const settled = new Date(Math.min(to.getTime(), now.getTime() - SETTLE_MS))
  const rows = await db
    .select({ runId: agentRun.id, role: agentRun.role })
    .from(agentRun)
    .where(
      and(
        isNotNull(agentRun.taskId),
        eq(agentRun.conversation, false),
        eq(agentRun.quota, false),
        inArray(agentRun.role, [...SCORED_ROLES]),
        gte(agentRun.at, from),
        lte(agentRun.at, settled),
      ),
    )
    .orderBy(desc(agentRun.id))
    .limit(PASSES_READ)
  const passes = rows.flatMap((row) =>
    isScoredRole(row.role) ? [{ runId: row.runId, role: row.role }] : [],
  )
  const ids = passes.map((pass) => pass.runId)
  const done = ids.length
    ? await db
        .select({ runId: scorerVerdict.runId, scorer: scorerVerdict.scorer })
        .from(scorerVerdict)
        .where(inArray(scorerVerdict.runId, ids))
    : []
  return { passes, judged: new Set(done.map((row) => pairKey(row.runId, row.scorer))) }
}

/** The passes the hourly sample looks at: the ones of the last `JUDGE_WINDOW_MS`. */
export const judgeable = (db: Database, now: Date) =>
  judgeableBetween(db, new Date(now.getTime() - JUDGE_WINDOW_MS), now, now)

/** The backfills the owner asked for that are not done, oldest first. A scorer this build does not know is left out. */
export async function pendingBackfills(db: Database) {
  const rows = await db
    .select()
    .from(scorerBackfill)
    .where(isNull(scorerBackfill.doneAt))
    .orderBy(asc(scorerBackfill.id))
  return rows.flatMap((row) => {
    const scorer = scorerOf(row.scorer)
    return scorer ? [{ ...row, scorer }] : []
  })
}

/** What a verdict of a scorer cost on average, over the ones that recorded a cost; null with none. */
export async function averageCost(db: Database, scorer: ScorerKey): Promise<number | null> {
  const [row] = await db
    .select({ average: avg(scorerVerdict.costUsd) })
    .from(scorerVerdict)
    .where(and(eq(scorerVerdict.scorer, scorer), isNotNull(scorerVerdict.costUsd)))
  return row?.average === null || row?.average === undefined ? null : Number(row.average)
}

type Group = { scorer: ScorerKey; role: ScoredRole }

const known = (scorer: string, role: string): Group | undefined => {
  const found = scorerOf(scorer)
  return found && isScoredRole(role) ? { scorer: found.key, role } : undefined
}

/** A failed verdict, with the judge that recorded it: its model and the hash of its instructions (#1235). */
export type JudgedFailure = OpenFailure & { judgeModel: string; fingerprint: string | null }

/** The failed verdicts no proposal covers, of the last `RATE_WINDOW_MS`. */
export async function openFailures(db: Database, now: Date): Promise<JudgedFailure[]> {
  const rows = await db
    .select({
      id: scorerVerdict.id,
      scorer: scorerVerdict.scorer,
      role: scorerVerdict.role,
      at: scorerVerdict.createdAt,
      judgeModel: scorerVerdict.judgeModel,
      fingerprint: scorerVerdict.fingerprint,
    })
    .from(scorerVerdict)
    .where(
      and(
        eq(scorerVerdict.failed, true),
        isNull(scorerVerdict.proposalId),
        gte(scorerVerdict.createdAt, new Date(now.getTime() - RATE_WINDOW_MS)),
      ),
    )
  return rows.flatMap((row) => {
    const group = known(row.scorer, row.role)
    return group
      ? [
          {
            id: row.id,
            at: row.at,
            judgeModel: row.judgeModel,
            fingerprint: row.fingerprint,
            ...group,
          },
        ]
      : []
  })
}

/**
 * For each scorer and role that was proposed for before: whether the issue its last proposal filed is still
 * open, and when `trial` last recorded one. An issue that could not be read is `unread`, never closed.
 */
export async function groupFacts(
  db: Database,
  repository: string,
  issueState: IssueState,
): Promise<GroupFacts[]> {
  const rows = await db
    .select()
    .from(improvementProposal)
    .where(eq(improvementProposal.outcome, 'proposed'))
    .orderBy(desc(improvementProposal.id))
  const facts = new Map<string, GroupFacts & { issue?: number }>()
  for (const row of rows) {
    const group = known(row.scorer, row.role)
    if (!group) continue
    const key = `${group.scorer}:${group.role}`
    const fact = facts.get(key) ?? { ...group, openIssue: null, lastTrialAt: null }
    if (row.mode === 'trial' && fact.lastTrialAt === null) fact.lastTrialAt = row.createdAt
    if (row.issueNumber !== null && fact.issue === undefined) fact.issue = row.issueNumber
    facts.set(key, fact)
  }
  return Promise.all(
    [...facts.values()].map(async ({ issue, ...fact }): Promise<GroupFacts> => {
      if (issue === undefined) return fact
      try {
        const state = await issueState(repository, issue)
        return { ...fact, openIssue: state === 'open' ? { number: issue } : null }
      } catch {
        return { ...fact, openIssue: 'unread' }
      }
    }),
  )
}

/** The verdicts a proposal lists, oldest first, each with the task its pass worked on. */
export async function listedVerdicts(db: Database, ids: number[]): Promise<ListedVerdict[]> {
  if (ids.length === 0) return []
  const rows = await db
    .select({
      id: scorerVerdict.id,
      runId: scorerVerdict.runId,
      repository: task.repository,
      issueNumber: task.issueNumber,
      label: scorerVerdict.label,
      reason: scorerVerdict.reason,
      cause: scorerVerdict.cause,
    })
    .from(scorerVerdict)
    .innerJoin(task, eq(task.id, scorerVerdict.taskId))
    .where(inArray(scorerVerdict.id, ids))
    .orderBy(scorerVerdict.id)
  return rows.map((row) => ({ ...row, label: row.label ?? 'error' }))
}

/** How many judged verdicts a scorer has for a role in the last `RATE_WINDOW_MS`, and how many passed. */
export async function rateOf(db: Database, group: Group, now: Date): Promise<Rate> {
  const rows = await db
    .select({ failed: scorerVerdict.failed })
    .from(scorerVerdict)
    .where(
      and(
        eq(scorerVerdict.scorer, group.scorer),
        eq(scorerVerdict.role, group.role),
        eq(scorerVerdict.judged, true),
        gte(scorerVerdict.createdAt, new Date(now.getTime() - RATE_WINDOW_MS)),
      ),
    )
  return { judged: rows.length, passed: rows.filter((row) => !row.failed).length }
}
