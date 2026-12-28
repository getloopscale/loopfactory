import { z } from 'zod'

import { stagingCookie, type StagingAccess } from './session'

export const CANARY_LIMIT_MS = 10 * 60_000
const POLL_MS = 10_000
const issue = z.object({
  repository: z.string(),
  number: z.number().int().positive(),
  started: z.literal(true),
})
const task = z.object({
  id: z.number().int().positive(),
  repository: z.string(),
  issueNumber: z.number(),
})
const board = z.object({ tasks: z.array(task) })
const detail = z.object({ task, timeline: z.array(z.object({ stage: z.string() })) })

/** The sandbox event proves a worker took this issue, even if it moved on between polls.
 * TaskCard.attempts counts attempts that reached the checks, not leases. Never retry the POST on an ambiguous response. */
export async function runCanary(
  access: StagingAccess,
  repository: string,
  roundId: number,
  {
    fetcher = fetch,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: { fetcher?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string | undefined> {
  const deadline = now() + CANARY_LIMIT_MS
  let operation = 'sign in'
  let waiting = 'start the canary'
  try {
    const cookie = await stagingCookie(access, fetcher)
    async function request(path: string, body?: object) {
      operation = path
      const response = await fetcher(new URL('/api/panel/' + path, access.url), {
        method: body ? 'POST' : 'GET',
        headers: {
          cookie,
          ...(body && { 'content-type': 'application/json', 'x-loopzero-action': '1' }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(0, Math.min(30_000, deadline - now()))),
        redirect: 'error',
      })
      if (!response.ok) throw new Error()
      return response.json()
    }
    const created = issue.parse(
      await request('jobs', {
        repository,
        title: `Release check canary for round ${roundId}`,
        body: 'Report the project name. Make no changes and open no pull request.',
        start: true,
      }),
    )
    // GitHub's current spelling, the saved job and the webhook can differ in case.
    const expectedRepository = repository.toLowerCase()
    if (created.repository.toLowerCase() !== expectedRepository)
      return 'Staging returned a job on a different repository.'
    const matches = (row: z.infer<typeof task>) =>
      row.repository.toLowerCase() === expectedRepository && row.issueNumber === created.number
    const name = `${repository}#${created.number}`
    waiting = `see the task for ${name} on the board`
    let id: number | undefined
    while (now() < deadline) {
      id ??= board.parse(await request('tasks')).tasks.find(matches)?.id
      if (id && now() < deadline) {
        waiting = `see a worker reach sandbox for ${name}`
        const read = detail.parse(await request(`tasks/${id}`))
        if (read.task.id !== id || !matches(read.task)) return 'Staging returned a different task.'
        if (now() <= deadline && read.timeline.some((event) => event.stage === 'sandbox')) return
      }
      if (now() < deadline) await sleep(Math.min(POLL_MS, deadline - now()))
    }
  } catch {
    if (now() < deadline)
      return `Staging could not complete the canary request (${operation}) to ${waiting}.`
  }
  return `Timed out after 10 minutes waiting to ${waiting}.`
}
