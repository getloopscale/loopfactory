// A job delivered again after its worker stopped: the task fails with a reason of its own, where a
// person sees it unless a deploy recorded the interruption.
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import {
  agentMessage,
  decision,
  ingress,
  question,
  stageEvent,
  task,
  type TaskStage,
} from '../db/schema'
import { claimTurn, createSession, eventsAfter, getSession, sendMessage } from '../code/store'

import { retryableFailure } from '../../shared/panel'
import { FakeGithub } from '../../test/fake-github'
import { runDueRetries } from '../panel/retry-waiting'
import { recordDrainSql } from '../self-deploy/drain-record'
import { inTransactionForRun } from './resume-queue'
import { DRAIN_MS, drainWorkers, runDeploy } from '../self-deploy/deploy'
import { jobBackend } from './job-backend'
import { deliveredJob, holdRun } from './job-holder'
import { failStoppedTask, replacementKey, WORKER_STOPPED } from './job-redelivery'
import { AUTOMATIC_RETRIES } from './transitions'
import { claimNext } from './message-claim'

const runTask = vi.fn()
const jobDeps = vi.fn(async () => ({}))
vi.mock('./job-deps', () => ({ jobDeps }))
vi.mock('./run-task', () => ({ runTask, resumeTask: vi.fn() }))
// The readiness judge is an assistant: a first delivery in these tests goes straight to the run.
vi.mock('../scheduler/start-readiness', () => ({ startReadiness: vi.fn(async () => false) }))

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
  await jobBackend().migrate()
})
beforeEach(async () => {
  await getPool().query(
    'truncate table loopzero_jobs, code_event, code_session, agent_message, question, stage_event, task, ingress restart identity cascade',
  )
  await getPool().query("delete from setting where key like 'self-deploy:drain:%'")
  vi.resetAllMocks()
  jobDeps.mockResolvedValue({})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(() => getStorageManager().dispose())

let seeded = 0
async function aTask(stage: TaskStage, mergeSha?: string) {
  const db = getDb()
  const [i] = await db
    .insert(ingress)
    .values({
      deliveryId: `d-${stage}-${++seeded}`,
      event: 'issues',
      payload: {},
      outcome: 'task_created',
      code: 'issue_labeled',
      reason: 'r',
    })
    .returning({ id: ingress.id })
  const [t] = await db
    .insert(task)
    .values({
      ingressId: i!.id,
      repository: 'paulo/app',
      issueNumber: seeded,
      issueTitle: 't',
      stage,
    })
    .returning({ id: task.id })
  if (mergeSha) {
    await db.insert(stageEvent).values({ taskId: t!.id, stage: 'merge', detail: { sha: mergeSha } })
  }
  return t!.id
}

const stageOf = async (taskId: number) =>
  (await getDb().select({ stage: task.stage }).from(task).where(eq(task.id, taskId)))[0]?.stage

const lastEvent = async (taskId: number) => {
  const events = await getDb().select().from(stageEvent).where(eq(stageEvent.taskId, taskId))
  return events.at(-1)
}

const handler = async (module: string, input: Record<string, unknown>, attempt: number) => {
  const job = (await import(module)).default
  await job.handler({ input, signal: undefined, extendLease: async () => {}, attempt })
}

describe('a run-task delivered a second time', () => {
  it('fails the task with the reason of its own and starts nothing', async () => {
    const taskId = await aTask('build')

    await handler('../jobs/run-task', { taskId }, 2)

    expect(await stageOf(taskId)).toBe('failed')
    expect((await lastEvent(taskId))?.detail).toMatchObject({
      failedAt: 'build',
      error: WORKER_STOPPED,
      job: 'run-task',
      attempt: 2,
    })
    expect(jobDeps).not.toHaveBeenCalled()
    expect(runTask).not.toHaveBeenCalled()
  })

  it('leaves a task whose run already ended as it is', async () => {
    const taskId = await aTask('done')

    await handler('../jobs/run-task', { taskId }, 2)

    expect(await stageOf(taskId)).toBe('done')
    expect(await lastEvent(taskId)).toBeUndefined()
  })
})

describe('a merge-task delivered a second time', () => {
  it('fails a task left at its pull request, for a person, instead of acknowledging it', async () => {
    const taskId = await aTask('pr', 'abc1234')

    await handler('../jobs/merge-task', { taskId, sha: 'abc1234' }, 2)

    expect(await stageOf(taskId)).toBe('failed')
    expect((await lastEvent(taskId))?.detail).toMatchObject({
      failedAt: 'pr',
      error: WORKER_STOPPED,
      job: 'merge-task',
    })
    expect(jobDeps).not.toHaveBeenCalled()
  })

  it('leaves the merge of another commit alone', async () => {
    const taskId = await aTask('merge', 'def5678')

    const ended = await failStoppedTask(getDb(), taskId, {
      job: 'merge-task',
      attempt: 2,
      event: 'merge_stopped',
      sha: 'abc1234',
    })

    expect(ended).toEqual({
      status: 'skipped',
      reason: 'the merge the task waits for is of def5678, not abc1234',
    })
    expect(await stageOf(taskId)).toBe('merge')
  })
})

const claimedAt = new Date('2026-11-29T10:00:00.000Z')

/** A question of the task, answered, and claimed by a worker of `resume-task` when `claimed` is set. */
async function anAnswer(taskId: number, claimed = true) {
  const [q] = await getDb()
    .insert(question)
    .values({
      taskId,
      body: 'Should max count the ellipsis?',
      commentId: '9001',
      costUsd: 0.05,
      answer: 'Yes, count it.',
      answeredBy: 'paulo',
      answeredAt: new Date('2026-11-29T09:59:00.000Z'),
      resumedAt: claimed ? claimedAt : null,
    })
    .returning({ id: question.id })
  return q!.id
}

const resumedAtOf = async (questionId: number) =>
  (await getDb().select().from(question).where(eq(question.id, questionId)))[0]?.resumedAt

const resumeJobs = async () =>
  (
    await getPool().query<{ key: string; input: { taskId: number; questionId: number } }>(
      "select idempotency_key as key, input from loopzero_jobs where name = 'resume-task'",
    )
  ).rows

describe('a resume-task delivered a second time (#947)', () => {
  it('gives back the answer of a task its worker left waiting, and queues a resume of it', async () => {
    // The worker claimed the answer and stopped before the run recorded its first stage.
    const taskId = await aTask('waiting')
    const questionId = await anAnswer(taskId)

    await handler('../jobs/resume-task', { taskId, questionId }, 2)

    expect(await stageOf(taskId)).toBe('waiting')
    expect(await resumedAtOf(questionId)).toBeNull()
    expect(await resumeJobs()).toEqual([
      { key: replacementKey(questionId, claimedAt), input: { taskId, questionId } },
    ])
    expect(await lastEvent(taskId)).toBeUndefined()
    expect(jobDeps).not.toHaveBeenCalled()
  })

  it('leaves an older question of the task claimed and queues nothing', async () => {
    const taskId = await aTask('waiting')
    const older = await anAnswer(taskId)
    await anAnswer(taskId, false)

    await handler('../jobs/resume-task', { taskId, questionId: older }, 2)

    expect(await resumedAtOf(older)).toEqual(claimedAt)
    expect(await resumeJobs()).toEqual([])
    expect(await stageOf(taskId)).toBe('waiting')
  })

  it('leaves the question of another task claimed', async () => {
    const taskId = await aTask('waiting')
    const other = await aTask('waiting')
    const questionId = await anAnswer(other)

    await handler('../jobs/resume-task', { taskId, questionId }, 2)

    expect(await resumedAtOf(questionId)).toEqual(claimedAt)
    expect(await resumeJobs()).toEqual([])
  })

  it('fails a task whose run had left waiting, as before, and keeps its claim', async () => {
    const taskId = await aTask('build')
    const questionId = await anAnswer(taskId)

    await handler('../jobs/resume-task', { taskId, questionId }, 2)

    expect(await stageOf(taskId)).toBe('failed')
    expect((await lastEvent(taskId))?.detail).toMatchObject({ error: WORKER_STOPPED })
    expect(await resumedAtOf(questionId)).toEqual(claimedAt)
    expect(await resumeJobs()).toEqual([])
  })
})

/** Queues a job the way the factory does and answers its id. */
const aJob = async (name: string, input: Record<string, unknown>) =>
  (await jobBackend().enqueue({ name, input })).jobId

/** What `dequeue` does to the job a worker takes: one more attempt, under a lease. Answers the attempt. */
async function delivered(jobId: string): Promise<number> {
  const taken = await getPool().query<{ attempts: number }>(
    `update loopzero_jobs set attempts = attempts + 1, locked_until = now() + interval '120 seconds'
     where id = $1 returning attempts`,
    [jobId],
  )
  return taken.rows[0]!.attempts
}

const jobsNamed = async (name: string) =>
  (await getPool().query<{ id: string }>('select id from loopzero_jobs where name = $1', [name]))
    .rows

describe('the job a handler is a delivery of', () => {
  it('is the leased job of that name and attempt whose input holds the handler input', async () => {
    const taskId = await aTask('intake')
    // The queue keeps keys the handler's schema drops, and another task's job is not this one.
    const job = await aJob('run-task', { taskId, askingFrom: '2026-11-30T10:00:00.000Z' })
    await delivered(await aJob('run-task', { taskId: taskId + 1 }))
    await aJob('conversation', { taskId })

    expect(await deliveredJob(getDb(), 'run-task', { taskId }, 1)).toBeNull()
    await delivered(job)

    expect(await deliveredJob(getDb(), 'run-task', { taskId }, 1)).toBe(job)
    expect(await deliveredJob(getDb(), 'run-task', { taskId }, 2)).toBeNull()
    expect(await deliveredJob(getDb(), 'conversation', { taskId }, 1)).toBeNull()
  })

  it('is unknown when two leased jobs match', async () => {
    const taskId = await aTask('intake')
    await delivered(await aJob('run-task', { taskId }))
    await delivered(await aJob('run-task', { taskId, resume: true }))

    expect(await deliveredJob(getDb(), 'run-task', { taskId }, 1)).toBeNull()
  })

  it('is unknown for a job whose lease lapsed or that failed', async () => {
    const taskId = await aTask('intake')
    const job = await aJob('run-task', { taskId })
    await delivered(job)
    await getPool().query(`update loopzero_jobs set locked_until = now() - interval '1 second'`)
    expect(await deliveredJob(getDb(), 'run-task', { taskId }, 1)).toBeNull()

    await delivered(job)
    await getPool().query('update loopzero_jobs set failed_at = now()')
    expect(await deliveredJob(getDb(), 'run-task', { taskId }, 2)).toBeNull()
  })
})

describe('a run-task delivered again when the work is not its own (#948)', () => {
  it('records no failure for a task its first delivery queued again', async () => {
    const taskId = await aTask('intake')
    const first = await aJob('run-task', { taskId })
    // The first delivery ended held and queued the run again; its acknowledgement was lost.
    runTask.mockResolvedValueOnce({ status: 'held' })
    await handler('../jobs/run-task', { taskId }, await delivered(first))

    await handler('../jobs/run-task', { taskId }, await delivered(first))

    expect(await jobsNamed('run-task')).toHaveLength(2)
    expect(await stageOf(taskId)).toBe('intake')
    expect(await lastEvent(taskId)).toBeUndefined()
  })

  it('records the end of a delivery whose run threw, so its job fails nothing later', async () => {
    const taskId = await aTask('intake')
    const first = await aJob('run-task', { taskId })
    runTask.mockRejectedValueOnce(new Error('the sandbox is gone'))

    await expect(handler('../jobs/run-task', { taskId }, await delivered(first))).rejects.toThrow(
      'the sandbox is gone',
    )
    await handler('../jobs/run-task', { taskId }, await delivered(first))

    expect(await stageOf(taskId)).toBe('intake')
    expect(await lastEvent(taskId)).toBeUndefined()
  })

  it('records no failure for a task a newer job is running', async () => {
    const taskId = await aTask('intake')
    const first = await aJob('run-task', { taskId })
    runTask.mockResolvedValueOnce({ status: 'held' })
    await handler('../jobs/run-task', { taskId }, await delivered(first))
    const newer = (await jobsNamed('run-task')).find((job) => job.id !== first)!.id
    const again = await delivered(first)
    // The newer job's run is in `build` when the first job comes back.
    runTask.mockImplementationOnce(async () => {
      await getDb().update(task).set({ stage: 'build' }).where(eq(task.id, taskId))
      await handler('../jobs/run-task', { taskId }, again)
      return { status: 'done' }
    })

    await handler('../jobs/run-task', { taskId }, await delivered(newer))

    expect(again).toBe(2)
    expect(await stageOf(taskId)).toBe('build')
    expect(await lastEvent(taskId)).toBeUndefined()
  })

  it('fails the task its own delivery still holds, as before', async () => {
    const taskId = await aTask('build')
    const first = await aJob('run-task', { taskId })
    await delivered(first)
    // The worker took the run and stopped before it ended.
    await holdRun(getDb(), taskId, first)

    await handler('../jobs/run-task', { taskId }, await delivered(first))

    expect(await stageOf(taskId)).toBe('failed')
    expect((await lastEvent(taskId))?.detail).toMatchObject({
      failedAt: 'build',
      error: WORKER_STOPPED,
      job: 'run-task',
      attempt: 2,
    })
  })
})

describe('a code-turn delivered again when the turn is not its own (#948)', () => {
  const aTurn = async () => {
    const session = await createSession({
      title: 'Fix it',
      repository: 'paulo/app',
      baseBranch: 'workspace',
      workBranch: 'code/1',
      harness: 'claude-code',
      mode: 'code',
    })
    // The message queues the session's `code-turn` job.
    await sendMessage(session.id, 'first')
    return { sessionId: session.id, first: (await jobsNamed('code-turn'))[0]!.id }
  }
  const running = (sessionId: string) =>
    getPool().query(`update code_session set state = 'running' where id = $1`, [sessionId])

  it('leaves the session running when another job claimed the turn, with no error event', async () => {
    const { sessionId, first } = await aTurn()
    await delivered(first)
    const newer = await aJob('code-turn', { sessionId })
    expect((await claimTurn(sessionId, new Date(), newer)).kind).toBe('claimed')
    await running(sessionId)

    await handler('../jobs/code-turn', { sessionId }, await delivered(first))

    expect((await getSession(sessionId))?.state).toBe('running')
    const kinds = (await eventsAfter(sessionId, 0, 10)).map((event) => event.kind)
    expect(kinds).not.toContain('error')
  })

  it('fails the turn its own first delivery claimed, as before', async () => {
    const { sessionId, first } = await aTurn()
    await delivered(first)
    expect((await claimTurn(sessionId, new Date(), first)).kind).toBe('claimed')
    await running(sessionId)

    await handler('../jobs/code-turn', { sessionId }, await delivered(first))

    expect((await getSession(sessionId))?.state).toBe('failed')
    const events = await eventsAfter(sessionId, 0, 10)
    expect(events.filter((event) => event.kind === 'error').map((e) => e.content)).toEqual([
      WORKER_STOPPED,
    ])
  })
})

describe('a conversation delivered again when a message is not its own (#948)', () => {
  const aMessage = async (taskId: number) => {
    const [message] = await getDb()
      .insert(agentMessage)
      .values({ taskId, author: 'paulo', text: 'Why this approach?', mode: 'ask' })
      .returning({ id: agentMessage.id })
    return message!.id
  }
  const deliveryOf = async (id: number) =>
    (await getDb().select().from(agentMessage).where(eq(agentMessage.id, id)))[0]

  it('leaves a message another delivery claimed pending', async () => {
    const taskId = await aTask('done')
    const first = await aJob('conversation', { taskId })
    await delivered(first)
    const messageId = await aMessage(taskId)
    const newer = await aJob('conversation', { taskId })
    expect((await claimNext(getDb(), taskId, new Date(), undefined, newer))?.id).toBe(messageId)

    await handler('../jobs/conversation', { taskId }, await delivered(first))

    expect(await deliveryOf(messageId)).toMatchObject({ delivery: 'pending', reason: null })
  })

  it('fails the message its own first delivery claimed, as before', async () => {
    const taskId = await aTask('done')
    const first = await aJob('conversation', { taskId })
    await delivered(first)
    const messageId = await aMessage(taskId)
    expect((await claimNext(getDb(), taskId, new Date(), undefined, first))?.id).toBe(messageId)

    await handler('../jobs/conversation', { taskId }, await delivered(first))

    expect(await deliveryOf(messageId)).toMatchObject({
      delivery: 'failed',
      reason: WORKER_STOPPED,
    })
  })
})

async function recordDrain(id: number, _signal: AbortSignal, invocations: string[]) {
  const { record, confirm } = recordDrainSql(id, invocations)
  await getPool().query(record)
  return async (_signal: AbortSignal, invocation: string) => {
    await getPool().query(confirm(invocation))
  }
}

async function confirmedDrain() {
  const confirm = await recordDrain(83, new AbortController().signal, [busyInvocation])
  await confirm(new AbortController().signal, busyInvocation)
}

const busyInvocation = 'b'.repeat(32)
const crashedInvocation = 'a'.repeat(32)

it.each(['run-task', 'resume-task'])(
  'excludes an independently stopped %s with a live lease from another worker’s drain',
  async (name) => {
    const crashed = await aTask('verify')
    const input =
      name === 'resume-task'
        ? { taskId: crashed, questionId: await anAnswer(crashed) }
        : { taskId: crashed }
    const unrelated = await aJob(name, input)
    await delivered(unrelated)
    await holdRun(getDb(), crashed, unrelated, crashedInvocation)
    // A failed drain of this worker left a snapshot. Replaying the plan must not confirm it.
    await recordDrain(83, new AbortController().signal, [crashedInvocation])
    const busy = await aTask('review')
    const busyInput =
      name === 'resume-task' ? { taskId: busy, questionId: await anAnswer(busy) } : { taskId: busy }
    const killed = await aJob(name, busyInput)
    await delivered(killed)
    await holdRun(getDb(), busy, killed, busyInvocation)
    await confirmedDrain()
    await handler('../jobs/' + name, input, await delivered(unrelated))
    const failure = (await lastEvent(crashed))?.detail as Record<string, unknown>
    expect(failure).not.toHaveProperty('deployAttemptId')
    expect(retryableFailure(failure)).toBeNull()
    expect(await stageOf(crashed)).toBe('failed')
    await handler('../jobs/' + name, busyInput, await delivered(killed))
    expect((await lastEvent(busy))?.detail).toMatchObject({ deployAttemptId: 83 })
  },
)

it.each(['ended', 'superseded', 'cancelled'])(
  'leaves a recorded run alone after it is %s',
  async (change) => {
    const taskId = await aTask('verify')
    const jobId = await aJob('run-task', { taskId })
    await delivered(jobId)
    await holdRun(getDb(), taskId, jobId, busyInvocation)
    await confirmedDrain()
    if (change === 'superseded') await holdRun(getDb(), taskId, 'new-job', busyInvocation)
    else
      await getDb()
        .update(task)
        .set(change === 'ended' ? { runJobEndedAt: new Date() } : { stage: 'cancelled' })
        .where(eq(task.id, taskId))
    await handler('../jobs/run-task', { taskId }, await delivered(jobId))
    expect(await stageOf(taskId)).toBe(change === 'cancelled' ? 'cancelled' : 'verify')
    expect(await lastEvent(taskId)).toBeUndefined()
  },
)

it.each(['kill refused', 'deadline before kill'] as const)(
  'keeps an independent stop manual after a drain fails (%s)',
  async (failure) => {
    const taskId = await aTask('verify')
    const jobId = await aJob('run-task', { taskId })
    await delivered(jobId)
    await holdRun(getDb(), taskId, jobId, busyInvocation)
    const worker = 'loopfactory-worker@1.service'
    let elapsed = 0
    const calls: string[] = []
    const result = await drainWorkers(
      {
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms
        },
        run: async (_, args) => {
          if (args.includes('list-units')) return worker
          if (args.some((arg) => arg.includes('InvocationID')))
            return `Id=${worker}\nActiveState=deactivating\nMainPID=123\nInvocationID=${busyInvocation}`
          if (args.includes('--property=ActiveState,MainPID'))
            return 'ActiveState=deactivating\nMainPID=123'
          if (args.includes('show')) return 'deactivating'
          if (args.includes('kill')) {
            calls.push('kill')
            if (failure === 'kill refused') throw new Error(failure)
          }
          if (args.includes('restart')) calls.push('restart')
          return ''
        },
      },
      '/production',
      {},
      [],
      async (signal, invocations) => {
        const confirm = await recordDrain(83, signal, invocations)
        calls.push('record')
        if (failure === 'deadline before kill') elapsed = DRAIN_MS - 3000
        return confirm
      },
    ).then(
      () => 'success',
      (error: Error) => error.message,
    )
    await handler('../jobs/run-task', { taskId }, await delivered(jobId))
    const detail = (await lastEvent(taskId))?.detail as Record<string, unknown>
    expect(detail).toMatchObject({ error: WORKER_STOPPED, job: 'run-task' })
    expect(detail).not.toHaveProperty('deployAttemptId')
    expect(retryableFailure(detail)).toBeNull()
    expect(await stageOf(taskId)).toBe('failed')
    expect(result).toContain(failure === 'deadline before kill' ? 'deadline' : failure)
    expect(calls).toEqual(
      failure === 'deadline before kill' ? ['record', 'restart'] : ['record', 'kill', 'restart'],
    )
  },
)

it.each(['run-task refused', 'resume-task refused', 'stop refused', 'stop timed out'] as const)(
  'confirms each interrupted delivery independently when the drain fails (%s)',
  async (failure) => {
    const run = { taskId: await aTask('verify') }
    const resumed = await aTask('review')
    const resume = { taskId: resumed, questionId: await anAnswer(resumed) }
    const jobs = [
      {
        name: 'run-task',
        input: run,
        unit: 'loopfactory-worker@1.service',
        invocation: '1'.repeat(32),
      },
      {
        name: 'resume-task',
        input: resume,
        unit: 'loopfactory-worker@2.service',
        invocation: '2'.repeat(32),
      },
    ]
    const held = []
    for (const job of jobs) {
      const id = await aJob(job.name, job.input)
      await delivered(id)
      await holdRun(getDb(), job.input.taskId, id, job.invocation)
      held.push({ ...job, id })
    }
    let elapsed = 0
    const killed: string[] = []
    let restarted = false
    await expect(
      drainWorkers(
        {
          now: () => elapsed,
          sleep: async (ms) => {
            elapsed += ms
          },
          run: async (_, args) => {
            if (args.includes('list-units')) return jobs.map((j) => j.unit).join('\n')
            if (args.some((arg) => arg.includes('InvocationID')))
              return jobs
                .map(
                  (j, i) =>
                    `Id=${j.unit}\nActiveState=deactivating\nMainPID=${123 + i}\nInvocationID=${j.invocation}`,
                )
                .join('\n\n')
            if (args.includes('--property=ActiveState,MainPID')) {
              const job = jobs.find((j) => args.includes(j.unit))!
              return killed.includes(job.name)
                ? 'ActiveState=failed\nMainPID=0'
                : 'ActiveState=deactivating\nMainPID=123'
            }
            if (args.includes('show')) return 'deactivating\ndeactivating'
            if (args.includes('kill')) {
              for (const job of jobs.filter((j) => args.includes(j.unit))) {
                if (failure === job.name + ' refused') throw new Error(failure)
                killed.push(job.name)
              }
            }
            if (args.includes('stop') && !args.includes('--no-block')) {
              if (failure === 'stop refused') throw new Error(failure)
              if (failure === 'stop timed out') elapsed = DRAIN_MS - 2000
            }
            if (args.includes('restart')) restarted = true
            return ''
          },
        },
        '/production',
        {},
        [],
        (signal, invocations) => recordDrain(83, signal, invocations),
      ),
    ).rejects.toThrow(failure === 'stop timed out' ? 'deadline' : failure)
    expect(restarted).toBe(true)
    for (const { name, input, id } of held) {
      const interrupted = failure !== name + ' refused'
      expect(killed.includes(name)).toBe(interrupted)
      await handler('../jobs/' + name, input, await delivered(id))
      const event = await lastEvent(input.taskId)
      expect(event?.stage).toBe('failed')
      const detail = event?.detail as Record<string, unknown>
      expect(detail.deployAttemptId).toBe(interrupted ? 83 : undefined)
      expect(retryableFailure(detail)).toBe(interrupted ? 'deploy' : null)
    }
    expect(await resumedAtOf(resume.questionId)).toEqual(claimedAt)
  },
)

it('deploys and retries the interrupted build when kill reports an auxiliary process error', async () => {
  const taskId = await aTask('build')
  for (let i = 0; i < AUTOMATIC_RETRIES; i++) {
    await getDb()
      .insert(stageEvent)
      .values({ taskId, stage: 'intake', detail: { automatic: true } })
    await getDb().insert(stageEvent).values({ taskId, stage: 'build' })
  }
  const jobId = await aJob('run-task', { taskId })
  const definition = (await import('../jobs/run-task')).default
  const options = { maxAttemptsByName: { 'run-task': definition.maxAttempts! } }
  const [first] = await jobBackend().dequeue(options)
  expect(first.jobId).toBe(jobId)
  await holdRun(getDb(), taskId, jobId, busyInvocation)
  const commit = 'b'.repeat(40)
  const worker = 'loopfactory-worker@1.service'
  let elapsed = 0
  let killedAt: number | undefined
  let resumed = false
  const result = await runDeploy(
    {
      attemptId: 1,
      tag: 'v1.0.0',
      commit,
      before: 'a'.repeat(40),
      dir: '/production',
      remote: 'origin',
      healthUrl: 'http://localhost',
      waitMs: 1000,
      resultFile: '/state/result',
    },
    {
      recordDrain,
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms
      },
      run: async (_, args) => {
        if (args.includes('rev-parse')) return commit
        if (args.includes('list-units')) return worker
        if (args.some((arg) => arg.includes('InvocationID')))
          return `Id=${worker}\nActiveState=deactivating\nMainPID=123\nInvocationID=${busyInvocation}`
        if (args.includes('--property=ActiveState,MainPID') && killedAt !== undefined)
          return 'ActiveState=failed\nMainPID=0'
        if (args.includes('show')) return 'deactivating'
        if (args.includes('kill') && args.includes(worker)) {
          killedAt = elapsed
          // The stopped worker can no longer renew its lease. Let the real queue reclaim it.
          await getPool().query(
            "update loopzero_jobs set locked_until=now()-interval '1 second' where id=$1",
            [jobId],
          )
          throw new Error('Failed to send signal SIGKILL to auxiliary processes: Invalid argument')
        }
        if (args.includes('backup')) return JSON.stringify({ event: 'backup', path: '/dump' })
        if (args.includes('restart') && args.includes(worker)) resumed = true
        return ''
      },
      migrations: async () => 1,
      restore: async () => '',
      served: async () => ({ commit }),
    },
    {},
  )
  expect(result).toMatchObject({ outcome: 'deployed', commitAfter: commit })
  expect(killedAt).toBeGreaterThan(0)
  expect(killedAt).toBeLessThanOrEqual(DRAIN_MS)
  expect(resumed).toBe(true)
  expect(await stageOf(taskId)).toBe('build')
  const [again] = await jobBackend().dequeue(options)
  expect(again).toMatchObject({ jobId, attempts: 2 })
  await handler('../jobs/run-task', { taskId }, again.attempts)
  expect(await stageOf(taskId)).toBe('failed')
  expect(runTask).not.toHaveBeenCalled()

  expect((await lastEvent(taskId))?.detail).toMatchObject({
    failedAt: 'build',
    error: WORKER_STOPPED,
    deployAttemptId: 1,
  })
  const api = new FakeGithub()
  api.repo('paulo/app').heads.set(`factory/${seeded}`, 'pushed')
  const deps = {
    db: getDb(),
    api,
    inTransaction: inTransactionForRun,
    github: { installationToken: async () => ({ token: 't', expiresAt: new Date() }) },
    enqueueResume: async () => {},
    deleteSnapshot: async () => {},
  }
  const pass = () => runDueRetries(deps, { limit: 1 })
  expect(await pass()).toMatchObject({ started: 1 })
  expect(await pass()).toMatchObject({ started: 0 })
  expect(await stageOf(taskId)).toBe('intake')
  expect(api.callsTo('deleteBranch')).toEqual([])
  expect(await getDb().select().from(decision)).toEqual([])
  const queued = await getPool().query(
    "select input from loopzero_jobs where name = 'run-task' and attempts = 0",
  )
  expect(queued.rows).toEqual([{ input: { taskId, resume: true } }])
})

it('gives back a claimed answer still waiting even when the deploy confirmed its worker kill', async () => {
  const taskId = await aTask('waiting')
  const questionId = await anAnswer(taskId)
  const input = { taskId, questionId }
  const id = await aJob('resume-task', input)
  await delivered(id)
  await holdRun(getDb(), taskId, id, busyInvocation)
  await confirmedDrain()
  await handler('../jobs/resume-task', input, await delivered(id))
  expect(await stageOf(taskId)).toBe('waiting')
  expect(await resumedAtOf(questionId)).toBeNull()
  expect(
    (await resumeJobs()).filter((job) => job.key === replacementKey(questionId, claimedAt)),
  ).toEqual([{ key: replacementKey(questionId, claimedAt), input }])
  expect(await lastEvent(taskId)).toBeUndefined()
})

it.each(['verify', 'review'] as const)(
  'attributes a stopped resume in %s to its own drain',
  async (stage) => {
    const taskId = await aTask(stage)
    const questionId = await anAnswer(taskId)
    const input = { taskId, questionId }
    const id = await aJob('resume-task', input)
    await delivered(id)
    await holdRun(getDb(), taskId, id, busyInvocation)
    await confirmedDrain()
    await handler('../jobs/resume-task', input, await delivered(id))
    expect((await lastEvent(taskId))?.detail).toMatchObject({
      failedAt: stage,
      job: 'resume-task',
      error: WORKER_STOPPED,
      deployAttemptId: 83,
    })
    expect(await resumedAtOf(questionId)).toEqual(claimedAt)
  },
)

it('does not transfer a drain to a later run of the same task or a stopped merge', async () => {
  const taskId = await aTask('verify')
  const old = await aJob('run-task', { taskId })
  await delivered(old)
  await holdRun(getDb(), taskId, old, busyInvocation)
  const merge = { taskId: await aTask('merge', 'abc1234'), sha: 'abc1234' }
  const mergeId = await aJob('merge-task', merge)
  await delivered(mergeId)
  await confirmedDrain()
  const next = await aJob('run-task', { taskId })
  await delivered(next)
  await holdRun(getDb(), taskId, next)
  await handler('../jobs/run-task', { taskId }, await delivered(next))
  await handler('../jobs/merge-task', merge, await delivered(mergeId))
  for (const id of [taskId, merge.taskId]) {
    expect(await stageOf(id)).toBe('failed')
    expect((await lastEvent(id))?.detail).not.toHaveProperty('deployAttemptId')
  }
})
