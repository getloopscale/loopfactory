import { createHash } from 'node:crypto'

import { and, eq } from 'drizzle-orm'

import type { Database } from '../db'
import { task } from '../db/schema'

/**
 * Who GitHub says can write to a repository. Only the author or someone with write access can edit an issue's
 * title or body, so an issue whose author is one of these was only ever edited by someone who can write.
 */
export const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
])

/** The hash of an issue's title and body, as the task records it when the issue was labelled. */
export function issueTextHash(title: string, body: string | null | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify([title, body ?? '']))
    .digest('hex')
}

/** What a run knows of the issue it is about to work on, and of the text the task was created from. */
export type IssueTrustFacts = {
  /** The hash recorded when the task was created or labelled again; null for a task from before #843. */
  recorded: string | null
  title: string
  body: string
  /** GitHub's `author_association` of the issue's author; absent when the reader does not say (Linear). */
  authorAssociation?: string
  /** Whether the factory's own App opened the issue (`byFactory`): GitHub calls it a `CONTRIBUTOR` (#932). */
  byFactory?: boolean
}

/**
 * The GitHub user id of the factory's own App (`<slug>[bot]`), from `GITHUB_APP_BOT_USER_ID`, which
 * `.env.local` sets. Undefined when it is not set or not a number, so nothing is trusted for it.
 */
export function appBotUserId(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const id = env.GITHUB_APP_BOT_USER_ID
  return id !== undefined && /^\d+$/.test(id) ? Number(id) : undefined
}

/**
 * Whether the factory's own App opened the issue, told by the author's user id and never by a login, which
 * another account could look like. Neither id known is never the factory.
 */
export const byFactory = (authorId: number | undefined, botUserId: number | undefined): boolean =>
  authorId !== undefined && botUserId !== undefined && authorId === botUserId

/**
 * Whether the issue's author can write to the repository, or is the factory's own App. A reader that does not
 * say is not GitHub's.
 */
export const trustedAuthor = (association: string | undefined, factory = false): boolean =>
  factory || association === undefined || TRUSTED_ASSOCIATIONS.has(association)

/**
 * Why the run must stop for the owner, or undefined when it may go on. GitHub lets only the author and people
 * with write access edit an issue, and does not say who made an edit: so a text that differs from the one that
 * was labelled is accepted when the author can write, and is the owner's to read when the author cannot, since
 * the change may be the author's. A task with no recorded hash is read the same way as a changed one.
 */
export function changedIssueText(facts: IssueTrustFacts): string | undefined {
  if (trustedAuthor(facts.authorAssociation, facts.byFactory)) return undefined
  const now = issueTextHash(facts.title, facts.body)
  if (facts.recorded === now) return undefined
  const what =
    facts.recorded === null
      ? 'the task has no record of the title and body it was labelled with'
      : 'the title or body of the issue changed since it was labelled'
  return `${what}, and its author is ${facts.authorAssociation}, not OWNER, MEMBER or COLLABORATOR, so the change may be theirs: read the issue, and add the factory label again to start the task over on the text as it is`
}

/**
 * Whether a run on this issue gets no knowledge base: its author cannot write to the repository and the
 * repository is public, so a stranger wrote what the agents read and anybody reads what they post. A
 * visibility that could not be read is taken as public.
 */
export const publicUntrusted = (
  association: string | undefined,
  isPrivate: boolean | undefined,
  factory = false,
): boolean => !trustedAuthor(association, factory) && isPrivate !== true

type IssueText = { title: string; body: string }

/** CRLF and LF are the same text: GitHub may store a body with either. */
const sameText = (a: IssueText, b: IssueText) =>
  a.title === b.title && a.body.replace(/\r\n/g, '\n') === b.body.replace(/\r\n/g, '\n')

/**
 * The text the factory's edit left on the issue: the title it read and the body it sent, or what GitHub answered
 * after the write when that is the same text stored another way. A read-back that differs is not taken, since
 * someone else may have edited the issue in between.
 */
export function textWritten(before: IssueText, sent: string, after?: IssueText): IssueText {
  const written = { title: before.title, body: sent }
  return after && sameText(after, written) ? after : written
}

/**
 * Records the text of an edit the factory made to a task's issue as the one the task was labelled with, so the
 * next run does not read it as the author's (#932). Only when the recorded hash is still that of the text the
 * edit started from: an edit the author made before it stays detectable, and a task with none keeps none.
 */
export async function recordFactoryEdit(
  db: Pick<Database, 'update'>,
  taskId: number,
  before: IssueText,
  written: IssueText,
): Promise<void> {
  await db
    .update(task)
    .set({ issueTextHash: issueTextHash(written.title, written.body) })
    .where(
      and(eq(task.id, taskId), eq(task.issueTextHash, issueTextHash(before.title, before.body))),
    )
}
