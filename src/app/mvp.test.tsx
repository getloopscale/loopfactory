// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PlanView, RepositoriesView, SetupReport } from '../shared/panel'

import { CopyProvider, LANGUAGE_KEY, useCopy } from './lib/copy'
import { NewJob } from './components/NewJob'
import RequestsPage from './requests/page'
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

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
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
      commitAuthor: null,
      sandboxImage: 'default',
      leadTimeAtRiskMinutes: null,
      leadTimeOverdueMinutes: null,
      harness: 'codex',
      reviewer: null,
      releaseMode: 'trial',
      delivery: 'integrate',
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
      delivery: 'integrate',
      runLimitMinutes: null,
      commitAuthor: null,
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

  function SwitchLanguage() {
    const { setLanguage } = useCopy()
    return <button onClick={() => setLanguage('en')}>English</button>
  }

  function portugueseSetup(data: SetupReport, extra: Record<string, Reply> = {}) {
    localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    serve({ ...extra, 'GET /api/panel/setup': data, 'PUT /api/panel/language': {} })
    render(
      <MemoryRouter>
        <CopyProvider>
          <SwitchLanguage />
          <SetupPage />
        </CopyProvider>
      </MemoryRouter>,
    )
  }

  const readyReport = (count = 1): SetupReport => ({
    ready: true,
    items: [
      {
        id: 'github',
        label: 'GitHub App',
        status: 'ok',
        detail: `It reaches ${count} ${count === 1 ? 'repository' : 'repositories'}.`,
        say: { code: 'reach', values: { count } },
        link: {
          action: 'choose',
          label: 'Choose which repositories it reaches',
          href: 'https://github.com/settings/installations/1',
        },
      },
      {
        id: 'webhook',
        label: 'Webhook',
        status: 'ok',
        detail: 'The last delivery was accepted.',
        say: { code: 'accepted', values: {} },
      },
    ],
  })

  it.each([
    [1, '1 repositório'],
    [3, '3 repositórios'],
  ] as const)('shows repository reach in Portuguese for %i', async (count, text) => {
    portugueseSetup(readyReport(count))
    expect(await screen.findByText(`O aplicativo tem acesso a ${text}.`)).toBeDefined()
    expect(screen.queryByText(/^It reaches/)).toBeNull()
  })

  it('shows the accepted webhook delivery in Portuguese and updates copy without reloading the report', async () => {
    portugueseSetup(readyReport())
    expect(await screen.findByText('A última entrega foi aceita.')).toBeDefined()
    expect(screen.getByText('Pronto para construir')).toBeDefined()
    expect(screen.queryByText('The last delivery was accepted.')).toBeNull()
    expect(screen.queryByText('Choose which repositories it reaches')).toBeNull()
    const choose = screen.getByRole('link', {
      name: 'Escolher quais repositórios o aplicativo pode acessar',
    })
    expect(choose.getAttribute('href')).toBe('https://github.com/settings/installations/1')
    expect(choose.getAttribute('target')).toBe('_blank')
    const requests = () => calls.filter((call) => call.url === '/api/panel/setup').length
    const before = requests()
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    expect(screen.getByText('It reaches 1 repository.')).toBeDefined()
    expect(screen.getByText('The last delivery was accepted.')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Choose which repositories it reaches' })).toBe(choose)
    expect(requests()).toBe(before)
  })

  it('localizes setup actions without changing their destinations and preserves warning values', async () => {
    const data = report()
    data.items[0].say = { code: 'install', values: { owner: 'octocat' } }
    data.items[0].link!.action = 'install'
    data.items[1].say = { code: 'vercel', values: {} }
    data.items[2].say = { code: 'noneEnabled', values: {} }
    data.items[2].link!.action = 'enable'
    data.items.push({
      id: 'webhook',
      label: 'Webhook',
      status: 'warn',
      detail: 'The last delivery got 503. Is the tunnel up?',
      say: { code: 'deliveryFailed', values: { status: 503 } },
    })
    portugueseSetup(data)
    const install = await screen.findByRole('link', { name: 'Instalar e escolher repositórios' })
    expect(install.getAttribute('href')).toBe('https://github.com/apps/x/installations/new')
    expect(install.getAttribute('data-slot')).toBe('button')
    expect(screen.getByText(/apenas octocat pode instalá-lo/)).toBeDefined()
    expect(screen.getByText('Repositórios')).toBeDefined()
    expect(screen.getByText('As credenciais do Vercel Sandbox estão configuradas.')).toBeDefined()
    expect(
      screen.getByText('A última entrega recebeu o código 503. O túnel está ativo?'),
    ).toBeDefined()
    const enable = screen.getByRole('link', { name: 'Ativar um repositório' })
    expect(enable.getAttribute('href')).toBe('/repositories')
    expect(enable.getAttribute('target')).toBeNull()
  })

  it.each([
    ['index.md is missing at the root', 'Falta o arquivo index.md na raiz'],
    ['index.md at the root does not say okf_version', 'index.md na raiz não informa okf_version'],
    [
      'index.md at the root says okf_version 0.1; the factory writes 0.2',
      'index.md na raiz informa okf_version 0.1, mas a fábrica grava a versão 0.2',
    ],
    [
      'index.md at the root has front matter that is not a mapping',
      'index.md na raiz tem metadados que não formam um mapa',
    ],
    [
      'index.md at the root has front matter that is not YAML (bad indent)',
      'index.md na raiz tem metadados em YAML inválido (bad indent)',
    ],
    ['.md has no front matter', '.md não tem metadados'],
    ['rules/a b.md has no front matter', 'rules/a b.md não tem metadados'],
    ['rules/foo.MD has no type in its front matter', 'rules/foo.MD não informa type nos metadados'],
    ['a.md has front matter that is not a mapping', 'a.md tem metadados que não formam um mapa'],
    [
      'p/a.md has front matter that is not YAML (bad (token))',
      'p/a.md tem metadados em YAML inválido (bad (token))',
    ],
    ['custom diagnostic', 'custom diagnostic'],
  ])('renders the OKF warning and its detail in Portuguese for %s', async (first, expected) => {
    portugueseSetup(
      {
        ready: true,
        items: [
          {
            id: 'knowledge',
            label: 'Knowledge base',
            status: 'warn',
            detail: first,
            say: { code: 'okf', values: { repository: 'me/kb', first, more: 1 } },
          },
        ],
      },
      {
        'GET /api/panel/knowledge': {
          repository: 'me/kb',
          okfProblems: [first, 'other diagnostic'],
        },
        'GET /api/panel/knowledge/gaps': { gaps: [], candidates: [] },
        'GET /api/panel/repositories': repos(),
      },
    )
    await screen.findByText('other diagnostic')
    expect(screen.getByText(/me\/kb: os agentes/).textContent).toContain(expected + ' (e mais 1)')
    expect(screen.getByText(expected, { selector: 'li' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    expect(screen.getByText(first, { selector: 'li' })).toBeDefined()
  })

  it.each([
    [
      "the docker command is not on the server's PATH",
      'o comando docker não está no PATH do servidor',
    ],
    ['no answer within 4 s', 'sem resposta em 4 s'],
    ['no answer within 12.5 s', 'sem resposta em 12.5 s'],
    [
      "the factory's service user may not open the Docker socket",
      'o usuário do serviço da fábrica não tem permissão para abrir o socket do Docker',
    ],
    [
      'the Docker daemon is not running, or its socket is not where the client looks',
      'o serviço do Docker está parado ou o socket não está onde o cliente procura',
    ],
    ['docker ps failed', 'o comando docker ps falhou'],
    ['other diagnostic', 'other diagnostic'],
  ])('renders the missing Docker reason in Portuguese for %s', async (reason, expected) => {
    portugueseSetup(
      report({
        items: [
          {
            id: 'sandbox',
            label: 'Sandbox',
            status: 'missing',
            detail: reason,
            say: { code: 'dockerDown', values: { reason } },
          },
        ],
      }),
    )
    const detail = await screen.findByText(/^FACTORY_SANDBOX/)
    expect(detail.textContent).toContain('(' + expected + ')')
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    expect(detail.textContent).toContain('(' + reason + ')')
  })

  it.each([
    [
      'FACTORY_CLAUDE_AUTH must be api-key or subscription, got bad',
      'FACTORY_CLAUDE_AUTH deve ser api-key ou subscription, mas recebeu bad',
    ],
    [
      'FACTORY_CODEX_AUTH must be api-key or subscription, got other',
      'FACTORY_CODEX_AUTH deve ser api-key ou subscription, mas recebeu other',
    ],
    [
      'CLAUDE_CODE_OAUTH_TOKEN is not set (run `claude setup-token`)',
      'CLAUDE_CODE_OAUTH_TOKEN não está configurado (execute `claude setup-token`)',
    ],
    [
      'CLAUDE_CODE_OAUTH_TOKEN is not set (run `claude setup-token`), and neither is ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN não está configurado (execute `claude setup-token`) e ANTHROPIC_API_KEY também não',
    ],
    ['OPENAI_API_KEY is not set', 'OPENAI_API_KEY não está configurada'],
    [
      'no Codex login in /my home (connect Codex from the Setup page)',
      'Não há login do Codex em /my home (conecte o Codex na página Configuração)',
    ],
    [
      'OPENAI_API_KEY is not set and there is no Codex login in /home (connect Codex from the Setup page)',
      'OPENAI_API_KEY não está configurada e não há login do Codex em /home (conecte o Codex na página Configuração)',
    ],
    [
      'GitHub answered 401 listing installations',
      'O GitHub respondeu 401 ao listar as instalações',
    ],
    [
      'GitHub answered 403 minting a listing token',
      'O GitHub respondeu 403 ao gerar o token de listagem',
    ],
    [
      'GitHub answered 502 listing repositories',
      'O GitHub respondeu 502 ao listar os repositórios',
    ],
    ['GitHub answered 503 listing deliveries', 'O GitHub respondeu 503 ao listar as entregas'],
    ['GitHub answered 404 reading the App', 'O GitHub respondeu 404 ao consultar o aplicativo'],
    [
      'GitHub described the App without its slug, owner or events: raw detail',
      'O GitHub não informou o identificador, o proprietário ou os eventos do aplicativo: raw detail',
    ],
    [
      'GitHub rate limit spent: GET /app was refused with 403 for the core limit, until 2026-12-24T10:00:00.000Z: original detail',
      'Limite do GitHub atingido: GET /app recebeu 403 pelo limite de core até 2026-12-24T10:00:00.000Z: original detail',
    ],
    ['unexpected raw error', 'unexpected raw error'],
  ])('renders the setup diagnostic in Portuguese for %s', async (error, expected) => {
    portugueseSetup(
      report({
        items: [
          {
            id: 'events',
            label: 'Webhook events',
            status: 'warn',
            detail: error,
            say: { code: 'diagnostic', values: { error } },
          },
        ],
      }),
    )
    await screen.findByText('Eventos do webhook')
    expect(screen.getByText(expected)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    expect(screen.getByText(error)).toBeDefined()
  })

  it.each([
    [
      'me/kb has no branch trunk to read the rules from',
      'me/kb não tem a branch trunk para ler as regras',
    ],
    [
      'the remote factory-memory moved; the next pass fetches it and tries again',
      'A branch remota factory-memory mudou. A próxima execução vai buscá-la e tentar de novo',
    ],
    [
      'git fetch exited 128: fatal: raw error',
      'git fetch terminou com código 128: fatal: raw error',
    ],
    ['git push exited by a signal: raw', 'git push foi interrompido por um sinal: raw'],
    [
      'not a branch name git can take: "bad branch"',
      'Nome de branch inválido para o git: "bad branch"',
    ],
    ['not a commit id: "bad"', 'Identificador de commit inválido: "bad"'],
    ['the GitHub App is not installed on me/kb', 'O GitHub App não está instalado em me/kb'],
    [
      'GitHub answered 401 looking up the installation of me/kb',
      'O GitHub respondeu 401 ao consultar a instalação de me/kb',
    ],
    [
      'GitHub answered 403 minting a token for me/kb',
      'O GitHub respondeu 403 ao gerar um token para me/kb',
    ],
    ['GitHub answered 502 reading me/kb: raw', 'O GitHub respondeu 502 ao ler me/kb: raw'],
    ['fatal: unknown diagnostic', 'fatal: unknown diagnostic'],
  ])('renders the knowledge sync failure in Portuguese for %s', async (error, expected) => {
    portugueseSetup(
      {
        ready: true,
        items: [
          {
            id: 'knowledge',
            label: 'Knowledge base',
            status: 'warn',
            detail: error,
            say: { code: 'syncFailed', values: { repository: 'me/kb', error } },
          },
        ],
      },
      {
        'GET /api/panel/knowledge': { repository: 'me/kb', okfProblems: [], error },
        'GET /api/panel/knowledge/gaps': { gaps: [], candidates: [] },
        'GET /api/panel/repositories': repos(),
      },
    )
    await screen.findByText('Falhou')
    expect(screen.getByText(/^me\/kb: a última/).textContent).toContain(expected)
    expect(screen.getByText(/Os agentes seguem lendo/).textContent).toContain(expected)
  })

  it('translates the event subscription instruction and all remaining setup links', async () => {
    portugueseSetup({
      ready: true,
      items: [
        {
          id: 'events',
          label: 'Webhook events',
          status: 'warn',
          detail: 'Missing events',
          say: { code: 'eventsMissing', values: { events: 'check_run, issues' } },
          link: {
            action: 'settings',
            label: 'Open the App settings',
            href: 'https://github.com/settings/apps/example',
          },
        },
        {
          id: 'assistant',
          label: 'Writing assistant',
          status: 'warn',
          detail: 'Key refused',
          say: {
            code: 'refused',
            values: { variable: 'OPENROUTER_API_KEY', status: 401, said: 'Raw provider reply' },
          },
          link: {
            action: 'keys',
            label: 'Manage the keys',
            href: 'https://openrouter.ai/settings/keys',
          },
        },
        {
          id: 'chat',
          label: 'Chat and guides',
          status: 'warn',
          detail: 'No credit',
          say: { code: 'noCredit', values: {} },
          link: {
            action: 'credit',
            label: 'Add credit',
            href: 'https://openrouter.ai/settings/credits',
          },
        },
      ],
    })
    const instruction = await screen.findByText(/check_run, issues/)
    expect(instruction.textContent).toContain(
      'Ative-os nas configurações de eventos do aplicativo.',
    )
    expect(screen.getByText(/HTTP 401: Raw provider reply/)).toBeDefined()
    for (const name of [
      'Abrir as configurações do aplicativo',
      'Gerenciar as chaves',
      'Adicionar crédito',
    ]) {
      expect(screen.getByRole('link', { name })).toBeDefined()
    }
  })

  it('shows each part with what to do, and links to GitHub or to the panel page that fixes it', async () => {
    serve({ 'GET /api/panel/setup': report() })
    render(
      <MemoryRouter>
        <SetupPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('Not ready yet')).toBeDefined())
    expect(screen.getAllByText('Needed')).toHaveLength(2)
    expect(screen.getByText('Ready')).toBeDefined()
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
    expect(screen.getByText('Check')).toBeDefined()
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
    expect(screen.getByText('Enabled')).toBeDefined()
    expect(screen.getByText('Public')).toBeDefined()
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

  function mountFailedSetup(fullName: string) {
    const suggestedChecks = [
      { name: 'install', command: 'npm ci' },
      { name: 'test', command: 'npm test' },
    ]
    serve({
      'GET /api/panel/repositories': repos(),
      'GET /api/panel/repositories/paulo/app/doctor': {
        fullName,
        at: new Date().toISOString(),
        items: [],
        suggestedChecks,
      },
      'POST /api/agents/assist-setup': () =>
        new Response(
          'data: {"type":"error","errorText":"An error occurred."}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      'GET /api/panel/health': {},
      'PUT /api/panel/repositories/paulo/app': { fullName: 'paulo/app' },
    })
    mount()
    return suggestedChecks
  }

  it.each(['paulo/other', 'other/app'])('does not offer fallback checks from %s', async (name) => {
    mountFailedSetup(name)
    const buttons = await screen.findAllByRole('button', { name: 'Set this up for me' })
    fireEvent.click(buttons[0])
    await screen.findByText('The assistant could not answer: An error occurred.')
    expect(screen.queryByText('Use this')).toBeNull()
  })

  it('offers fallback checks only in the first setup box despite a case change and saves them after acceptance', async () => {
    const suggestedChecks = mountFailedSetup('Paulo/App')
    const buttons = await screen.findAllByRole('button', { name: 'Set this up for me' })
    fireEvent.click(buttons[1])
    await screen.findByText('The assistant could not answer: An error occurred.')
    expect(screen.queryByText('Use this')).toBeNull()
    fireEvent.click(buttons[0])
    fireEvent.click(await screen.findByText('Dismiss'))
    expect(screen.queryByText('Use this')).toBeNull()
    fireEvent.click(buttons[0])
    const use = await screen.findByText('Use this')
    const box = screen.getByLabelText(/Checks, one per line/) as HTMLTextAreaElement
    expect(box.value).toBe('unit: pnpm test')
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    fireEvent.click(use)
    expect(box.value).toBe('install: npm ci\ntest: npm test')
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    fireEvent.click(screen.getByText('Save settings'))
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ checks: suggestedChecks }),
    )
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
    const box = screen.getByRole('checkbox', { name: /Let the agent ask me questions/ })
    expect(box.getAttribute('aria-checked')).toBe('true')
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

const plan = (over: Partial<PlanView> = {}): PlanView => ({
  id: 3,
  repository: 'paulo/app',
  goal: 'Add a command line',
  status: 'ready',
  summary: 'Two steps.',
  error: null,
  costUsd: 0.07,
  milestoneNumber: null,
  createdAt: '2026-11-04T10:00:00Z',
  items: [
    {
      id: 11,
      position: 0,
      title: 'Parse arguments',
      body: 'Read argv',
      selected: true,
      issueNumber: null,
      issueUrl: null,
      started: false,
    },
    {
      id: 12,
      position: 1,
      title: 'Print help',
      body: 'Usage',
      selected: true,
      issueNumber: null,
      issueUrl: null,
      started: false,
    },
  ],
  ...over,
})

function Where() {
  const location = useLocation()
  return <output aria-label="where">{location.pathname}</output>
}

describe('large requests', () => {
  async function mountList(repositories: string[], reply?: Reply) {
    serve({
      'GET /api/requests': {
        role: 'owner',
        repositories,
        cards: repositories.length
          ? [
              {
                title: 'An older goal',
                repository: repositories[0],
                column: 'queued',
                taskId: null,
                issueNumber: null,
                since: new Date().toISOString(),
                versions: [],
                plan: {
                  id: 2,
                  status: 'created',
                  confirmed: true,
                  canOpen: true,
                  filed: 2,
                  total: 2,
                  live: 1,
                  steps: [
                    { title: 'First', issueNumber: 11, column: 'to_accept' },
                    { title: 'Second', issueNumber: 12, column: 'queued' },
                  ],
                },
              },
            ]
          : [],
      },
      'POST /api/requests': reply,
      'GET /api/requests/plans/9': plan({ id: 9 }),
    })
    render(
      <MemoryRouter initialEntries={['/requests']}>
        <RequestsPage />
        <Where />
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'New request' }))
  }
  it('sends the owner to enable a repository when none is enabled', async () => {
    await mountList([])
    expect(screen.getByText('Enable a repository first')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Open Repositories' }).getAttribute('href')).toBe(
      '/repositories',
    )
    expect(screen.queryByText('Create request')).toBeNull()
    expect(screen.getByText(/No requests yet/)).toBeDefined()
  })
  function fill() {
    fireEvent.click(screen.getByLabelText(/Large request/))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'CLI' } })
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Add help' } })
  }
  it('makes a plan from a goal for an enabled repository and opens it', async () => {
    await mountList(['paulo/app'], { planId: 9 })
    expect(screen.getByText('An older goal')).toBeDefined()
    expect(screen.getByText('1 of 2 live')).toBeDefined()
    expect(
      within(screen.getByLabelText('Product'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['paulo/app'])
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Create request' })
    expect(button.disabled).toBe(true)
    fill()
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(await screen.findByText('Two steps.')).toBeDefined()
    expect(screen.getByLabelText('where').textContent).toBe('/requests')
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/requests',
      body: { repository: 'paulo/app', large: true, title: 'CLI', description: 'Add help' },
      csrf: '1',
    })
    expect(calls.some((c) => c.url === '/api/requests/plans/9')).toBe(true)
  })
  it('shows why a plan was refused, and stays on the page', async () => {
    await mountList(['paulo/app'], refusal('paulo/app is not enabled'))
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Create request' }))
    expect((await screen.findByRole('alert')).textContent).toContain('is not enabled')
    expect(screen.getByLabelText('where').textContent).toBe('/requests')
    expect(screen.getByLabelText<HTMLTextAreaElement>('Description').value).toBe('Add help')
  })
})

describe('a plan', () => {
  const mount = (id = 3) =>
    render(
      <MemoryRouter initialEntries={[`/requests?plan=${id}`]}>
        <Routes>
          <Route path="/requests" element={<RequestsPage />} />
        </Routes>
      </MemoryRouter>,
    )

  it('says an agent is reading the repository while it plans, with no buttons yet', async () => {
    serve({ 'GET /api/requests/plans/3': plan({ status: 'planning', summary: '', items: [] }) })
    mount()
    await waitFor(() =>
      expect(screen.getByText('An agent is reading the repository')).toBeDefined(),
    )
    expect(screen.queryByRole('button', { name: 'Confirm steps and start' })).toBeNull()
  })

  it('shows why a plan failed', async () => {
    serve({
      'GET /api/requests/plans/3': plan({
        status: 'failed',
        error: 'the agent did not end with a usable plan',
        items: [],
      }),
    })
    mount()
    await waitFor(() => expect(screen.getByText('The plan did not come out')).toBeDefined())
    expect(screen.getByText('the agent did not end with a usable plan')).toBeDefined()
  })

  it('shows the draft to edit, and creates the issues after saving the edits', async () => {
    serve({
      'GET /api/requests/plans/3': plan(),
      'PUT /api/requests/plans/3/items': { ok: true },
      'POST /api/requests/plans/3/issues': { created: [101, 102], failure: null },
    })
    mount()
    await waitFor(() => expect(screen.getByLabelText('Title of issue 1')).toBeDefined())
    expect(screen.getByText('Two steps.')).toBeDefined()
    const focused = screen.getByText('Two steps.').closest('[data-request-plan]')!
    expect(focused.className).toContain('h-full')
    expect(focused.className).toContain('overflow-y-auto')
    expect(screen.getByText('2 issues to create')).toBeDefined()

    fireEvent.change(screen.getByLabelText('Title of issue 2'), {
      target: { value: 'Print usage' },
    })
    fireEvent.click(screen.getByLabelText('Include issue 1'))
    expect(screen.getByText('1 issue to create')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm steps and start' }))

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Created 2 issues and started them.'),
    )
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.body).toEqual({
      items: [
        { id: 11, title: 'Parse arguments', body: 'Read argv', selected: false },
        { id: 12, title: 'Print usage', body: 'Usage', selected: true },
      ],
    })
    expect(calls.find((c) => c.url.endsWith('/issues'))?.body).toEqual({
      start: true,
      approved: [{ id: 12, title: 'Print usage', body: 'Usage' }],
    })
    expect(
      calls.map((c) => c.method + ' ' + c.url).indexOf('PUT /api/requests/plans/3/items'),
    ).toBeLessThan(calls.map((c) => c.url).indexOf('/api/requests/plans/3/issues'))
  })

  it('only offers to file and start the approved issues', async () => {
    serve({
      'GET /api/requests/plans/3': plan(),
      'POST /api/requests/plans/3/issues': { created: [101, 102], failure: null },
    })
    mount()
    await screen.findByLabelText('Title of issue 1')
    expect(screen.queryByRole('button', { name: 'Create issues' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm steps and start' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Created 2 issues and started them.'),
    )
    expect(calls.find((c) => c.url.endsWith('/issues'))?.body).toMatchObject({
      start: true,
      approved: [{ id: 11 }, { id: 12 }],
    })
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('says how far it got when GitHub refuses part of the way', async () => {
    serve({
      'GET /api/requests/plans/3': plan(),
      'POST /api/requests/plans/3/issues': {
        created: [101],
        failure: 'GitHub answered 502 creating an issue',
      },
    })
    mount()
    await waitFor(() => expect(screen.getByLabelText('Title of issue 1')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm steps and start' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Created 1, then GitHub refused: GitHub answered 502 creating an issue',
      ),
    )
  })

  it('never shows the text from before a save while the plan is read again', async () => {
    let saved = false
    let answerRead: ((r: Response) => void) | undefined
    serve({
      'GET /api/requests/plans/3': () => {
        if (!saved) return new Response(JSON.stringify(plan()))
        return new Promise<Response>((resolve) => (answerRead = resolve))
      },
      'PUT /api/requests/plans/3/items': () => {
        saved = true
        return new Response(JSON.stringify({ ok: true }))
      },
    })
    mount()
    await waitFor(() => expect(screen.getByLabelText('Title of issue 2')).toBeDefined())
    const title = () => (screen.getByLabelText('Title of issue 2') as HTMLInputElement).value
    const body = () =>
      (screen.getByLabelText('Description of issue 2') as HTMLTextAreaElement).value
    fireEvent.change(screen.getByLabelText('Title of issue 2'), {
      target: { value: 'Print usage' },
    })
    fireEvent.change(screen.getByLabelText('Description of issue 2'), {
      target: { value: 'Usage: app' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(answerRead).toBeDefined())
    expect(title()).toBe('Print usage')
    expect(body()).toBe('Usage: app')

    const after = plan()
    after.items[1] = { ...after.items[1]!, title: 'Print usage', body: 'Usage: app' }
    answerRead!(new Response(JSON.stringify(after)))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'))
    expect(title()).toBe('Print usage')
    expect(body()).toBe('Usage: app')
  })

  it('keeps an edit typed while a save waits for the plan', async () => {
    let saved = false
    let answerRead: ((r: Response) => void) | undefined
    serve({
      'GET /api/requests/plans/3': () => {
        if (!saved || answerRead) return new Response(JSON.stringify(plan()))
        return new Promise<Response>((resolve) => (answerRead = resolve))
      },
      'PUT /api/requests/plans/3/items': () => {
        saved = true
        return new Response(JSON.stringify({ ok: true }))
      },
    })
    mount()
    await waitFor(() => expect(screen.getByLabelText('Title of issue 2')).toBeDefined())
    const title = () => (screen.getByLabelText('Title of issue 2') as HTMLInputElement).value
    fireEvent.change(screen.getByLabelText('Title of issue 2'), {
      target: { value: 'Print usage' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(answerRead).toBeDefined())
    fireEvent.change(screen.getByLabelText('Title of issue 2'), { target: { value: 'Print more' } })

    const after = plan()
    after.items[1] = { ...after.items[1]!, title: 'Print usage' }
    answerRead!(new Response(JSON.stringify(after)))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'))
    // The reload after the action answers too; the edit made during the save is still the owner's.
    await new Promise((r) => setTimeout(r, 20))
    expect(title()).toBe('Print more')
  })

  it('reorders and removes items before they are sent', async () => {
    serve({ 'GET /api/requests/plans/3': plan(), 'PUT /api/requests/plans/3/items': { ok: true } })
    mount()
    await waitFor(() => expect(screen.getByLabelText('Title of issue 1')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Move issue 1 down'))
    expect((screen.getByLabelText('Title of issue 1') as HTMLInputElement).value).toBe('Print help')
    expect((screen.getByLabelText('Move issue 1 up') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Remove issue 2'))
    expect(screen.queryByLabelText('Title of issue 2')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'))
    expect(
      (calls.find((c) => c.method === 'PUT')?.body as { items: { id: number }[] }).items.map(
        (i) => i.id,
      ),
    ).toEqual([12])
  })

  it.each(['ready', 'created'] as const)(
    'retries only steps still unfiled after confirmation (%s)',
    async (status) => {
      const partial = plan()
      partial.items[0].issueNumber = 101
      serve({
        'GET /api/requests/plans/3': { ...partial, status, confirmed: true },
        'POST /api/requests/plans/3/issues': { created: [102], failure: null },
      })
      mount()
      expect(await screen.findByText('1 of 2 issues filed')).toBeDefined()
      expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Create issues' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Retry remaining steps' }))
      await waitFor(() =>
        expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
          start: true,
          approved: [{ id: 12, title: 'Print help', body: 'Usage' }],
        }),
      )
    },
  )

  it('locks an item that is already an issue, links it, and starts it on request', async () => {
    const created = plan({
      status: 'created',
      items: [
        {
          id: 11,
          position: 0,
          title: 'Parse arguments',
          body: 'Read argv',
          selected: true,
          issueNumber: 101,
          issueUrl: 'https://github.com/paulo/app/issues/101',
          started: false,
        },
        {
          id: 12,
          position: 1,
          title: 'Print help',
          body: 'Usage',
          selected: true,
          issueNumber: 102,
          issueUrl: 'https://github.com/paulo/app/issues/102',
          started: true,
        },
      ],
    })
    serve({
      'GET /api/requests/plans/3': created,
      'POST /api/requests/plans/3/items/11/start': { ok: true },
    })
    mount()
    await waitFor(() => expect(screen.getByRole('link', { name: 'Issue #101' })).toBeDefined())
    expect((screen.getByLabelText('Title of issue 1') as HTMLInputElement).disabled).toBe(true)
    expect(screen.queryByLabelText('Remove issue 1')).toBeNull()
    expect(screen.getByText('Started')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Confirm steps and start' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Start this one' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Started issue #101.'))
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/requests/plans/3/items/11/start',
      csrf: '1',
    })
  })

  it('shows an error when the plan cannot be loaded', async () => {
    serve({
      'GET /api/requests/plans/3': () =>
        new Response(JSON.stringify({ message: 'boom' }), { status: 500 }),
    })
    mount()
    await waitFor(() => expect(screen.getByText('boom')).toBeDefined())
  })
})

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
      body: {
        repository: 'paulo/app',
        title: 'Add truncate',
        body: 'Write it.',
        start: true,
        needsApproval: false,
      },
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
    fireEvent.click(screen.getByLabelText(/Require owner approval/))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Later' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('is not enabled'))
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      start: false,
      needsApproval: true,
    })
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

it('shows key controls alongside the existing subscription sign-ins on Setup', async () => {
  const data: SetupReport = {
    ready: true,
    items: [
      {
        id: 'sandbox',
        label: 'Sandbox',
        status: 'ok',
        detail: 'Sandbox',
        account: { provider: 'vercel', lastFour: '1234' },
      },
      {
        id: 'claude',
        label: 'Claude Code',
        status: 'ok',
        detail: 'Subscription',
        account: { provider: 'anthropic' },
      },
      {
        id: 'codex',
        label: 'Codex',
        status: 'ok',
        detail: 'Subscription',
        account: { provider: 'openai' },
      },
      {
        id: 'chat',
        label: 'Chat',
        status: 'ok',
        detail: 'Chat',
        account: { provider: 'openrouter' },
      },
    ],
  }
  serve({
    'GET /api/panel/setup': data,
    'GET /api/panel/claude/login': { status: 'idle' },
    'GET /api/panel/codex/login': { account: { connected: false }, login: { status: 'idle' } },
  })
  render(
    <MemoryRouter>
      <SetupPage />
    </MemoryRouter>,
  )
  expect(await screen.findByText('Connect Codex')).toBeTruthy()
  expect(screen.getByText(/Vercel.*1234/)).toBeTruthy()
  expect(screen.getAllByText('Change account').length).toBeGreaterThanOrEqual(4)
  expect(calls.map((call) => call.url)).toEqual(
    expect.arrayContaining(['/api/panel/claude/login', '/api/panel/codex/login']),
  )
})
