import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { refreshCodexModels } from './codex-models'
import { engineModels, FACTORY_MODELS } from './engine-models'
import { CODEX_VERSION } from './harness-codex'

const login = async () => ({ accessToken: 'secret', idToken: 'private', accountId: 'account' })
const response = (slug: string) =>
  Response.json({
    models: [
      {
        slug,
        visibility: 'list',
        base_instructions: 'private',
        supported_reasoning_levels: [{ effort: 'high', extra: 'private' }],
      },
      { slug: 'hidden', visibility: 'hide' },
      { slug: 'unlisted', visibility: 'none' },
    ],
  })

it('refreshes stale metadata with the subscription login and stores only safe fields', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'codex-catalog-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, FACTORY_MODELS)
  const request = vi.fn(async () => response('first'))
  await refreshCodexModels(home, CODEX_VERSION, login, request)
  expect(request).toHaveBeenCalledWith(
    `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_VERSION}`,
    expect.objectContaining({
      headers: expect.objectContaining({
        authorization: 'Bearer secret',
        'chatgpt-account-id': 'account',
      }),
      redirect: 'error',
      signal: expect.any(AbortSignal),
    }),
  )
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
    models: [
      {
        slug: 'first',
        visibility: 'list',
        supported_reasoning_levels: [{ effort: 'high' }],
      },
    ],
  })
  await refreshCodexModels(home, CODEX_VERSION, login, request)
  expect(request).toHaveBeenCalledTimes(1)
  utimesSync(path, 0, 0)
  for (const failed of [
    async () => {
      throw new Error('offline')
    },
    async () => new Response(null, { status: 503 }),
    async () => new Response('bad json'),
    async () => Response.json({ models: [] }),
    async () => Response.json({ models: [{ slug: 'bare', visibility: 'list' }] }),
  ]) {
    await refreshCodexModels(home, CODEX_VERSION, login, failed)
    expect(engineModels({ FACTORY_CODEX_HOME: home }).codex.models[0].id).toBe('first')
  }
  await refreshCodexModels(home, CODEX_VERSION, login, async () => response('second'))
  expect(engineModels({ FACTORY_CODEX_HOME: home }).codex.models[0].id).toBe('second')
})

it('keeps the entire last catalog when a mixed response has malformed visible metadata', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'codex-mixed-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, FACTORY_MODELS)
  await refreshCodexModels(home, CODEX_VERSION, login, async () => response('original'))
  const original = readFileSync(path, 'utf8')
  const valid = {
    slug: 'new',
    visibility: 'list',
    supported_reasoning_levels: [{ effort: 'high' }],
  }
  for (const broken of [
    ...[' ', 'unknown', 'list ', 'HIDE', '', null, undefined].map((visibility) => ({
      ...valid,
      slug: 'ambiguous',
      visibility,
    })),
    { slug: 'missing', visibility: 'list' },
    { ...valid, slug: 'empty', supported_reasoning_levels: [] },
    { ...valid, slug: 'wrong', supported_reasoning_levels: [{ effort: 1 }] },
    { ...valid, slug: 'partial', supported_reasoning_levels: [{ effort: 'low' }, {}] },
    { ...valid, slug: 'unsafe name' },
    { ...valid, slug: 'unsafe', supported_reasoning_levels: [{ effort: 'bad name' }] },
    { ...valid, slug: 'label', display_name: {} },
    { ...valid, slug: 'description', description: 42 },
    null,
  ]) {
    utimesSync(path, 0, 0)
    await refreshCodexModels(home, CODEX_VERSION, login, async () =>
      Response.json({ models: [valid, broken] }),
    )
    expect(readFileSync(path, 'utf8'), JSON.stringify(broken)).toBe(original)
  }
  await refreshCodexModels(home, CODEX_VERSION, login, async () => response('recovered'))
  expect(engineModels({ FACTORY_CODEX_HOME: home }).codex.models[0].id).toBe('recovered')
})

it('refreshes a recent but unusable discovery file without waiting for expiry', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'codex-repair-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, FACTORY_MODELS)
  for (const invalid of [
    JSON.stringify({
      models: [
        { slug: 'partial', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] },
        { slug: 'ambiguous', visibility: ' ' },
      ],
    }),
    'bad json',
    '{"models":[]}',
    '{"models":[{"slug":"bare","visibility":"list"}]}',
  ]) {
    writeFileSync(path, invalid)
    await refreshCodexModels(home, CODEX_VERSION, login, async () => response('repaired'))
    expect(readFileSync(path, 'utf8')).toContain('repaired')
  }
})
