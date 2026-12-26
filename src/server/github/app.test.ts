import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { CREDENTIAL_RENEWAL_MS } from '../factory/credential-renewal'

import { createGithubApp, DELIVERY_PAGE_CEILING, TOKEN_LIFE_LEFT_MS, type FetchLike } from './app'
import { RateLimited } from './rate-limit'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A fake GitHub: records every call and answers the two endpoints the app auth uses. */
function fakeGithub(
  options: {
    expiresInMs?: number
    installationStatus?: number
    permissions?: Record<string, string>
  } = {},
) {
  const calls: Call[] = []
  let minted = 0
  const fetch: FetchLike = async (url, init) => {
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method: init?.method ?? 'GET', headers, body })
    if (url.endsWith('/installation')) {
      return Response.json(
        options.installationStatus === 404
          ? { message: 'Not Found' }
          : { id: 4242, permissions: options.permissions },
        { status: options.installationStatus ?? 200 },
      )
    }
    if (url.endsWith('/access_tokens')) {
      minted += 1
      return Response.json(
        {
          token: `ghs_token_${minted}`,
          expires_at: new Date(Date.now() + (options.expiresInMs ?? 3_600_000)).toISOString(),
        },
        { status: 201 },
      )
    }
    return Response.json({ message: 'unexpected' }, { status: 500 })
  }
  return { fetch, calls, minted: () => minted }
}

const app = (fetch: FetchLike, extra = {}) =>
  createGithubApp({ appId: '123', privateKey, fetch, wait: async () => {}, ...extra })

describe('GitHub App installation tokens', () => {
  it('asks again, with a pause, when GitHub answers 502 looking up the installation', async () => {
    const github = fakeGithub()
    let failed = false
    const waits: number[] = []
    const fetch: FetchLike = async (url, init) => {
      if (!failed && url.endsWith('/installation')) {
        failed = true
        return new Response('bad', { status: 502 })
      }
      return github.fetch(url, init)
    }

    const minted = await app(fetch, {
      wait: async (ms: number) => {
        waits.push(ms)
      },
    }).installationToken('paulohenriquevn/aifactory-playground')

    expect(minted.token).toBeTruthy()
    expect(waits).toHaveLength(1)
  })

  it('asks again when the network drops the installation lookup', async () => {
    const github = fakeGithub()
    let failed = false
    const fetch: FetchLike = async (url, init) => {
      if (!failed && url.endsWith('/installation')) {
        failed = true
        throw new TypeError('fetch failed')
      }
      return github.fetch(url, init)
    }

    const minted = await app(fetch).installationToken('paulohenriquevn/aifactory-playground')

    expect(failed).toBe(true)
    expect(minted.token).toBeTruthy()
  })

  it('never asks the mint again when GitHub answers 502', async () => {
    const github = fakeGithub()
    let mints = 0
    const fetch: FetchLike = async (url, init) => {
      if (url.endsWith('/access_tokens')) {
        mints += 1
        return new Response('bad', { status: 502 })
      }
      return github.fetch(url, init)
    }

    await expect(app(fetch, { wait: async () => {} }).installationToken('o/a')).rejects.toThrow(
      /502/,
    )
    expect(mints).toBe(1)
  })

  it('always limits the token to the one repository it was asked for', async () => {
    const github = fakeGithub()
    await app(github.fetch).installationToken('paulohenriquevn/aifactory-playground')

    const mint = github.calls.find((c) => c.url.endsWith('/access_tokens'))
    expect(mint?.method).toBe('POST')
    expect(mint?.url).toContain('/app/installations/4242/')
    expect(mint?.body).toEqual({
      repositories: ['aifactory-playground'],
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        issues: 'write',
        checks: 'write',
      },
    })
  })

  it('asks for actions: write only from an installation that granted it', async () => {
    const granted = fakeGithub({ permissions: { actions: 'write' } })
    const token = await app(granted.fetch).installationToken('o/r')
    const body = (calls: { url: string; body?: unknown }[]) =>
      (calls.find((x) => x.url.endsWith('/access_tokens'))?.body as { permissions: object })
        .permissions
    expect(body(granted.calls)).toMatchObject({ actions: 'write', contents: 'write' })
    expect(token.actionsWrite).toBe(true)

    for (const permissions of [undefined, { actions: 'read' }]) {
      const lacking = fakeGithub({ permissions })
      const minted = await app(lacking.fetch).installationToken('o/r')
      expect(body(lacking.calls)).not.toHaveProperty('actions')
      expect(minted.actionsWrite).toBe(false)
    }
  })

  it('asks for statuses: read only from an installation that granted statuses', async () => {
    const body = (calls: { url: string; body?: unknown }[]) =>
      calls.find((x) => x.url.endsWith('/access_tokens'))?.body as {
        repositories: string[]
        permissions: object
      }
    for (const statuses of ['read', 'write']) {
      const granted = fakeGithub({ permissions: { statuses } })
      await app(granted.fetch).installationToken('o/r')
      expect(body(granted.calls).repositories).toEqual(['r'])
      expect(body(granted.calls).permissions).toMatchObject({
        statuses: 'read',
        contents: 'write',
      })
    }

    const lacking = fakeGithub({ permissions: { contents: 'write' } })
    const minted = await app(lacking.fetch).installationToken('o/r')
    expect(minted.token).toBeTruthy()
    expect(body(lacking.calls).permissions).not.toHaveProperty('statuses')
  })

  it('asks for the workflows permission, without which GitHub refuses a push that touches .github/workflows', async () => {
    const github = fakeGithub()
    await app(github.fetch).installationToken('paulohenriquevn/aifactory-playground', {
      workflows: true,
    })

    const mint = github.calls.find((c) => c.url.endsWith('/access_tokens'))
    expect((mint?.body as { permissions: Record<string, string> }).permissions.workflows).toBe(
      'write',
    )
  })

  it('leaves the workflows permission out of a token not asked for it', async () => {
    const github = fakeGithub()
    await app(github.fetch).installationToken('o/r')
    await app(github.fetch).installationToken('o/r', { workflows: false })

    const asked = github.calls
      .filter((c) => c.url.endsWith('/access_tokens'))
      .map((c) => (c.body as { permissions: Record<string, string> }).permissions)
    expect(asked).toHaveLength(2)
    for (const permissions of asked) expect(permissions).not.toHaveProperty('workflows')
  })

  it('keeps a token with workflows apart from one without, so neither is handed out for the other', async () => {
    const github = fakeGithub()
    const auth = app(github.fetch)
    const plain = await auth.installationToken('o/r')
    const workflow = await auth.installationToken('o/r', { workflows: true })
    expect(workflow.token).not.toBe(plain.token)
    expect((await auth.installationToken('o/r')).token).toBe(plain.token)
    expect((await auth.installationToken('o/r', { workflows: true })).token).toBe(workflow.token)
    expect((await auth.installationToken('o/r', { workflows: false })).token).toBe(plain.token)
    expect(github.minted()).toBe(2)
  })

  it('never sends an access_tokens request without a repository filter', async () => {
    const github = fakeGithub()
    const auth = app(github.fetch)
    await auth.installationToken('o/a')
    await auth.installationToken('o/b')

    const mints = github.calls.filter((c) => c.url.endsWith('/access_tokens'))
    expect(mints).toHaveLength(2)
    for (const mint of mints) {
      expect((mint.body as { repositories?: string[] }).repositories).toHaveLength(1)
    }
  })

  it('mints a read-only token for the private module repositories', async () => {
    const github = fakeGithub({ permissions: { actions: 'write', statuses: 'read' } })
    const auth = app(github.fetch)
    const read = await auth.installationToken('o/r', { read: ['contracts', 'b', 'contracts'] })

    const mint = github.calls.find((c) => c.url.endsWith('/access_tokens'))
    expect(mint?.body).toEqual({
      repositories: ['b', 'contracts'],
      permissions: { contents: 'read' },
    })
    expect(read.actionsWrite).toBe(false)
    // Kept apart from the run's own token, both ways.
    const plain = await auth.installationToken('o/r')
    expect(plain.token).not.toBe(read.token)
    expect((await auth.installationToken('o/r', { read: ['b', 'contracts'] })).token).toBe(
      read.token,
    )
    expect(github.minted()).toBe(2)
  })

  it('names the repositories of a read token GitHub refuses', async () => {
    const github = fakeGithub()
    const fetch: FetchLike = async (url, init) =>
      url.endsWith('/access_tokens')
        ? Response.json({ message: 'not accessible' }, { status: 422 })
        : github.fetch(url, init)
    await expect(app(fetch).installationToken('o/r', { read: ['contracts'] })).rejects.toThrow(
      'GitHub answered 422 minting a read token for o/contracts',
    )
    await expect(app(github.fetch).installationToken('o/r', { read: [] })).rejects.toThrow(/names/)
    await expect(app(github.fetch).installationToken('o/r', { read: ['x/y'] })).rejects.toThrow(
      /names/,
    )
  })

  it.each(['', 'justaname', 'a/b/c', '/b', 'a/', 'a b/c', 'o/*'])(
    'refuses the repository %j before calling GitHub',
    async (repo) => {
      const github = fakeGithub()
      await expect(app(github.fetch).installationToken(repo)).rejects.toThrow(/owner\/name/)
      expect(github.calls).toHaveLength(0)
    },
  )

  it('signs the app JWT with RS256 for the configured app id', async () => {
    const github = fakeGithub()
    await app(github.fetch).installationToken('o/r')

    const bearer = github.calls[0].headers.authorization.replace('Bearer ', '')
    const [header, payload, signature] = bearer.split('.')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    })
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    expect(claims.iss).toBe('123')
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600)
    const valid = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(createPublicKey(publicKey), signature, 'base64url')
    expect(valid).toBe(true)
  })

  it('reuses a token that is still valid, per repository', async () => {
    const github = fakeGithub()
    const auth = app(github.fetch)
    const first = await auth.installationToken('o/r')
    const second = await auth.installationToken('o/r')
    const other = await auth.installationToken('o/other')

    expect(second.token).toBe(first.token)
    expect(other.token).not.toBe(first.token)
    expect(github.minted()).toBe(2)
  })

  it('mints a new token when the cached one is about to expire', async () => {
    const github = fakeGithub({ expiresInMs: 30_000 })
    const auth = app(github.fetch)
    const first = await auth.installationToken('o/r')
    const second = await auth.installationToken('o/r')

    expect(second.token).not.toBe(first.token)
    expect(github.minted()).toBe(2)
  })

  it('never hands out a token that would expire before the run that takes it renews it', async () => {
    // A cached token with ten minutes left expired in the middle of a run, and GitHub answered 401 "Bad
    // credentials". A run now renews its token every CREDENTIAL_RENEWAL_MS, so one handed out must outlive that.
    const github = fakeGithub({ expiresInMs: 10 * 60_000 })
    const auth = app(github.fetch)
    const first = await auth.installationToken('o/r')
    const second = await auth.installationToken('o/r')

    expect(second.token).not.toBe(first.token)
    expect(TOKEN_LIFE_LEFT_MS).toBeGreaterThan(CREDENTIAL_RENEWAL_MS)
  })

  it('says so when the app is not installed on the repository', async () => {
    const github = fakeGithub({ installationStatus: 404 })
    await expect(app(github.fetch).installationToken('o/r')).rejects.toThrow(
      /not installed on o\/r/,
    )
  })

  it('does not put the token or the key in an error message', async () => {
    const github = fakeGithub({ installationStatus: 404 })
    const error = await app(github.fetch)
      .installationToken('o/r')
      .catch((e: Error) => e)
    expect(String((error as Error).message)).not.toContain('PRIVATE KEY')
  })
})

describe('the delivery log', () => {
  const row = (id: number | string, guid: string, status: number) => ({
    id,
    guid,
    delivered_at: '2026-11-04T12:00:00Z',
    status_code: status,
    event: 'issues',
  })

  it('reads deliveries with the App key, and follows the next page up to the limit', async () => {
    const calls: { url: string; auth: string }[] = []
    const fetch: FetchLike = async (url, init) => {
      calls.push({
        url,
        auth: String(Object.entries(init?.headers ?? {}).find(([k]) => k === 'authorization')?.[1]),
      })
      const second = url.includes('cursor=2')
      return Response.json([second ? row(3, 'c', 200) : row(1, 'a', 502)], {
        headers: second
          ? {}
          : {
              link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=2>; rel="next"',
            },
      })
    }

    const found = await app(fetch).hookDeliveries()

    expect(found.map((d) => [d.id, d.guid, d.statusCode])).toEqual([
      ['1', 'a', 502],
      ['3', 'c', 200],
    ])
    expect(found[0].deliveredAt).toEqual(new Date('2026-11-04T12:00:00Z'))
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.github.com/app/hook/deliveries?per_page=100',
      'https://api.github.com/app/hook/deliveries?per_page=100&cursor=2',
    ])
    expect(calls.every((c) => c.auth.startsWith('Bearer '))).toBe(true)
  })

  it('keeps a delivery id that is too big for a number exactly as GitHub wrote it', async () => {
    const fetch: FetchLike = async () =>
      new Response(
        '[{"id":3852181270593298432,"guid":"g","delivered_at":"2026-11-04T12:00:00Z","status_code":502,"event":"issues"}]',
      )
    const [found] = await app(fetch).hookDeliveries()
    expect(found.id).toBe('3852181270593298432')
    expect(String(Number('3852181270593298432'))).not.toBe('3852181270593298432')
  })

  it('stops at the page limit even when GitHub offers more', async () => {
    let served = 0
    const fetch: FetchLike = async () => {
      served += 1
      return Response.json([row(served, `g${served}`, 200)], {
        headers: { link: '<https://api.github.com/app/hook/deliveries?cursor=x>; rel="next"' },
      })
    }
    expect(await app(fetch).hookDeliveries({ pages: 2 })).toHaveLength(2)
    expect(served).toBe(2)
  })

  describe('back to a time', () => {
    const since = new Date('2026-11-04T00:00:00Z')
    const at = (iso: string, n: number) => ({ ...row(n, `g${n}`, 200), delivered_at: iso })
    const paged = (pages: (n: number) => object[], last = Infinity) => {
      let served = 0
      const fetch: FetchLike = async () => {
        served += 1
        return Response.json(pages(served), {
          headers:
            served < last
              ? { link: '<https://api.github.com/app/hook/deliveries?cursor=x>; rel="next"' }
              : {},
        })
      }
      return { fetch, served: () => served }
    }

    it('reads past three pages, and stops after the page that holds an older delivery', async () => {
      const lines: string[] = []
      const github = paged((n) =>
        n < 5
          ? [at('2026-11-04T06:00:00Z', n)]
          : [at('2026-11-04T00:00:00Z', n), at('2026-11-03T23:59:59Z', 99)],
      )
      const found = await app(github.fetch, { log: (l: string) => lines.push(l) }).hookDeliveries({
        since,
      })
      expect(github.served()).toBe(5)
      expect(found.map((d) => d.guid)).toEqual(['g1', 'g2', 'g3', 'g4', 'g5', 'g99'])
      expect(lines).toEqual([])
    })

    it('stops at the last page GitHub has', async () => {
      const lines: string[] = []
      const github = paged((n) => [at('2026-11-04T06:00:00Z', n)], 4)
      const found = await app(github.fetch, { log: (l: string) => lines.push(l) }).hookDeliveries({
        since,
      })
      expect(found).toHaveLength(4)
      expect(github.served()).toBe(4)
      expect(lines).toEqual([])
    })

    it('stops at the ceiling and says how many deliveries it read', async () => {
      const lines: string[] = []
      const github = paged((n) => [at('2026-11-04T06:00:00Z', n), at('2026-11-04T06:00:00Z', n)])
      const found = await app(github.fetch, { log: (l: string) => lines.push(l) }).hookDeliveries({
        since,
      })
      expect(github.served()).toBe(DELIVERY_PAGE_CEILING)
      expect(found).toHaveLength(2 * DELIVERY_PAGE_CEILING)
      expect(lines.map((l) => JSON.parse(l))).toEqual([
        {
          event: 'hook_deliveries_ceiling',
          pages: DELIVERY_PAGE_CEILING,
          deliveries: 2 * DELIVERY_PAGE_CEILING,
          since: since.toISOString(),
        },
      ])
    })

    it('keeps an explicit page limit', async () => {
      const github = paged((n) => [at('2026-11-04T06:00:00Z', n)])
      const found = await app(github.fetch, { log: () => {} }).hookDeliveries({ pages: 1, since })
      expect(found).toHaveLength(1)
      expect(github.served()).toBe(1)
    })
  })

  it('says what GitHub answered when it cannot list', async () => {
    const fetch: FetchLike = async () => Response.json({}, { status: 401 })
    await expect(app(fetch).hookDeliveries()).rejects.toThrow(
      'GitHub answered 401 listing deliveries',
    )
  })

  it('asks GitHub to send a delivery again, and checks it was accepted', async () => {
    const seen: { url: string; method: string }[] = []
    const ok: FetchLike = async (url, init) => {
      seen.push({ url, method: init?.method ?? 'GET' })
      return new Response('{}', { status: 202 })
    }
    await app(ok).redeliver('77')
    expect(seen).toEqual([
      { url: 'https://api.github.com/app/hook/deliveries/77/attempts', method: 'POST' },
    ])
    await expect(app(ok).redeliver('7/../x')).rejects.toThrow('not a delivery id')
    const refused: FetchLike = async () => new Response('{}', { status: 422 })
    await expect(app(refused).redeliver('77')).rejects.toThrow(
      'GitHub answered 422 redelivering 77',
    )
  })
})

const INSTALLATION = {
  id: 77,
  account: { login: 'paulo', type: 'User' },
  repository_selection: 'all',
  html_url: 'https://github.com/settings/installations/77',
}

describe('the repositories the App reaches', () => {
  const repo = (name: string, priv = false) => ({
    full_name: name,
    private: priv,
    default_branch: 'main',
  })

  function fakeInstall(pages: { repositories: ReturnType<typeof repo>[] }[]) {
    const calls: { url: string; auth: string; body: unknown }[] = []
    const fetch: FetchLike = async (url, init) => {
      const headers = Object.fromEntries(Object.entries(init?.headers ?? {}))
      calls.push({
        url,
        auth: headers.authorization,
        body: init?.body && JSON.parse(String(init.body)),
      })
      if (url.endsWith('/app/installations')) return Response.json([INSTALLATION])
      if (url.endsWith('/access_tokens'))
        return Response.json({ token: 'ghs_list' }, { status: 201 })
      const page = Number(new URL(url).searchParams.get('page'))
      return Response.json(pages[page - 1] ?? { repositories: [] })
    }
    return { fetch, calls }
  }

  it('lists them sorted, asks for a token that can only read metadata, and never names a repository', async () => {
    const { fetch, calls } = fakeInstall([
      { repositories: [repo('o/zeta', true), repo('o/alpha')] },
    ])

    const found = await app(fetch).installationRepositories()

    expect(found).toEqual([
      { fullName: 'o/alpha', private: false, defaultBranch: 'main' },
      { fullName: 'o/zeta', private: true, defaultBranch: 'main' },
    ])
    const mint = calls.find((c) => c.url.endsWith('/access_tokens'))
    expect(mint?.body).toEqual({ permissions: { metadata: 'read' } })
    expect(calls.find((c) => c.url.includes('/installation/repositories'))?.auth).toBe(
      'Bearer ghs_list',
    )
  })

  it('follows the pages while they are full, and stops at the first that is not', async () => {
    const full = Array.from({ length: 100 }, (_, i) => repo(`o/r${String(i).padStart(3, '0')}`))
    const { fetch, calls } = fakeInstall([
      { repositories: full },
      { repositories: [repo('o/last')] },
    ])

    const found = await app(fetch).installationRepositories()

    expect(found).toHaveLength(101)
    expect(calls.filter((c) => c.url.includes('/installation/repositories'))).toHaveLength(2)
  })

  it('says what GitHub answered when listing, minting or reading fails', async () => {
    const failing = (bad: string, status: number): FetchLike => {
      const ok = fakeInstall([{ repositories: [] }]).fetch
      return async (url, init) =>
        url.includes(bad) ? Response.json({}, { status }) : ok(url, init)
    }
    await expect(
      app(failing('/app/installations', 401)).installationRepositories(),
    ).rejects.toThrow('GitHub answered 401 listing installations')
    await expect(app(failing('/access_tokens', 403)).installationRepositories()).rejects.toThrow(
      'GitHub answered 403 minting a listing token',
    )
    await expect(
      app(failing('/installation/repositories', 500)).installationRepositories(),
    ).rejects.toThrow('GitHub answered 500 listing repositories')
  })
})

describe('how long the repository list is kept', () => {
  it('answers a second ask from memory, and asks GitHub again after fifteen seconds', async () => {
    let clock = 1_000_000
    let installationCalls = 0
    const fetch: FetchLike = async (url) => {
      if (url.endsWith('/app/installations')) {
        installationCalls += 1
        return Response.json([INSTALLATION])
      }
      if (url.endsWith('/access_tokens')) return Response.json({ token: 't' }, { status: 201 })
      return Response.json({
        repositories: [{ full_name: 'o/a', private: false, default_branch: 'main' }],
      })
    }
    const github = app(fetch, { now: () => clock })

    await github.installationRepositories()
    await github.installationRepositories()
    expect(installationCalls).toBe(1)

    clock += 14_999
    await github.installationRepositories()
    expect(installationCalls).toBe(1)

    clock += 2
    await github.installationRepositories()
    expect(installationCalls).toBe(2)
  })

  it('does not keep a failure', async () => {
    let fail = true
    const fetch: FetchLike = async (url) => {
      if (url.endsWith('/app/installations')) {
        return fail ? Response.json({}, { status: 502 }) : Response.json([])
      }
      return Response.json({})
    }
    const github = app(fetch)
    await expect(github.installationRepositories()).rejects.toThrow('502')
    fail = false
    expect(await github.installationRepositories()).toEqual([])
  })
})

describe('where the App is installed and who owns it', () => {
  it('reads each installation with its account and the page where its repositories are chosen', async () => {
    const fetch: FetchLike = async () =>
      Response.json([
        {
          id: 1,
          account: { login: 'paulo', type: 'User' },
          repository_selection: 'all',
          html_url: 'https://github.com/settings/installations/1',
        },
        {
          id: 2,
          account: { login: 'acme', type: 'Organization' },
          repository_selection: 'selected',
          html_url: 'https://github.com/organizations/acme/settings/installations/2',
        },
      ])
    expect(await app(fetch).installations()).toEqual([
      {
        id: 1,
        account: 'paulo',
        type: 'User',
        selection: 'all',
        url: 'https://github.com/settings/installations/1',
      },
      {
        id: 2,
        account: 'acme',
        type: 'Organization',
        selection: 'selected',
        url: 'https://github.com/organizations/acme/settings/installations/2',
      },
    ])
  })

  it('says what GitHub answered when it cannot list them or read the owner', async () => {
    const failing: FetchLike = async () => Response.json({}, { status: 401 })
    await expect(app(failing).installations()).rejects.toThrow(
      'GitHub answered 401 listing installations',
    )
    await expect(app(failing).owner()).rejects.toThrow('GitHub answered 401 reading the App')
  })

  it('names the account that owns the App', async () => {
    const fetch: FetchLike = async (url) => {
      expect(url).toBe('https://api.github.com/app')
      return Response.json({ owner: { login: 'paulo' } })
    }
    expect(await app(fetch).owner()).toBe('paulo')
  })

  it('reads the events the App subscribes to, and where its owner changes them', async () => {
    const fetch: FetchLike = async (url) => {
      expect(url).toBe('https://api.github.com/app')
      return Response.json({
        slug: 'my-app',
        owner: { login: 'paulo', type: 'User' },
        events: ['issues', 'issue_comment'],
      })
    }
    expect(await app(fetch).subscriptions()).toEqual({
      events: ['issues', 'issue_comment'],
      settingsUrl: 'https://github.com/settings/apps/my-app/permissions',
      owner: 'paulo',
    })
  })

  it('points at the organization settings when an organization owns the App', async () => {
    const fetch: FetchLike = async () =>
      Response.json({ slug: 'my-app', owner: { login: 'acme', type: 'Organization' }, events: [] })
    expect(await app(fetch).subscriptions()).toEqual({
      events: [],
      settingsUrl: 'https://github.com/organizations/acme/settings/apps/my-app/permissions',
      owner: 'acme',
    })
  })

  it('says what GitHub answered when it cannot read the subscribed events', async () => {
    const failing: FetchLike = async () => Response.json({}, { status: 401 })
    await expect(app(failing).subscriptions()).rejects.toThrow(
      'GitHub answered 401 reading the App',
    )
  })

  it('refuses an answer about the App that does not list its events', async () => {
    const odd: FetchLike = async () => Response.json({ slug: 'my-app', owner: { login: 'p' } })
    await expect(app(odd).subscriptions()).rejects.toThrow('GitHub described the App without')
  })
})

describe('what an installation was granted', () => {
  const answering = (status: number, body: unknown = {}) => {
    const urls: string[] = []
    const fetch: FetchLike = async (url) => {
      urls.push(url)
      return Response.json(body, { status })
    }
    return { fetch, urls }
  }

  it('reads the permissions of the installation that covers a repository, with the App key', async () => {
    const { fetch, urls } = answering(200, { id: 1, permissions: { contents: 'write' } })

    expect(await app(fetch).installationPermissions('o/r')).toEqual({ contents: 'write' })
    expect(urls).toEqual(['https://api.github.com/repos/o/r/installation'])
  })

  it('is nothing for a repository the App is not installed on', async () => {
    const { fetch } = answering(404, { message: 'Not Found' })
    expect(await app(fetch).installationPermissions('o/r')).toBeUndefined()
  })

  it('is no permission at all when GitHub names none', async () => {
    const { fetch } = answering(200, { id: 1 })
    expect(await app(fetch).installationPermissions('o/r')).toEqual({})
  })

  it('says what GitHub answered when it cannot be read, and refuses a name that is not a repository', async () => {
    const { fetch, urls } = answering(502)
    await expect(app(fetch).installationPermissions('o/r')).rejects.toThrow(
      'GitHub answered 502 reading the installation of o/r',
    )
    await expect(app(fetch).installationPermissions('o/r/x')).rejects.toThrow(/owner\/name/)
    expect(urls).toHaveLength(3)
  })
})

describe('the App refused for the rate limit', () => {
  it('throws RateLimited while minting a token, with the reset time', async () => {
    const spent: FetchLike = async () =>
      new Response('{"message":"API rate limit exceeded"}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1795000000' },
      })
    const error = await app(spent)
      .installationToken('o/r')
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RateLimited)
  })
})
