import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FetchLike } from '../github/app'
import { createIssuesApi } from '../github/issues-api'
import { createGithubApi } from '../github/pulls'

import { blockDetail, GuardBlocked, GuardUnreached, outputGuard, type GuardRecord } from './guard'
import { guardValue } from './guard-store'
import { retryableFailure } from '../../shared/panel'
import { pauseAfter } from '../factory/provider-pause'

/**
 * Fakes built at run time, never written out: a console key the stub accepts, and a GitHub token shape the credential
 * validator catches. Neither is a credential of anything.
 */
const TOKEN = ['loopscale', 'live', 'x'.repeat(24)].join('_')
const FAKE = ['ghp', 'x'.repeat(36)].join('_')
const TEXT = `token is ${FAKE}`
const REWRITTEN = 'token is [REDACTED]'

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void

let server: Server
let handler: Handler
let asked: { method?: string; url?: string; body: unknown }[]
let env: Record<string, string>
let records: GuardRecord[]

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** The guard behind the console edge, as the evidence of #1956 shows it: a credential is blocked. */
const blocking: Handler = (_req, _body, res) =>
  json(res, 422, { code: 'POLICY_BLOCKED', policy: 'credential_leak', reason: 'a credential' })

beforeEach(async () => {
  asked = []
  records = []
  handler = (_req, _body, res) => json(res, 200, { action: 'allow' })
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      asked.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined })
      handler(req, body, res)
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  env = {
    FACTORY_TRUST_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust`,
    FACTORY_TRUST_TOKEN: TOKEN,
  }
})

afterEach(async () => {
  await new Promise<void>((ok) => server.close(() => ok()))
})

/** GitHub, answering every write, keeping what was posted. */
function github() {
  const posted: { url: string; method: string; body: Record<string, unknown> }[] = []
  const fetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET'
    if (method !== 'GET') {
      posted.push({ url, method, body: JSON.parse(String(init?.body ?? '{}')) })
    }
    if (method === 'GET') return new Response('[]', { status: 200 })
    // GitHub answers a review with 200 and every other write here with 201.
    return new Response(JSON.stringify({ id: 9, number: 12, html_url: 'https://x/12' }), {
      status: url.endsWith('/reviews') ? 200 : 201,
    })
  }
  return { fetch, posted }
}

const guard = () =>
  outputGuard({
    env,
    record: async (record) => {
      records.push(record)
    },
  })

const comment = (g: ReturnType<typeof github>) =>
  createGithubApi(g.fetch, async () => {}, guard()).commentOnIssue('o/r', 'tok', 7, TEXT)

describe('the inline guard over published text (#1956)', () => {
  it('sends the text as output and posts it as it was on allow', async () => {
    const g = github()
    await comment(g)
    expect(asked).toEqual([
      {
        method: 'POST',
        url: '/v1/trust/guard',
        body: { direction: 'output', content: TEXT },
      },
    ])
    expect(g.posted).toEqual([
      expect.objectContaining({ url: 'https://api.github.com/repos/o/r/issues/7/comments' }),
    ])
    expect(g.posted[0].body).toEqual({ body: TEXT })
  })

  it('posts the rewritten text the recorded document answers as modified (#2039)', async () => {
    handler = (_req, _body, res) => json(res, 200, { action: 'modify', modified: REWRITTEN })
    const g = github()
    await comment(g)
    expect(g.posted).toHaveLength(1)
    expect(g.posted[0].body).toEqual({ body: REWRITTEN })
    expect(JSON.stringify(g.posted)).not.toContain(FAKE)
  })

  it('posts the rewritten text on modify', async () => {
    handler = (_req, _body, res) => json(res, 200, { action: 'modify', content: REWRITTEN })
    const g = github()
    await comment(g)
    expect(g.posted).toHaveLength(1)
    expect(g.posted[0].body).toEqual({ body: REWRITTEN })
    expect(JSON.stringify(g.posted)).not.toContain(FAKE)
  })

  it('posts nothing on 422 and records the policy, never the text', async () => {
    handler = (_req, _body, res) =>
      json(res, 422, {
        code: 'POLICY_BLOCKED',
        policy: 'credential_leak',
        reason: `found ${FAKE}`,
      })
    const g = github()
    const error = await comment(g).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GuardBlocked)
    expect(error).toMatchObject({ policy: 'credential_leak' })
    expect(g.posted).toEqual([])

    const detail = blockDetail(error)
    expect(detail).toEqual({
      policyBlocked: { policy: 'credential_leak', reason: expect.any(String) },
    })
    expect(records).toEqual([
      expect.objectContaining({ outcome: 'blocked', policy: 'credential_leak' }),
    ])
    // What the run records (the stage event's error and detail) and the `setting` row hold no copy of the text.
    const kept = [
      (error as Error).message,
      JSON.stringify(detail),
      ...records.map(guardValue),
    ].join(' ')
    expect(kept).toContain('credential_leak')
    expect(kept).not.toContain(FAKE)
    expect(kept).not.toContain(TEXT)
    // A blocked post is no outage: the task goes to the owner rather than being retried.
    expect(retryableFailure({ error: (error as Error).message })).toBeNull()
  })

  it('posts nothing when the guard is down, and the failure is retried like a GitHub outage', async () => {
    await new Promise<void>((ok) => server.close(() => ok()))
    const g = github()
    const error = await comment(g).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GuardUnreached)
    expect(g.posted).toEqual([])
    expect(records).toEqual([expect.objectContaining({ outcome: 'unreached' })])
    expect(retryableFailure({ error: (error as Error).message })).toBe('environment')
    // The server is closed already; afterEach closes it again harmlessly.
    server = createServer()
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  })

  it('posts nothing on any other answer, and keeps no quote of the answer', async () => {
    const answers: Handler[] = [
      (_req, _body, res) => json(res, 200, { action: 'maybe' }),
      (_req, _body, res) => json(res, 200, { action: 'modify' }),
      (_req, _body, res) => json(res, 200, { action: 'modify', modified: 7 }),
      (_req, _body, res) => json(res, 422, { code: 'INVALID', message: TEXT }),
      (_req, _body, res) => json(res, 500, { echo: TEXT }),
      (_req, _body, res) => {
        res.writeHead(429, { 'retry-after': '3' })
        res.end()
      },
      (_req, _body, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('not json')
      },
    ]
    for (const answer of answers) {
      handler = answer
      const g = github()
      const error = await comment(g).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GuardUnreached)
      expect((error as Error).message).not.toContain(FAKE)
      expect(g.posted).toEqual([])
    }
    expect(records.map((r) => r.outcome)).toEqual(answers.map(() => 'unreached'))
  })

  it('is the identity with the trust layer off: nothing is called and the text is posted as today', async () => {
    const send = vi.fn()
    const off = outputGuard({ env: {}, send: send as never })
    expect(await off(TEXT)).toBe(TEXT)
    expect(send).not.toHaveBeenCalled()

    const g = github()
    await createGithubApi(g.fetch, async () => {}, off).commentOnIssue('o/r', 'tok', 7, TEXT)
    expect(g.posted[0].body).toEqual({ body: TEXT })
  })

  it('guards each text of a pull request, a review, a release and an issue', async () => {
    handler = (_req, body, res) =>
      json(res, 200, {
        action: 'modify',
        content: `guarded ${(JSON.parse(body) as { content: string }).content}`,
      })
    const g = github()
    const api = createGithubApi(g.fetch, async () => {}, guard())
    await api.openPullRequest('o/r', 'tok', {
      head: 'factory/1',
      base: 'main',
      title: 'T',
      body: 'B',
    })
    await api.postPullRequestReview('o/r', 'tok', 12, { sha: 'abc', body: 'R' })
    await api.createRelease('o/r', 'tok', {
      tag: 'v1.0.0',
      sha: 'abc',
      name: 'N',
      body: 'Notes',
      prerelease: false,
    })
    await createIssuesApi(g.fetch, guard()).createIssue('o/r', 'tok', { title: 'I', body: 'Why' })

    const bodies = g.posted.map((p) => p.body)
    expect(bodies[0]).toMatchObject({ title: 'guarded T', body: 'guarded B' })
    expect(bodies[1]).toMatchObject({ body: 'guarded R' })
    expect(bodies[2]).toMatchObject({ name: 'guarded N', body: 'guarded Notes' })
    expect(bodies[3]).toMatchObject({ title: 'guarded I', body: 'guarded Why' })
  })

  it("never lets the guard's words make a blocked post look like an outage or a provider refusal", async () => {
    // A reason and a policy name holding what the factory reads as the environment or the sandbox provider.
    const words =
      'upstream ECONNRESET, socket 503 429, Status code 402, team is blocked: credit_exhausted'
    for (const answer of [
      { code: 'POLICY_BLOCKED', policy: 'content_rule', reason: words },
      { code: 'POLICY_BLOCKED', policy: words, reason: '' },
      { code: 'POLICY_BLOCKED', policy: 'socket_rule', reason: '' },
    ]) {
      handler = (_req, _body, res) => json(res, 422, answer)
      const error = await guard()('hello there').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GuardBlocked)
      const message = (error as Error).message
      // What the run records as its error, as `run-task.ts` records it.
      const detail = { error: message, ...blockDetail(error) }
      expect(retryableFailure(detail)).toBeNull()
      // Even where only the message is read, as the coordinator and the provider pause read it.
      expect(retryableFailure({ error: message })).toBeNull()
      expect(retryableFailure({ error: `opening a pull request: ${message}` })).toBeNull()
      expect(pauseAfter(message, new Date(), null)).toBeNull()
    }
    // A policy name outside the plain words a policy is named with is not kept as it came.
    expect(
      records
        .filter((r) => r.outcome === 'blocked')
        .map((r) => r.outcome === 'blocked' && r.policy),
    ).toEqual(['content_rule', 'unnamed', 'socket_rule'])
  })

  it('blocks a credential the way the evidence shows', async () => {
    handler = blocking
    await expect(guard()(TEXT)).rejects.toThrow(/policy credential_leak/)
  })
})
