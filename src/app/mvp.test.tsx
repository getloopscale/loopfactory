// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepositoriesView, SetupReport } from '../shared/panel'

import { NewJob } from './components/NewJob'
import RequestsPage from './requests/page'
import type { BusinessCard, RequestPlan } from '../shared/business-board'
import { en } from './lib/copy/en'
import { announceChange } from './lib/live'
import RepositoriesPage from './repositories/page'
import SetupPage from './setup/page'

type Call = { url: string; method: string; body?: unknown; csrf?: string }
type Reply = unknown | ((call: Call) => Response)

let calls: Call[] = []
function serve(routes: Record<string, Reply>) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      const call: Call = {
        url,
        method,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        csrf: (init.headers as Record<string, string> | undefined)?.['x-loopzero-action'],
      }
      calls.push(call)
      const reply = routes[`${method} ${url}`]
      if (typeof reply === 'function') return (reply as (c: Call) => Response)(call)
      return new Response(JSON.stringify(reply ?? {}), { status: reply === undefined ? 404 : 200 })
    }),
  )
}
const refusal = (message: string) => () =>
  new Response(JSON.stringify({ error: 'refused', message }), { status: 409 })

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const repos = (over: Partial<RepositoriesView> = {}): RepositoriesView => ({
  repositories: [
    {
      fullName: 'paulo/app',
      private: true,
      defaultBranch: 'main',
      reachable: true,
      enabled: true,
      checks: [{ name: 'unit', command: 'pnpm test' }],
      fixes: ['pnpm eslint --fix .'],
      riskPatterns: [],
      egress: ['pypi.org'],
      baseBranch: null,
      releaseBranch: null,
      linearTeamId: null,
      linearLabel: null,
      askQuestions: true,
      reviewExternalPulls: false,
      runLimitMinutes: null,
      sandboxImage: 'default',
      leadTimeAtRiskMinutes: null,
      leadTimeOverdueMinutes: null,
      harness: 'codex',
      reviewer: null,
      releaseMode: 'trial',
      checksProvenSha: null,
      unprovenChecks: [],
      checksProof: null,
      integrationChecks: [],
      integrationChecksProvenSha: null,
      unprovenIntegrationChecks: [],
      integrationChecksProof: null,
    },
    {
      fullName: 'paulo/other',
      private: false,
      defaultBranch: 'main',
      reachable: true,
      enabled: false,
      checks: null,
      fixes: [],
      riskPatterns: [],
      egress: [],
      baseBranch: null,
      releaseBranch: null,
      linearTeamId: null,
      linearLabel: null,
      askQuestions: true,
      reviewExternalPulls: false,
      harness: null,
      reviewer: null,
      releaseMode: null,
      runLimitMinutes: null,
      sandboxImage: 'default',
      leadTimeAtRiskMinutes: null,
      leadTimeOverdueMinutes: null,
      checksProvenSha: null,
      unprovenChecks: [],
      checksProof: null,
      integrationChecks: [],
      integrationChecksProvenSha: null,
      unprovenIntegrationChecks: [],
      integrationChecksProof: null,
    },
  ],
  agents: ['claude-code', 'codex'],
  installUrl: 'https://github.com/apps/x/installations/new',
  installations: [
    { account: 'paulo', selection: 'all', url: 'https://github.com/settings/installations/9' },
  ],
  owner: 'paulo',
  error: null,
  ...over,
})

describe('setup', () => {
  const report = (over: Partial<SetupReport> = {}): SetupReport => ({
    ready: false,
    items: [
      {
        id: 'github',
        label: 'GitHub App',
        status: 'missing',
        detail: 'The App is not installed on any repository yet.',
        link: {
          label: 'Install it and choose repositories',
          href: 'https://github.com/apps/x/installations/new',
        },
      },
      {
        id: 'sandbox',
        label: 'Sandbox',
        status: 'ok',
        detail: 'Vercel Sandbox credentials are set.',
      },
      {
        id: 'repositories',
        label: 'Repositories',
        status: 'missing',
        detail: 'No repository is enabled.',
        link: { label: 'Enable one', href: '/repositories' },
      },
    ],
    ...over,
  })

  it('shows each part with what to do, and links to GitHub or to the panel page that fixes it', async () => {
    serve({ 'GET /api/panel/setup': report() })
    render(
      <MemoryRouter>
        <SetupPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('Not ready yet')).toBeDefined())
    expect(screen.getAllByText('needed')).toHaveLength(2)
    expect(screen.getByText('ready')).toBeDefined()
    const github = screen.getByRole('link', { name: 'Install it and choose repositories' })
    expect(github.getAttribute('href')).toBe('https://github.com/apps/x/installations/new')
    expect(github.getAttribute('target')).toBe('_blank')
    const inside = screen.getByRole('link', { name: 'Enable one' })
    expect(inside.getAttribute('href')).toBe('/repositories')
    expect(inside.getAttribute('target')).toBeNull()
    // Without the browser's notifications the control says so; it is on the page either way.
    expect(screen.getByText('This browser cannot show notifications.')).toBeDefined()
  })

  it('shows what is missing on GitHub as a button, and what is only worth a look as a link', async () => {
    serve({ 'GET /api/panel/setup': report() })
    render(
      <MemoryRouter>
        <SetupPage />
      </MemoryRouter>,
    )
    const github = await screen.findByRole('link', { name: 'Install it and choose repositories' })
    expect(github.getAttribute('data-slot')).toBe('button')
    expect(screen.getByRole('link', { name: 'Enable one' }).getAttribute('data-slot')).toBeNull()
  })

  it('says it is ready when nothing is missing, and asks again on request', async () => {
    serve({
      'GET /api/panel/setup': report({
        ready: true,
        items: [{ id: 'sandbox', label: 'Sandbox', status: 'warn', detail: 'check this' }],
      }),
    })
    render(
      <MemoryRouter>
        <SetupPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('Ready to build')).toBeDefined())
    expect(screen.getByText('check')).toBeDefined()
    const before = calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(calls.length).toBeGreaterThan(before))
  })
})

describe('repositories', () => {
  const mount = () =>
    render(
      <MemoryRouter>
        <RepositoriesPage />
      </MemoryRouter>,
    )

  it('lists the repositories with their state, and where the App is installed', async () => {
    serve({ 'GET /api/panel/repositories': repos() })
    mount()
    await waitFor(() => expect(screen.getByText('paulo/app')).toBeDefined())
    expect(screen.getByText('paulo/other')).toBeDefined()
    expect(screen.getByText('enabled')).toBeDefined()
    expect(screen.getByText('public')).toBeDefined()
    const installations = within(screen.getByRole('list', { name: 'Installations' }))
    expect(installations.getByText(/Installed on paulo, every repository/)).toBeDefined()
    expect(installations.getByRole('link', { name: 'Manage on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/settings/installations/9',
    )
  })

  it('has a button that opens the install page on GitHub in a new tab', async () => {
    serve({ 'GET /api/panel/repositories': repos() })
    mount()
    const button = await screen.findByRole('link', { name: 'Install on GitHub' })
    expect(button.getAttribute('href')).toBe('https://github.com/apps/x/installations/new')
    expect(button.getAttribute('target')).toBe('_blank')
    expect(button.getAttribute('rel')).toContain('noreferrer')
  })

  it('waits for GitHub after the button, and says so when an account shows up', async () => {
    let answer = repos()
    serve({ 'GET /api/panel/repositories': (() => new Response(JSON.stringify(answer))) as never })
    mount()
    const button = await screen.findByRole('link', { name: 'Install on GitHub' })
    expect(screen.queryByText(/Waiting for GitHub/)).toBeNull()

    button.addEventListener('click', (e) => e.preventDefault())
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByText(/Waiting for GitHub/)).toBeDefined())

    answer = repos({
      installations: [
        { account: 'paulo', selection: 'all', url: 'https://github.com/settings/installations/9' },
        {
          account: 'acme',
          selection: 'selected',
          url: 'https://github.com/organizations/acme/settings/installations/2',
        },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() =>
      expect(screen.getByText(/Installed on acme\. 2 repositories are in reach/)).toBeDefined(),
    )
    expect(screen.queryByText(/Waiting for GitHub/)).toBeNull()
  })

  it('notices new repositories on an account that was already installed', async () => {
    let answer = repos()
    serve({ 'GET /api/panel/repositories': (() => new Response(JSON.stringify(answer))) as never })
    mount()
    const button = await screen.findByRole('link', { name: 'Install on GitHub' })
    button.addEventListener('click', (e) => e.preventDefault())
    fireEvent.click(button)
    answer = repos()
    answer.repositories.push({ ...answer.repositories[1], fullName: 'paulo/third' })

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() => expect(screen.getByText('3 repositories are in reach.')).toBeDefined())
  })

  it('keeps waiting while nothing changed', async () => {
    serve({ 'GET /api/panel/repositories': repos() })
    mount()
    const button = await screen.findByRole('link', { name: 'Install on GitHub' })
    button.addEventListener('click', (e) => e.preventDefault())
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText(/Waiting for GitHub/)).toBeDefined()
    expect(screen.queryByText(/in reach/)).toBeNull()
  })

  it('confirms when GitHub sends the owner back with the installation in the address', async () => {
    serve({ 'GET /api/panel/repositories': repos() })
    render(
      <MemoryRouter initialEntries={['/repositories?installation_id=77&setup_action=install']}>
        <Routes>
          <Route
            path="/repositories"
            element={
              <>
                <RepositoriesPage />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() =>
      expect(screen.getByText('GitHub confirmed the installation.')).toBeDefined(),
    )
    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe('/repositories'))
  })

  it('lists an installation with only some repositories as that, with its own page', async () => {
    serve({
      'GET /api/panel/repositories': repos({
        installations: [
          {
            account: 'acme',
            selection: 'selected',
            url: 'https://github.com/organizations/acme/settings/installations/2',
          },
        ],
      }),
    })
    mount()
    await waitFor(() => expect(screen.getByText('paulo/app')).toBeDefined())
    expect(screen.getByText(/Installed on acme, the repositories chosen there/)).toBeDefined()
    expect(screen.getByRole('link', { name: 'Manage on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/organizations/acme/settings/installations/2',
    )
  })

  it('enables a repository through the API, with the header the server asks for', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/other': { fullName: 'paulo/other' },
    })
    mount()
    await waitFor(() => expect(screen.getByText('paulo/other')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
      url: '/api/panel/repositories/paulo/other',
      body: { enabled: true },
      csrf: '1',
    })
  })

  it('shows the reason when an enable is refused', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/other': refusal(
        'paulo/other is not one of the repositories the GitHub App can reach',
      ),
    })
    mount()
    await waitFor(() => expect(screen.getByText('paulo/other')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('can reach'))
  })

  it('shows the settings of an enabled repository and saves them as the API expects', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/app': { fullName: 'paulo/app' },
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    expect((screen.getByLabelText(/Checks, one per line/) as HTMLTextAreaElement).value).toBe(
      'unit: pnpm test',
    )
    expect(
      (screen.getByLabelText(/Fixes, one command per line/) as HTMLTextAreaElement).value,
    ).toBe('pnpm eslint --fix .')
    expect((screen.getByLabelText(/Extra domains/) as HTMLTextAreaElement).value).toBe('pypi.org')
    expect((screen.getByLabelText('Builder') as HTMLSelectElement).value).toBe('codex')

    fireEvent.change(screen.getByLabelText(/Checks, one per line/), {
      target: { value: 'unit: pnpm test\ntypes: pnpm typecheck' },
    })
    fireEvent.change(screen.getByLabelText(/Fixes, one command per line/), {
      target: { value: 'pnpm eslint --fix .\n  pnpm prettier --write .  ' },
    })
    fireEvent.change(screen.getByLabelText(/Extra domains/), {
      target: { value: 'pypi.org, crates.io' },
    })
    fireEvent.change(screen.getByLabelText('Reviewer'), { target: { value: 'claude-code' } })
    fireEvent.change(screen.getByLabelText('Release'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'))
    // Only what the owner changed: a field left alone is never put back over a change made elsewhere (#891).
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
      checks: [
        { name: 'unit', command: 'pnpm test' },
        { name: 'types', command: 'pnpm typecheck' },
      ],
      fixes: ['pnpm eslint --fix .', 'pnpm prettier --write .'],
      egress: ['pypi.org', 'crates.io'],
      reviewer: 'claude-code',
      releaseMode: null,
    })
  })

  it('has a box for the integration checks under the checks, with its own assistant and what they are for', async () => {
    serve({ 'GET /api/panel/repositories': repos() })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())

    const box = screen.getByLabelText(/Integration checks, one per line/) as HTMLTextAreaElement
    const label = box.closest('label')!
    const assist = label.previousElementSibling as HTMLElement

    expect(within(assist).getByRole('button', { name: 'Set this up for me' })).toBeDefined()
    expect(within(label).getByText(/merge of the work with the integration branch/)).toBeDefined()
    const checks = screen.getByLabelText(/Checks, one per line/).closest('label')!
    expect(checks.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the saved integration checks and saves the ones typed as the API expects', async () => {
    const listed = repos()
    listed.repositories[0].integrationChecks = [{ name: 'e2e', command: 'pnpm test:e2e' }]
    serve({
      'GET /api/panel/repositories': listed,
      'PUT /api/panel/repositories/paulo/app': {},
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    const box = screen.getByLabelText(/Integration checks, one per line/) as HTMLTextAreaElement
    expect(box.value).toBe('e2e: pnpm test:e2e')

    fireEvent.change(box, { target: { value: 'e2e: pnpm test:e2e\ndb: pnpm test:db' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))

    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(
      (calls.find((c) => c.method === 'PUT')?.body as { integrationChecks: unknown })
        .integrationChecks,
    ).toEqual([
      { name: 'e2e', command: 'pnpm test:e2e' },
      { name: 'db', command: 'pnpm test:db' },
    ])
  })

  it('shows the branch the work starts from, saves a new one trimmed, and clears it when emptied', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/app': {},
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    const box = screen.getByLabelText('Branch the work starts from') as HTMLInputElement
    expect(box.value).toBe('')
    expect(box.placeholder).toBe('workspace (the default)')

    fireEvent.change(box, { target: { value: '  develop  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(
      (calls.find((c) => c.method === 'PUT')?.body as { baseBranch: unknown }).baseBranch,
    ).toBe('develop')
  })

  it('lets the owner turn the questions off, and sends the choice', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/app': {},
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    const box = screen.getByLabelText(/Let the agent ask me questions/) as HTMLInputElement
    expect(box.checked).toBe(true)
    fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(
      (calls.find((c) => c.method === 'PUT')?.body as { askQuestions: unknown }).askQuestions,
    ).toBe(false)
  })

  it('saves the branch a release lands on, trimmed, and null when it is left empty', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/app': {},
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    const box = screen.getByLabelText('Branch a release lands on') as HTMLInputElement
    expect(box.value).toBe('')
    fireEvent.change(box, { target: { value: '  main  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(
      (calls.find((c) => c.method === 'PUT')?.body as { releaseBranch: unknown }).releaseBranch,
    ).toBe('main')
  })

  it('sends null for checks when the box is emptied, so the default applies again', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/app': {},
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    fireEvent.change(screen.getByLabelText(/Checks, one per line/), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect((calls.find((c) => c.method === 'PUT')?.body as { checks: unknown }).checks).toBeNull()
  })

  it('shows a refused save, and tells the owner to install the App when it reaches nothing', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'PUT /api/panel/repositories/paulo/app': refusal('"x y" is not a domain name'),
    })
    mount()
    await waitFor(() => expect(screen.getByText('Save settings')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('"x y" is not a domain name'),
    )
    cleanup()

    serve({ 'GET /api/panel/repositories': repos({ repositories: [] }) })
    mount()
    await waitFor(() => expect(screen.getByText('The App reaches no repository yet')).toBeDefined())
    expect(screen.getAllByRole('link', { name: 'Install on GitHub' })).toHaveLength(2)
  })

  it('says when GitHub could not be asked and marks a repository the App no longer reaches', async () => {
    const view = repos({ error: 'GitHub answered 502 listing repositories' })
    view.repositories[0].reachable = false
    serve({ 'GET /api/panel/repositories': view })
    mount()
    await waitFor(() => expect(screen.getByText('GitHub could not be asked')).toBeDefined())
    expect(screen.getByText('GitHub answered 502 listing repositories')).toBeDefined()
    expect(screen.getByText('App has no access')).toBeDefined()
  })
})

function Where() {
  const location = useLocation()
  return <output aria-label="where">{location.pathname}</output>
}

describe('a new job', () => {
  const open = async () => {
    render(<NewJob onCreated={created} />)
    fireEvent.click(screen.getByRole('button', { name: 'New job' }))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeDefined())
  }
  const created = vi.fn()
  beforeEach(() => created.mockClear())

  it('asks for the repositories when it opens, and offers only the enabled ones', async () => {
    serve({ 'GET /api/panel/repositories': repos() })
    await open()
    await waitFor(() => expect(screen.getByLabelText('Repository')).toBeDefined())
    expect(
      within(screen.getByLabelText('Repository'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['paulo/app'])
    expect(calls.map((c) => c.url)).toEqual(['/api/panel/repositories'])
  })

  it('does not ask GitHub for anything until the dialog is opened', () => {
    serve({})
    render(<NewJob onCreated={created} />)
    expect(calls).toEqual([])
  })

  it('opens the issue and reports it, starting it unless the owner unchecks the box', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'POST /api/panel/jobs': {
        repository: 'paulo/app',
        number: 14,
        url: 'https://github.com/paulo/app/issues/14',
        started: true,
      },
    })
    await open()
    await waitFor(() => expect(screen.getByLabelText('Repository')).toBeDefined())
    const button = screen.getByRole('button', { name: 'Create job' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Add truncate' } })
    fireEvent.change(screen.getByLabelText(/What should it do/), { target: { value: 'Write it.' } })
    fireEvent.click(button)

    await waitFor(() => expect(created).toHaveBeenCalledOnce())
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/panel/jobs',
      body: { repository: 'paulo/app', title: 'Add truncate', body: 'Write it.', start: true },
      csrf: '1',
    })
    expect(created.mock.calls[0][0]).toMatchObject({ number: 14, started: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('can leave the issue waiting, and shows a refusal inside the dialog', async () => {
    serve({
      'GET /api/panel/repositories': repos(),
      'POST /api/panel/jobs': refusal(
        'paulo/app is not enabled: enable it under Repositories first',
      ),
    })
    await open()
    await waitFor(() => expect(screen.getByLabelText('Repository')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Start now'))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Later' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('is not enabled'))
    expect((calls.find((c) => c.method === 'POST')?.body as { start: boolean }).start).toBe(false)
    expect(screen.getByRole('dialog')).toBeDefined()
    expect(created).not.toHaveBeenCalled()
  })

  it('tells the owner to enable a repository when there is none', async () => {
    serve({ 'GET /api/panel/repositories': repos({ repositories: [] }) })
    await open()
    await waitFor(() =>
      expect(screen.getByText(/Enable a repository under Repositories first/)).toBeDefined(),
    )
    expect(
      screen.queryByRole('button', { name: 'Create job' }) as HTMLButtonElement | null,
    ).toMatchObject({ disabled: true })
  })
})

describe('reviewing plans on Requests', () => {
  const step = {
    id: 1,
    title: 'Reports',
    body: 'Add a report',
    selected: true,
    started: false,
    issueNumber: null,
    url: null,
  }
  const plan: RequestPlan = {
    id: 3,
    status: 'ready',
    goal: 'Better reporting',
    summary: 'Split by feature',
    steps: [step],
    live: 0,
  }
  const card: BusinessCard = {
    plan,
    repository: 'paulo/app',
    taskId: null,
    issueNumber: null,
    title: 'Reporting',
    column: 'needs_answer',
    opening: null,
    claim: null,
    url: '',
    since: new Date().toISOString(),
    stalled: false,
    queuePosition: null,
    question: null,
    unpostedAnswer: null,
    versions: [],
    releaseCheck: null,
    mayTakeMoreRounds: false,
    priority: null,
    mine: true,
  }
  const board = { role: 'requester', cards: [card], repositories: ['paulo/app'], olderLive: 0 }
  const endpoint = 'POST /api/requests/plans/3/action'
  function open(over: Partial<RequestPlan> = {}, role = 'requester', reply: Reply = { ok: true }) {
    serve({
      'GET /api/requests?older=1': {
        ...board,
        role,
        cards: [{ ...card, plan: { ...plan, ...over } }],
      },
      [endpoint]: reply,
    })
    render(
      <MemoryRouter initialEntries={['/requests?plan=3']}>
        <RequestsPage />
      </MemoryRouter>,
    )
  }
  it('says an agent is reading the repository while it plans, with no buttons yet', async () => {
    open({ status: 'planning', steps: [] })
    expect(await screen.findByText(en.plans.reading)).toBeDefined()
    expect(screen.queryByText(en.requests.confirmSteps)).toBeNull()
  })
  it('shows a failed plan without exposing the agent transcript', async () => {
    open({ status: 'failed', steps: [] })
    expect(await screen.findByText(en.plans.failedTitle)).toBeDefined()
    expect(screen.queryByRole('textbox')).toBeNull()
  })
  it('opens the matching request and links back to the board', async () => {
    open()
    expect((await screen.findByText('Reporting')).getAttribute('href')).toBe('/requests?plan=3')
    expect(screen.getByText('← Requests').getAttribute('href')).toBe('/requests')
    expect(calls.map((c) => c.url)).toEqual(['/api/requests?older=1'])
  })
  it('shows the proposed steps read-only to a viewer', async () => {
    open({}, 'viewer')
    expect(await screen.findByText(step.title)).toBeDefined()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText(en.requests.confirmSteps)).toBeNull()
  })
  it('locks an item that is already an issue, links it, and starts it on request', async () => {
    open({
      status: 'created',
      steps: [{ ...step, issueNumber: 55, url: 'https://github.com/paulo/app/issues/55' }],
    })
    expect((await screen.findByText('#55')).getAttribute('href')).toBe(
      'https://github.com/paulo/app/issues/55',
    )
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByText(en.plans.startThis))
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ kind: 'start', itemId: 1 }),
    )
  })
  it('keeps an edit while the board reads the plan again', async () => {
    open()
    const field = await screen.findByLabelText(en.plans.titleOf(1))
    fireEvent.change(field, { target: { value: 'Edited locally' } })
    announceChange()
    await waitFor(() => expect(calls.length).toBeGreaterThan(1))
    expect((screen.getByLabelText(en.plans.titleOf(1)) as HTMLInputElement).value).toBe(
      'Edited locally',
    )
  })
  it('can restore removed steps before confirmation', async () => {
    open()
    fireEvent.click(await screen.findByLabelText(en.plans.removeLabel(1)))
    expect(screen.getByText(en.requests.confirmSteps).closest('button')?.disabled).toBe(true)
    fireEvent.click(screen.getByText(en.requests.resetSteps))
    expect(screen.getByLabelText(en.plans.titleOf(1))).toBeDefined()
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })
  it('does not submit an empty selection', async () => {
    open()
    fireEvent.click(await screen.findByLabelText(en.plans.include(1)))
    fireEvent.click(screen.getByText(en.requests.confirmSteps))
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })
  it('shows why a plan was refused, and stays on the page', async () => {
    open({}, 'requester', refusal('Check the remaining steps'))
    fireEvent.click(await screen.findByText(en.requests.confirmSteps))
    expect(await screen.findByText('Check the remaining steps')).toBeDefined()
    expect(screen.getByLabelText(en.plans.descriptionOf(1))).toBeDefined()
  })
  it('says how far it got when GitHub refuses part of the way', async () => {
    open({
      steps: [
        { ...step, issueNumber: 55, url: 'https://github.com/paulo/app/issues/55', started: true },
        { ...step, id: 2, title: 'Other' },
      ],
    })
    expect(await screen.findByText('#55')).toBeDefined()
    expect((screen.getByLabelText(en.plans.titleOf(1)) as HTMLInputElement).value).toBe('Other')
    expect(screen.queryByLabelText(en.plans.titleOf(2))).toBeNull()
  })
})
