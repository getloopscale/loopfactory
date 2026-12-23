import { eq } from 'drizzle-orm'

import { UNBLOCKER_INSTRUCTIONS } from '../agents/prompts/unblocker'
import type { Database } from '../db'
import { task } from '../db/schema'
import { oneShotAssistant, type AssistantSpec } from '../factory/assistant'
import { coordinatorModel } from '../factory/models'
import { dataBlock } from '../factory/prompt-data'
import type { GithubApp } from '../github/app'

import type { Decision, RecordedAction } from './decide'
import type { ReadIssue } from './draft'
import type { TaskException } from './exceptions'
import { parseUnblock, unblockDecision } from './unblock'

/**
 * The step after `decide` for an escalation: the unblocker investigates what the coordinator would leave with a
 * person and proposes one action. It reads what the coordinator already read (the exception, its output and the
 * decisions recorded) plus the issue as GitHub holds it. It answers in one round, where the SDK turns tools off, so
 * it reads nothing more and declares no tool (#1047); it changes nothing, and merges nothing.
 */

/** A model that answers one message, with what the answer cost. */
export type Unblocker = (message: string) => Promise<{ response: string; cost: number }>

export type UnblockDeps = {
  db: Database
  github: GithubApp
  readIssue: ReadIssue
  /** Absent: an escalation stays an escalation. */
  unblocker?: Unblocker
}

/**
 * The unblocker as an assistant: no tool at all. It answers in one round, where the SDK turns tools off, so it
 * decides from the message alone (#1047); it reads an issue body anybody may have written, so the owner's base has
 * no use there either (#843).
 */
export const UNBLOCKER_SPEC: AssistantSpec = {
  system: UNBLOCKER_INSTRUCTIONS,
  tools: {},
  asks: {},
  knowledge: false,
}

const UNBLOCK_BUDGET_USD = 1

export function modelUnblocker(model: string = coordinatorModel()): Unblocker {
  return oneShotAssistant('unblocker', model, UNBLOCKER_SPEC, UNBLOCK_BUDGET_USD)
}

/** Kinds that belong to a repository, a release or the queue, not to a task's work: the unblocker leaves them. */
const NOT_THE_UNBLOCKERS = new Set<TaskException['kind']>([
  'release_ready',
  'release_retry',
  'release_blocked',
  'queue_blocked',
  'publication_stalled',
  // Only a person adds a security exception (`security-judge.ts`): no action of the closed set may skip it.
  'security',
  // A read that failed: the next read usually works, so it waits and is never worth a model call.
  'unknown',
])

/** How much of the evidence the message carries. */
const EVIDENCE_MAX = 12_000

export function unblockMessage(
  exception: TaskException,
  escalation: Decision,
  recorded: RecordedAction[],
  issue: { repo: string; number: number; title: string; body: string },
): string {
  const output = [exception.evidence, exception.checkOutput, exception.ciOutput]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, EVIDENCE_MAX)
  const before = recorded
    .map((r) => `- ${r.action} for ${r.exceptionKind}: ${r.outcome}`)
    .join('\n')
  return [
    `Task ${exception.taskId}. Issue ${issue.repo}#${issue.number}: ${issue.title}`,
    dataBlock('issue-body', issue.body),
    `Exception: ${exception.kind} on ${exception.head}`,
    `Why the coordinator would escalate: ${escalation.reason}`,
    exception.conflictsWith ? `The pull request conflicts with ${exception.conflictsWith}.` : '',
    dataBlock('evidence', output),
    `Decisions already recorded:\n${before || '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * What an escalation becomes once the unblocker investigated it. Anything but a task exception that escalates
 * passes through, and so does an escalation of `MAX_APPLIED`: the task used its budget, and a person decides. A read
 * or a model call that throws is kept as the decision's `failure`.
 */
export async function unblock(
  deps: UnblockDeps,
  exception: TaskException,
  decision: Decision,
  recorded: RecordedAction[],
): Promise<Decision> {
  if (
    !deps.unblocker ||
    decision.action !== 'escalate' ||
    decision.limit === 'family' ||
    exception.ownerOnly ||
    NOT_THE_UNBLOCKERS.has(exception.kind)
  ) {
    return decision
  }
  let answer: { response: string; cost: number }
  try {
    const [row] = await deps.db.select().from(task).where(eq(task.id, exception.taskId))
    if (!row) throw new Error(`task ${exception.taskId} does not exist`)
    const { token } = await deps.github.installationToken(row.repository)
    const issue = await deps.readIssue(row.repository, row.issueNumber, token)
    answer = await deps.unblocker(
      unblockMessage(exception, decision, recorded, {
        repo: row.repository,
        number: row.issueNumber,
        title: issue.title,
        body: issue.body,
      }),
    )
  } catch (error) {
    return { ...decision, failure: error instanceof Error ? error.message : String(error) }
  }
  const unblocked = unblockDecision(
    exception,
    decision,
    parseUnblock(answer.response),
    recorded,
    answer.response.slice(0, 4_000),
  )
  return { ...unblocked, costUsd: answer.cost }
}
