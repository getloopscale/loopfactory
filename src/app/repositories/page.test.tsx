// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DoctorItem, RepositoriesView } from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY, type Language } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import { MAX_LEAD_TIME_MINUTES, MIN_LEAD_TIME_MINUTES } from '../../shared/lead-time'

import Page from './page'

const view = (repositories: RepositoriesView['repositories']): RepositoriesView =>
  ({
    installUrl: 'https://github.com/apps/loopfactory/installations/new',
    installations: [
      { account: 'paulo', selection: 'all', url: 'https://github.com/settings/installations/1' },
    ],
    repositories,
    agents: ['claude'],
  }) as unknown as RepositoriesView

const repo = {
  fullName: 'paulo/app',
  private: true,
  reachable: true,
  enabled: false,
  defaultBranch: 'main',
} as unknown as RepositoriesView['repositories'][number]

/** An enabled repository with the lists its settings read. */
const on = {
  ...repo,
  enabled: true,
  checks: null,
  integrationChecks: [],
  fixes: [],
  riskPatterns: [],
  egress: [],
  unprovenChecks: [],
  unprovenIntegrationChecks: [],
} as unknown as RepositoriesView['repositories'][number]

function show(language: Language, body: RepositoriesView, items: DoctorItem[] = []) {
  window.localStorage.setItem(LANGUAGE_KEY, language)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      // The doctor of an enabled repository asks for its own report.
      const answer = String(url).endsWith('/doctor')
        ? { at: '2026-11-04T10:00:00Z', items }
        : String(url).includes('/checks/prove')
          ? { proof: null }
          : String(url).includes('/review-patterns')
            ? []
            : body
      return new Response(JSON.stringify(answer), { status: 200 })
    }),
  )
  return render(
    <MemoryRouter>
      <CopyProvider>
        <Page />
      </CopyProvider>
    </MemoryRouter>,
  )
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

describe('a read of the repositories that failed', () => {
  it('shows the error and no longer says Loading, before and after Refresh', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: 'Internal server error' }), { status: 500 }),
    )
    vi.stubGlobal('fetch', fetch)
    render(
      <MemoryRouter>
        <CopyProvider>
          <Page />
        </CopyProvider>
      </MemoryRouter>,
    )
    expect(await screen.findByText(/Internal server error/)).toBeTruthy()
    expect(screen.queryByText(en.repositories.loading)).toBeNull()
    const calls = fetch.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: en.repositories.refresh }))
    await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(calls))
    expect(await screen.findByText(/Internal server error/)).toBeTruthy()
    expect(screen.queryByText(en.repositories.loading)).toBeNull()
  })
})

describe('the repositories page in two languages', () => {
  for (const [language, t] of [
    ['en', en],
    ['pt-BR', ptBR],
  ] as const) {
    it(`shows the same repository with its headings in ${language}`, async () => {
      show(language, view([repo]))
      expect(await screen.findByText('paulo/app')).toBeTruthy()
      expect(screen.getByRole('heading', { name: t.repositories.title })).toBeTruthy()
      expect(screen.getByRole('button', { name: t.repositories.refresh })).toBeTruthy()
      expect(screen.getByRole('button', { name: t.repositories.enable })).toBeTruthy()
      expect(screen.getByLabelText(t.repositories.installationsLabel)).toBeTruthy()
      expect(screen.getByText(t.repositories.private)).toBeTruthy()
    })

    it(`says in ${language} that the App reaches nothing yet`, async () => {
      show(language, view([]))
      expect(await screen.findByText(t.repositories.noneTitle)).toBeTruthy()
    })

    it(`says in ${language} that the GitHub App is not connected and points to Setup`, async () => {
      show(language, { ...view([]), installations: [], notConfigured: 'github_app' })
      expect(await screen.findByText(t.repositories.notConnectedTitle)).toBeTruthy()
      expect(screen.getByText(t.repositories.notConnectedDescription)).toBeTruthy()
      const link = screen.getByRole('link', { name: t.repositories.openSetup })
      expect(link.getAttribute('href')).toBe('/setup')
      expect(screen.queryByText(t.repositories.noneTitle)).toBeNull()
      expect(screen.queryByText(t.repositories.loading)).toBeNull()
    })
  }

  it('lists the enabled repositories first and shows the settings of one at a time, chosen in the list', async () => {
    show(
      'en',
      view([
        { ...repo, fullName: 'paulo/idle' },
        { ...on, fullName: 'paulo/one' },
        { ...on, fullName: 'paulo/two' },
      ]),
    )
    await screen.findByText('paulo/idle')
    const names = screen
      .getAllByRole('listitem')
      .map((item) => item.textContent ?? '')
      .filter((text) => text.includes('paulo/'))
    expect(names[0]).toContain('paulo/one')
    expect(names.at(-1)).toContain('paulo/idle')

    const current = () => document.querySelector('[aria-current="true"]')?.textContent ?? ''
    expect(current()).toContain('paulo/one')
    expect(screen.getAllByText(`${en.places.setup}: paulo/one`).length).toBeGreaterThan(0)
    expect(screen.queryByText(`${en.places.setup}: paulo/two`)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: `${en.repositories.settingsOf} paulo/two` }))

    await waitFor(() => expect(current()).toContain('paulo/two'))
    expect(screen.getAllByText(`${en.places.setup}: paulo/two`).length).toBeGreaterThan(0)
    expect(screen.queryByText(`${en.places.setup}: paulo/one`)).toBeNull()
  })

  it('refreshes the saved checks and health when the proof finishes', async () => {
    const checks = [{ name: 'test', command: 'npm test' }]
    show('en', view([{ ...on, checks, unprovenChecks: ['test'] }]), [
      {
        id: 'provider_checks',
        status: 'unknown',
        cause: 'No proof yet',
        repair: '',
        canRepair: false,
      },
    ])
    expect(await screen.findByText('No proof yet')).toBeTruthy()
    const prove = await screen.findByRole('button', { name: en.doctor.prove })
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/checks/prove')) {
        return Response.json(
          init?.method === 'POST'
            ? { status: 'proving', results: [] }
            : { proof: { status: 'done', results: [] } },
        )
      }
      if (url.endsWith('/doctor')) {
        return Response.json({ at: new Date().toISOString(), items: [] })
      }
      return Response.json(view([{ ...on, checks }]))
    })
    fireEvent.click(prove)
    expect(await screen.findByText(en.doctor.allProven)).toBeTruthy()
    // Proven checks can still be proven again, to record what they do on the current sandbox provider.
    expect(await screen.findByRole('button', { name: en.doctor.prove })).toBeTruthy()
    expect(await screen.findByText(/This repository is ready/)).toBeTruthy()
    expect(screen.queryByText('No proof yet')).toBeNull()
  })

  it('links an enabled repository to its own page', async () => {
    show(
      'en',
      view([
        {
          ...repo,
          enabled: true,
          checks: null,
          integrationChecks: [],
          fixes: [],
          riskPatterns: [],
          egress: [],
          unprovenChecks: [],
          unprovenIntegrationChecks: [],
        } as unknown as RepositoriesView['repositories'][number],
      ]),
    )
    const link = await screen.findByRole('link', { name: /paulo\/app/ })
    expect(link.getAttribute('href')).toBe('/repositories/paulo/app')
  })
})

describe('the settings form of a repository', () => {
  const s = en.repositories.settings

  /** Serves `current()` as the list, records every PUT body, and refuses a PUT while `refuse` is set. */
  function serve(
    current: () => RepositoriesView,
    refuse = { on: false },
    assistant?: () => Response,
  ) {
    const puts: Record<string, unknown>[] = []
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/agents/assist-setup' && assistant) return assistant()
        if (url === '/api/panel/repositories/paulo/app/setup')
          return Response.json({
            checks: 'install: npm ci\ntest: npm test',
            integration: 'integration: npm run test:integration',
          })
        if (init?.method === 'PUT') {
          if (refuse.on) {
            return new Response(JSON.stringify({ message: 'refused' }), { status: 500 })
          }
          puts.push(JSON.parse(String(init.body)) as Record<string, unknown>)
          return new Response('{}', { status: 200 })
        }
        const answer = String(url).endsWith('/doctor')
          ? { at: '2026-11-04T10:00:00Z', items: [] }
          : String(url).includes('/checks/prove')
            ? { proof: null }
            : String(url).includes('/review-patterns')
              ? []
              : current()
        return new Response(JSON.stringify(answer), { status: 200 })
      }),
    )
    render(
      <MemoryRouter>
        <CopyProvider>
          <Page />
        </CopyProvider>
      </MemoryRouter>,
    )
    return puts
  }

  const withRepo = (fields: Record<string, unknown>) =>
    view([
      {
        ...on,
        askQuestions: true,
        reviewExternalPulls: false,
        ...fields,
      } as unknown as RepositoriesView['repositories'][number],
    ])

  const box = (label: string) => screen.getByLabelText(label) as HTMLInputElement
  const type = (label: string, value: string) => fireEvent.change(box(label), { target: { value } })
  const refresh = () =>
    fireEvent.click(screen.getByRole('button', { name: en.repositories.refresh }))
  const save = () => fireEvent.click(screen.getByRole('button', { name: s.save }))

  const stream = (...chunks: object[]) =>
    new Response(
      [{ type: 'start' }, ...chunks, { type: 'finish' }]
        .map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n')
        .join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )

  it('recovers each checks field after a masked stream failure and saves only on request', async () => {
    const puts = serve(
      () => withRepo({ checks: [{ name: 'test', command: 'npm test' }] }),
      undefined,
      () => stream({ type: 'error', errorText: 'An error occurred.' }),
    )
    const buttons = await screen.findAllByRole('button', { name: en.assist.label.setup })
    const checks = screen.getByPlaceholderText(s.checksPlaceholder) as HTMLTextAreaElement
    fireEvent.click(buttons[0])
    await screen.findByText(en.assist.fallbackChecks)
    expect(screen.queryByText(en.assistProblems.couldNot('An error occurred.'))).toBeNull()
    expect(checks.value).toBe('test: npm test')
    fireEvent.click(screen.getByRole('button', { name: en.assist.dismiss }))
    expect(checks.value).toBe('test: npm test')
    for (const button of buttons.slice(0, 2)) {
      fireEvent.click(button)
      fireEvent.click(await screen.findByRole('button', { name: en.assist.use }))
    }
    expect(checks.value).toBe('install: npm ci\ntest: npm test')
    expect(puts).toEqual([])
    save()
    await waitFor(() =>
      expect(puts).toEqual([
        {
          checks: [
            { name: 'install', command: 'npm ci' },
            { name: 'test', command: 'npm test' },
          ],
          integrationChecks: [{ name: 'integration', command: 'npm run test:integration' }],
        },
      ]),
    )
  })

  it.each([false, true])(
    'applies the model proposal and domains only on acceptance (closing error %s)',
    async (lateError) => {
      const puts = serve(
        () => withRepo({}),
        undefined,
        () =>
          stream(
            {
              type: 'tool-input-available',
              toolName: 'propose',
              toolCallId: 'p',
              dynamic: true,
              input: { text: 'test: pytest', domains: ['pypi.org'], notes: 'Uses Python.' },
            },
            { type: 'tool-output-available', toolCallId: 'p', output: 'Shown.' },
            ...(lateError ? [{ type: 'error', errorText: 'An error occurred.' }] : []),
          ),
      )
      fireEvent.click((await screen.findAllByRole('button', { name: en.assist.label.setup }))[0])
      const accept = await screen.findByRole('button', { name: en.assist.use })
      expect(screen.queryByText(en.assistProblems.couldNot('An error occurred.'))).toBeNull()
      expect(box(s.domains).value).toBe('')
      fireEvent.click(accept)
      expect(box(s.domains).value).toBe('pypi.org')
      expect(puts).toEqual([])
      save()
      await waitFor(() =>
        expect(puts).toEqual([
          { checks: [{ name: 'test', command: 'pytest' }], egress: ['pypi.org'] },
        ]),
      )
    },
  )

  it('refreshes health when saving clears previously proven checks', async () => {
    const puts = serve(() => withRepo({ checks: [{ name: 'test', command: 'npm test' }] }))
    await screen.findByText(/This repository is ready/)
    const reads = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/doctor')).length
    const before = reads()
    fireEvent.change(screen.getByPlaceholderText(s.checksPlaceholder), { target: { value: '' } })
    save()
    await waitFor(() => expect(puts).toEqual([{ checks: null }]))
    await waitFor(() => expect(reads()).toBeGreaterThan(before))
  })

  it('sends only the field the owner changed, not one the repository changed since the form loaded', async () => {
    let current = withRepo({ baseBranch: 'workspace', releaseMode: 'manual' })
    const puts = serve(() => current)
    await waitFor(() => expect(box(s.baseBranch).value).toBe('workspace'))

    current = withRepo({ baseBranch: 'workspace', releaseMode: 'auto' })
    refresh()
    await waitFor(() => expect(box(s.release).value).toBe('auto'))

    type(s.baseBranch, 'integration')
    save()
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({ baseBranch: 'integration' })
  })

  it('chooses the pull-request-only delivery, with an assistant, and saves only it (#1550)', async () => {
    const puts = serve(() => withRepo({ delivery: 'integrate' }))
    await waitFor(() => expect(box(s.delivery).value).toBe('integrate'))
    // The choice has its assistant, like every box the owner fills in.
    expect(screen.getAllByRole('button', { name: en.assist.label.changes }).length).toBeGreaterThan(
      0,
    )
    expect(screen.getByRole('option', { name: s.pullRequest })).toBeTruthy()

    type(s.delivery, 'pull_request')
    save()
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({ delivery: 'pull_request' })
  })

  it('reads a repository saved before the delivery existed as integrated', async () => {
    serve(() => withRepo({}))
    await waitFor(() => expect(box(s.delivery).value).toBe('integrate'))
  })

  it('keeps an edit in progress when the repository is read again, and follows the fields left alone', async () => {
    let current = withRepo({ baseBranch: 'workspace', releaseBranch: 'main' })
    serve(() => current)
    await waitFor(() => expect(box(s.baseBranch).value).toBe('workspace'))

    type(s.baseBranch, 'mine')
    current = withRepo({ baseBranch: 'theirs', releaseBranch: 'stable' })
    refresh()
    await waitFor(() => expect(box(s.releaseBranch).value).toBe('stable'))
    expect(box(s.baseBranch).value).toBe('mine')
  })

  it('does not send a saved edit again with the next one, and keeps the edits of a save that failed', async () => {
    const current = withRepo({})
    const refuse = { on: true }
    const puts = serve(() => current, refuse)
    await screen.findByLabelText(s.linearTeam)

    type(s.linearTeam, 'ENG')
    save()
    expect(await screen.findByText('refused')).toBeTruthy()
    expect(box(s.linearTeam).value).toBe('ENG')

    refuse.on = false
    save()
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({ linearTeamId: 'ENG' })

    type(s.linearLabel, 'build')
    save()
    await waitFor(() => expect(puts).toHaveLength(2))
    expect(puts[1]).toEqual({ linearLabel: 'build' })
  })

  it('sends the commit author as a pair, clears it when both boxes are empty, and says the App stays committer (#1551)', async () => {
    const puts = serve(() =>
      withRepo({ commitAuthor: { name: 'Paulo Owner', email: 'paulo@example.com' } }),
    )
    await waitFor(() => expect(box(s.commitAuthorName).value).toBe('Paulo Owner'))
    expect(box(s.commitAuthorEmail).value).toBe('paulo@example.com')
    expect(screen.getByText(s.commitAuthorHelp)).toBeTruthy()
    expect(s.commitAuthorHelp).toContain('The GitHub App stays the committer')
    expect(s.commitAuthorHelp).toContain('no Verified badge')

    type(s.commitAuthorEmail, ' owner@example.com ')
    save()
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({
      commitAuthor: { name: 'Paulo Owner', email: 'owner@example.com' },
    })

    type(s.commitAuthorName, '')
    type(s.commitAuthorEmail, '')
    save()
    await waitFor(() => expect(puts).toHaveLength(2))
    expect(puts[1]).toEqual({ commitAuthor: null })
  })

  it('parses the boxes it sends and still refuses limits that do not fit together', async () => {
    const puts = serve(() => withRepo({ leadTimeOverdueMinutes: 300 }))
    await screen.findByLabelText(en.leadTimeLimits.atRisk)

    type(en.leadTimeLimits.atRisk, '400')
    save()
    expect(
      await screen.findByText(
        en.leadTimeLimits.invalid(MIN_LEAD_TIME_MINUTES, MAX_LEAD_TIME_MINUTES),
      ),
    ).toBeTruthy()
    expect(puts).toHaveLength(0)

    type(en.leadTimeLimits.atRisk, '60')
    fireEvent.change(screen.getByPlaceholderText(s.domainsPlaceholder), {
      target: { value: 'Registry.npmjs.org, api.github.com' },
    })
    fireEvent.change(screen.getByPlaceholderText(s.checksPlaceholder), {
      target: { value: 'test: pnpm test' },
    })
    save()
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({
      leadTimeAtRiskMinutes: 60,
      egress: ['registry.npmjs.org', 'api.github.com'],
      checks: [{ name: 'test', command: 'pnpm test' }],
    })
  })
})
