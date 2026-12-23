import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { getPool, getDb, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { ingress, task } from '../db/schema'
import { jobBackend } from './job-backend'
import { queueApproved } from './merge-task'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
  await getPool().query('truncate table loopzero_jobs, task, ingress restart identity cascade')
})
afterAll(() => getStorageManager().dispose())

it('keeps the second approved task queued until the first evaluation ends', async () => {
  for (const issueNumber of [1, 2]) {
    const [delivery] = await getDb()
      .insert(ingress)
      .values({
        deliveryId: String(issueNumber),
        event: 'issues',
        payload: {},
        outcome: 'task_created',
        code: 'issue_labeled',
        reason: 'test',
      })
      .returning()
    const sha = String(issueNumber).repeat(40)
    const [row] = await getDb()
      .insert(task)
      .values({
        ingressId: delivery.id,
        repository: 'owner/app',
        issueNumber,
        issueTitle: 'test',
        headSha: sha,
        stage: 'review',
      })
      .returning()
    await queueApproved(
      row.id,
      {
        sha,
        branch: 'factory/' + issueNumber,
        attempts: 1,
        costUsd: 1,
        agentSummary: 'done',
        reviewer: 'test',
        title: 'test',
        issueTitle: 'test',
        pullRequestBody: 'body',
      },
      {
        mode: 'auto',
        paths: ['src/server/agents/chat.ts'],
        untrusted: false,
        review: { verdict: 'approve', summary: 'approved', findings: [] },
      },
    )
  }
  const backend = jobBackend()
  const jobs = await backend.dequeue({ batchSize: 2 })
  expect(jobs).toHaveLength(1)
  expect(jobs[0]).toMatchObject({ name: 'evaluate-change', input: { taskId: 1 } })
  expect(await backend.dequeue({ batchSize: 1 })).toEqual([])
  await backend.ack(jobs[0].jobId)
  expect(await backend.dequeue({ batchSize: 1 })).toMatchObject([
    { name: 'evaluate-change', input: { taskId: 2 } },
  ])
})
