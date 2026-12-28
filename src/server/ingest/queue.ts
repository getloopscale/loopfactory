import { drizzle } from 'drizzle-orm/node-postgres'
import type { QueueClient } from 'loopzero/server/jobs'

import { holdNewJob } from '../coordinator/queue-hold'
import { getDb, getPool } from '../db'
import * as schema from '../db/schema'

import { openFollowUpIssue, requestChanges } from '../panel/actions'
import { githubAppFromEnv } from '../factory/deps'
import { fetchIssue } from '../github/issues'
import { createIssuesApi } from '../github/issues-api'
import type { GithubApp } from '../github/app'
import { createGithubApi, type GithubApi } from '../github/pulls'

import { currentIssueOf, type IssueReader } from './current-issue'

import type { Reactions } from './pull-request'
import { recordDelivery, type Delivery } from './record'

/**
 * Stores the delivery and, when it created a task, queues the run in the same transaction: a task
 * row never exists without its job, and a job never exists for a task that rolled back.
 */
export async function recordAndQueue(
  delivery: Delivery,
  queue: QueueClient,
  followUp: Reactions['followUp'] = fileFollowUp,
  readIssue: IssueReader = readGithubIssue,
  // What a send-back asks GitHub: auto-merge to turn off (#1073), whether the pull request is in the merge queue
  // (#1625). The App is read only when a send-back asks it.
  pullRequests: { app: () => GithubApp; api: GithubApi } = {
    app: () => githubAppFromEnv(),
    api: createGithubApi(),
  },
) {
  const client = await getPool().connect()
  try {
    const enqueue = (input: { taskId: number }, key: string) =>
      queue
        .enqueueInTransaction(client, 'run-task', input, { idempotencyKey: key })
        .then(() => holdNewJob(drizzle(client, { schema }), input.taskId))
    const result = await recordDelivery(
      drizzle(client, { schema }),
      delivery,
      // A task that starts over already used its first key, and the queue would take the run as a duplicate.
      (taskId, restartedBy) =>
        enqueue({ taskId }, restartedBy ? `task-${taskId}-${restartedBy}` : `task-${taskId}`),
      // What a person wrote on the pull request is the panel's request for changes, in this transaction, inside a
      // savepoint: a refusal of GitHub undoes the send-back alone, and the delivery is kept with a finding (#1083).
      {
        sendBack: (tx, taskId, note) =>
          tx.transaction((inner) =>
            requestChanges(
              {
                db: inner,
                inTransaction: (work) => work(inner, (input, key) => enqueue(input, key)),
                // A task waiting for its checks has its auto-merge turned off first (#1073), and an open pull
                // request is asked whether it is in the merge queue (#1625); only they read the App.
                get github() {
                  return pullRequests.app()
                },
                api: pullRequests.api,
              },
              taskId,
              note,
            ),
          ),
        followUp,
      },
      // A pull request the factory did not open, claimed for review, is queued in the same transaction.
      (reviewId) =>
        queue.enqueueInTransaction(
          client,
          'review-pull-request',
          { reviewId },
          { idempotencyKey: `external-review-${reviewId}` },
        ),
      // A delivery that takes an issue or cancels its task is checked against the issue as it is now.
      readIssue,
    )
    return result
  } finally {
    client.release()
  }
}

/** Files the follow-up on GitHub, on a connection of its own: the claim it keeps must outlive a rolled back delivery. */
export const fileFollowUp: Reactions['followUp'] = (request) =>
  openFollowUpIssue({ db: getDb(), github: githubAppFromEnv(), issues: createIssuesApi() }, request)

/** Reads an issue as it is now, with a token scoped to its repository, through the rate gate (`fetchIssue`). */
export const readGithubIssue: IssueReader = async (repository, issueNumber) => {
  const { token } = await githubAppFromEnv().installationToken(repository)
  return currentIssueOf(repository, await fetchIssue(repository, issueNumber, token))
}
