import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import type { GithubApi } from '../github/pulls'

import { shipmentOf } from '../../shared/business-board'
import {
  issueComment,
  readsIssueFirst,
  supersededOrTag,
  versionsDetail,
  versionsFor,
  type Shipment,
} from './ship'

const shipment: Shipment = {
  repository: 'o/r',
  token: 't',
  promotedSha: 'abcdef1234',
  releaseBranch: 'main',
  askedTaskId: 1,
  actor: 'human',
  tags: [
    { tag: '@s/a@1.0.0', url: 'https://x/a' },
    { tag: '@s/b@2.0.0', url: 'https://x/b' },
  ],
}

const MANIFESTS: Record<string, string> = {
  'packages/a/package.json': JSON.stringify({ name: '@s/a', version: '1.0.0' }),
  'packages/b/package.json': JSON.stringify({ name: '@s/b', version: '2.0.0' }),
  'packages/c/package.json': JSON.stringify({ name: '@s/c', version: '0.0.0', private: true }),
  '.changeset/config.json': JSON.stringify({ ignore: ['@s/c'] }),
}

const api = (changed: string[], fails = false) =>
  ({
    changedFiles: async () => {
      if (fails) throw new Error('comparison too large')
      return changed.map((path) => ({ path, status: 'modified' }))
    },
    filePaths: async () => Object.keys(MANIFESTS),
    readFile: async (_r: string, _t: string, path: string) => MANIFESTS[path],
  }) as unknown as GithubApi

describe('issueComment', () => {
  it('names no version of a package the task did not change, when it changed only an ignored one', async () => {
    const body = await issueComment(api(['packages/c/src/x.ts']), shipment, 'm1')
    expect(body).not.toContain('@s/a@1.0.0')
    expect(body).not.toContain('@s/b@2.0.0')
    expect(body).toContain('Released to `main` in abcdef1')
    expect(body).toContain('not published to npm')
  })

  it('names the version of the package the task changed and not the others', async () => {
    const body = await issueComment(api(['packages/a/src/x.ts']), shipment, 'm1')
    expect(body).toContain('Available in `@s/a@1.0.0`')
    expect(body).not.toContain('@s/b@2.0.0')
  })

  it('does not claim a version when the change cannot be read', async () => {
    const body = await issueComment(api([], true), shipment, 'm1')
    expect(body).not.toContain('@s/')
    expect(body).toContain('could not be determined')
  })

  it('names every tag of a release that is not a changesets one', async () => {
    const plain = { ...shipment, tags: [{ tag: 'v1.0.0', url: 'https://x/v' }] }
    expect(await issueComment(api([]), plain, 'm1')).toContain('Available in `v1.0.0`')
  })
})

describe('the versions a task records on its release (#1193)', () => {
  const recorded = async (changed: string[], fails = false, merged: string | null = 'm1') => ({
    tag: shipment.tags.map((t) => t.tag).join(', '),
    ...versionsDetail(await versionsFor(api(changed, fails), shipment, merged)),
  })

  it('records only the package the task changed in a multi-package release', async () => {
    const detail = await recorded(['packages/a/src/x.ts'])
    expect(detail.versions).toEqual(['@s/a@1.0.0'])
    expect(shipmentOf(detail).versions).toEqual(['@s/a@1.0.0'])
  })

  it('records no version for a change to an unpublished package, or a resolved task', async () => {
    expect((await recorded(['packages/c/src/x.ts'])).versions).toEqual([])
    expect((await recorded([], false, null)).versions).toEqual([])
    expect(shipmentOf(await recorded(['packages/c/src/x.ts']))).toEqual({
      shipped: false,
      versions: [],
    })
  })

  it('records nothing it could not read, so no package of the release is claimed', async () => {
    const detail = await recorded([], true)
    expect('versions' in detail).toBe(false)
    expect(shipmentOf(detail)).toEqual({ shipped: false, versions: [] })
    // Not even the one package of a single-package release is taken as the task's.
    const one = { ...shipment, tags: [shipment.tags[0]] }
    const single = {
      tag: one.tags[0].tag,
      ...versionsDetail(await versionsFor(api([], true), one, 'm1')),
    }
    expect(shipmentOf(single)).toEqual({ shipped: false, versions: [] })
  })
})

describe('readsIssueFirst', () => {
  const known = { ownFailures: new Set([2]), claimed: new Set([3]) }

  it('reads the issue of a task a cut release claimed (#781)', () => {
    expect(readsIssueFirst({ id: 3, stage: 'released' }, { askedTaskId: 1 }, known)).toBe(true)
  })

  it('reads the issue of a task released by its own failed publication', () => {
    expect(readsIssueFirst({ id: 2, stage: 'released' }, { askedTaskId: 1 }, known)).toBe(true)
  })

  it('tells the asked task and a finished one without reading', () => {
    expect(readsIssueFirst({ id: 3, stage: 'released' }, { askedTaskId: 3 }, known)).toBe(false)
    expect(readsIssueFirst({ id: 3, stage: 'done' }, { askedTaskId: 1 }, known)).toBe(false)
    expect(readsIssueFirst({ id: 4, stage: 'released' }, { askedTaskId: 1 }, known)).toBe(false)
  })
})

describe('supersededOrTag', () => {
  it('takes a failed own release whose tag could not be created, so a later release carries its task (#810)', () => {
    const { sql, params } = new PgDialect().sqlToQuery(supersededOrTag('o/r')!)
    expect(sql).toContain('"publication"."kind" in')
    expect(params).toEqual(expect.arrayContaining(['o/r', 'failed', 'tag', 'own_tag']))
  })
})
