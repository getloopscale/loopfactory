// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentEntry, AgentsView } from '../../shared/panel'
import { PERSONAS } from '../../shared/personas'

vi.mock('loopzero/client', () => ({ Metadata: () => null }))

import Page from './page'
import { CopyProvider, DICTIONARIES, LANGUAGE_KEY, useCopy } from '../lib/copy'
import { ptBR } from '../lib/copy/pt-BR'
// The owner's language is Portuguese here; the dictionary keys say what is on the screen.
window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: CopyProvider })

const entry = (over: Partial<AgentEntry>): AgentEntry => ({
  id: 'x',
  group: 'panel',
  name: 'X',
  role: 'Faz x',
  runsIn: 'server',
  engine: { value: 'modelo-x', change: 'FACTORY_X' },
  when: 'Quando x',
  tools: [{ name: 'list_tasks', description: 'Lists tasks.', effect: 'reads' }],
  prompts: [
    {
      id: 'system',
      title: 'Instruções do sistema',
      when: 'Sempre',
      text: 'Be useful.',
      template: false,
    },
  ],
  shared: [],
  source: ['src/x.ts'],
  ...over,
})

const view: AgentsView = {
  settings: {
    options: [
      { id: 'claude-code', ready: true },
      { id: 'codex', ready: true },
    ],
    chosen: {
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    },
    effective: {
      builder: 'codex',
      planner: 'codex',
      reviewer: 'codex',
      merger: 'codex',
      security: 'codex',
      lens: 'codex',
    },
    repositoriesWithOwn: [],
    effectiveModel: {
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: 'gpt-6.1-sol',
      lens: null,
    },
    chosenModel: {
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    },
    chosenEffort: {
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    },
    engines: {
      'claude-code': {
        models: [
          {
            id: 'sonnet',
            label: 'Sonnet',
            note: 'Apelido: o mais recente.',
            efforts: ['low', 'high'],
          },
          {
            id: 'opus',
            label: 'Opus',
            note: 'Apelido: o mais recente.',
            efforts: ['low', 'medium', 'high'],
          },
        ],
        efforts: ['low', 'medium', 'high'],
      },
      codex: {
        models: [
          {
            id: 'gpt-6.1-sol',
            label: 'GPT-6.1-Sol',
            note: 'O cavalo de batalha.',
            efforts: ['low', 'medium', 'high', 'ultra'],
          },
          {
            id: 'gpt-6-luna',
            label: 'GPT-6-Luna',
            note: 'Rápido e barato.',
            efforts: ['low', 'medium'],
          },
        ],
        efforts: ['low', 'medium', 'high', 'ultra'],
      },
    },
  },
  shared: [
    {
      id: 'loopzero',
      title: 'Contexto da fábrica',
      when: 'Junto de toda mensagem',
      text: 'What the factory is.',
      template: false,
    },
  ],
  agents: [
    entry({
      id: 'builder',
      persona: PERSONAS.builder,
      group: 'factory',
      name: 'Construtor',
      role: 'Escreve o código',
      runsIn: 'sandbox',
      when: ptBR.agents.catalog.builderDetails.when,
      engine: { value: 'codex', change: ptBR.agents.catalog.builderDetails.change },
      tools: [{ name: 'sandbox', description: 'Acts inside.', effect: 'sandbox' }],
      prompts: [
        {
          id: 'build',
          title: 'Primeira tentativa',
          when: 'No começo',
          text: 'Work on ‹repositório› and ‹branch›.',
          template: true,
        },
        {
          id: 'rework',
          title: 'Retrabalho',
          when: 'Depois do revisor',
          text: 'Fix what follows.',
          template: true,
        },
      ],
    }),
    entry({
      id: 'reviewer',
      group: 'factory',
      name: 'Revisor',
      role: 'Lê a mudança',
      runsIn: 'sandbox',
    }),
    entry({
      id: 'chat',
      group: 'panel',
      name: 'Assistente do chat',
      role: 'Conversa',
      shared: ['loopzero'],
      tools: [
        { name: 'list_tasks', description: 'Lists tasks.', effect: 'reads' },
        { name: 'retry_task', description: 'Starts again.', effect: 'asks' },
      ],
      prompts: [
        {
          id: 'system',
          title: 'Instruções do sistema',
          when: 'Em toda conversa',
          text: 'You are the assistant. Answer in Portuguese.',
          template: false,
        },
      ],
    }),
  ],
}

/** The language control of the panel, as far as this page needs it. */
function Speak() {
  const { setLanguage } = useCopy()
  return (
    <button type="button" onClick={() => setLanguage('en')}>
      speak English
    </button>
  )
}

const Where = () => <p aria-label="where">{useLocation().search}</p>

function show(
  start = '/agents',
  answer: Response | undefined = new Response(JSON.stringify(view)),
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => answer),
  )
  render(
    <MemoryRouter initialEntries={[start]}>
      <Page />
      <Where />
    </MemoryRouter>,
  )
}

beforeEach(() =>
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } }),
)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
})

describe('the agents page', () => {
  it('lists the agents in two groups and opens the first one', async () => {
    show()
    expect(screen.getByText(ptBR.agents.loading)).toBeDefined()
    await screen.findByRole('article', { name: 'Construtor' })
    const groups = screen
      .getAllByRole('region')
      .filter((r) =>
        ['Constroem o código', 'Conversam com você'].includes(r.getAttribute('aria-label') ?? ''),
      )
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual([
      'Constroem o código',
      'Conversam com você',
    ])
    expect(
      within(groups[0])
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Construtor2', 'Revisor'])
    expect(within(groups[1]).getByRole('button', { name: 'Assistente do chat' })).toBeDefined()
    expect(screen.getByRole('button', { name: /Construtor/ }).getAttribute('aria-current')).toBe(
      'true',
    )
  })

  it('shows the persona card of an agent that has one', async () => {
    show()
    const article = await screen.findByRole('article', { name: 'Construtor' })
    expect(within(article).getByText(ptBR.configuration.instructions)).toBeDefined()
    const card = within(article).getByRole('region', { name: ptBR.agents.persona })
    expect(within(card).getByText(/Forge/)).toBeDefined()
    expect(within(card).getByText(ptBR.agents.never)).toBeDefined()
  })

  it('says what the agent is, where it runs, what runs it and where its instructions are written', async () => {
    show()
    const article = await screen.findByRole('article', { name: 'Construtor' })
    expect(within(article).getByText(ptBR.agents.runsInSandbox)).toBeDefined()
    expect(
      within(article).getByText(DICTIONARIES['pt-BR'].agents.catalog.agents.builder.role),
    ).toBeDefined()
    expect(within(article).getByText('codex', { selector: 'span.font-mono' })).toBeDefined()
    const details = ptBR.agents.catalog.builderDetails
    expect(within(article).getByText(ptBR.agents.howToChange(details.change))).toBeDefined()
    expect(within(article).getByText(ptBR.agents.effects.sandbox)).toBeDefined()
    expect(within(article).getByText('src/x.ts')).toBeDefined()
    expect(within(article).getByText(ptBR.agents.readOnly)).toBeDefined()
  })

  it('opens the agent named in the address, and changes the address when another is chosen', async () => {
    show('/agents?agent=chat')
    await screen.findByRole('article', { name: 'Assistente do chat' })
    fireEvent.click(screen.getByRole('button', { name: 'Revisor' }))
    await screen.findByRole('article', { name: 'Revisor' })
    expect(screen.getByLabelText('where').textContent).toBe('?agent=reviewer')
  })

  it('falls back to the first agent when the address names one that does not exist', async () => {
    show('/agents?agent=ghost')
    await screen.findByRole('article', { name: 'Construtor' })
  })

  it('tells the tools that only read from the ones that ask for approval', async () => {
    show('/agents?agent=chat')
    const article = await screen.findByRole('article', { name: 'Assistente do chat' })
    const tools = DICTIONARIES['pt-BR'].agents.catalog.tools
    const rows = within(article)
      .getAllByRole('listitem')
      .filter(
        (li) =>
          li.textContent?.includes(tools.list_tasks) || li.textContent?.includes(tools.retry_task),
      )
    expect(rows[0].textContent).toContain('só lê')
    expect(rows[1].textContent).toContain('muda algo, pede seu OK')
  })

  it('shows the instructions whole, with the places a task fills in marked, and one tab for each variant', async () => {
    show()
    const article = await screen.findByRole('article', { name: 'Construtor' })
    const first = within(article).getByRole('region', { name: 'Primeira tentativa' })
    expect(first.textContent).toContain('Work on ‹repositório› and ‹branch›.')
    expect(first.querySelectorAll('pre span.bg-info\\/15')).toHaveLength(2)
    expect(first.textContent).toContain('(2 lugares)')
    expect(
      within(article)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Primeira tentativa', 'Retrabalho'])
    expect(
      within(article)
        .getByRole('tab', { name: 'Primeira tentativa' })
        .getAttribute('aria-selected'),
    ).toBe('true')

    fireEvent.click(within(article).getByRole('tab', { name: 'Retrabalho' }))
    expect(within(article).getByRole('region', { name: 'Retrabalho' }).textContent).toContain(
      'Fix what follows.',
    )
    expect(within(article).queryByRole('region', { name: 'Primeira tentativa' })).toBeNull()
  })

  it('has no tabs for an agent with one set of instructions, and no note about marks', async () => {
    show('/agents?agent=chat')
    const article = await screen.findByRole('article', { name: 'Assistente do chat' })
    expect(within(article).queryAllByRole('tab')).toHaveLength(0)
    expect(within(article).getByText(/Answer in Portuguese/)).toBeDefined()
    expect(article.textContent).not.toContain('muda a cada tarefa')
  })

  it('copies the instructions as they are written', async () => {
    show('/agents?agent=chat')
    await screen.findByRole('article', { name: 'Assistente do chat' })
    fireEvent.click(screen.getByRole('button', { name: 'Copiar: Instruções do sistema' }))
    await waitFor(() => expect(screen.getByText('Copiado')).toBeDefined())
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'You are the assistant. Answer in Portuguese.',
    )
  })

  it('leaves the text there to select by hand when the browser refuses the clipboard', async () => {
    show('/agents?agent=chat')
    await screen.findByRole('article', { name: 'Assistente do chat' })
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: 'Copiar: Instruções do sistema' }))
    await new Promise((r) => setTimeout(r, 10))
    expect(screen.queryByText('Copiado')).toBeNull()
    expect(screen.getByText(/Answer in Portuguese/)).toBeDefined()
  })

  it('shows the context every panel agent also gets, folded, and none for an agent that builds', async () => {
    show('/agents?agent=chat')
    const article = await screen.findByRole('article', { name: 'Assistente do chat' })
    expect(within(article).getByText(/Também recebe: Contexto da fábrica/)).toBeDefined()
    expect(article.querySelector('details')?.hasAttribute('open')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /^Construtor/ }))
    const builder = await screen.findByRole('article', { name: 'Construtor' })
    expect(within(builder).queryByText(/Também recebe/)).toBeNull()
  })

  it('filters by what is typed, in the instructions too, and marks where it was found', async () => {
    show()
    await screen.findByRole('article', { name: 'Construtor' })
    fireEvent.change(screen.getByLabelText(ptBR.agents.searchLabel), {
      target: { value: 'portuguese' },
    })
    const article = await screen.findByRole('article', { name: 'Assistente do chat' })
    expect(screen.queryByRole('button', { name: 'Revisor' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Constroem o código' })).toBeNull()
    expect(article.querySelector('span.bg-warning\\/30')?.textContent).toBe('Portuguese')
  })

  it('shows Builder guidance in English when English was selected before opening Agents (#1425)', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    show('/agents?agent=builder')

    const en = DICTIONARIES.en.agents
    const article = await screen.findByRole('article', { name: en.catalog.agents.builder.name })
    const details = en.catalog.builderDetails
    expect(within(article).getByText(details.when)).toBeDefined()
    expect(within(article).getByText(en.howToChange(details.change))).toBeDefined()
    expect(article.textContent).not.toContain(ptBR.agents.catalog.builderDetails.when)
    expect(article.textContent).not.toContain(ptBR.agents.catalog.builderDetails.change)
  })

  it('names the agents and describes their tools in the language the owner switches to (#1095)', async () => {
    const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify(view)))
    vi.stubGlobal('fetch', fetch)
    render(
      <MemoryRouter initialEntries={['/agents?agent=builder']}>
        <Page />
        <Speak />
      </MemoryRouter>,
    )
    const pt = DICTIONARIES['pt-BR'].agents.catalog
    const before = await screen.findByRole('article', { name: pt.agents.builder.name })
    expect(within(before).getByText(pt.agents.builder.role)).toBeDefined()
    expect(within(before).getByText(pt.builderDetails.when)).toBeDefined()
    expect(
      within(before).getByText(ptBR.agents.howToChange(pt.builderDetails.change)),
    ).toBeDefined()
    expect(within(before).getByText(pt.tools.sandbox)).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'speak English' }))
    const en = DICTIONARIES.en.agents.catalog
    const after = await screen.findByRole('article', { name: en.agents.builder.name })
    expect(within(after).getByText(en.agents.builder.role)).toBeDefined()
    expect(within(after).getByText(en.builderDetails.when)).toBeDefined()
    expect(
      within(after).getByText(DICTIONARIES.en.agents.howToChange(en.builderDetails.change)),
    ).toBeDefined()
    expect(after.textContent).not.toContain(pt.builderDetails.when)
    expect(after.textContent).not.toContain(pt.builderDetails.change)
    expect(within(after).getByText(en.tools.sandbox)).toBeDefined()
    expect(screen.getByRole('button', { name: /^Reviewer/ })).toBeDefined()
    expect(screen.queryByText('Construtor')).toBeNull()
    // The prompts are what the agent is told, and stay as the server sent them.
    expect(within(after).getByRole('region', { name: 'Primeira tentativa' })).toBeDefined()
    // Only the text is looked up again: the catalog is not asked for a second time.
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/panel/agents'))).toHaveLength(
      1,
    )

    fireEvent.change(screen.getByLabelText(DICTIONARIES.en.agents.searchLabel), {
      target: { value: 'builder' },
    })
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^Chat assistant/ })).toBeNull(),
    )
    expect(screen.getByRole('article', { name: en.agents.builder.name })).toBeDefined()
  })

  it('says so when nothing matches', async () => {
    show()
    await screen.findByRole('article', { name: 'Construtor' })
    fireEvent.change(screen.getByLabelText(ptBR.agents.searchLabel), {
      target: { value: 'zzzz' },
    })
    expect((await screen.findByRole('status')).textContent).toContain('Nenhum agente tem “zzzz”')
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('says it could not load them, and why', async () => {
    show(
      '/agents',
      new Response(JSON.stringify({ error: 'boom', message: 'o servidor caiu' }), { status: 500 }),
    )
    expect(await screen.findByText('Não consegui carregar os agentes')).toBeDefined()
  })
})

describe('the model a role runs on when none is chosen', () => {
  const security = entry({
    id: 'security',
    group: 'factory',
    name: 'Revisor de segurança',
    runsIn: 'sandbox',
    engine: { value: 'codex · modelo padrão · esforço fixo', change: 'x' },
  })
  const agentsView = { ...view, agents: [security] }

  function showWith(models: unknown) {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: string) =>
          new Response(JSON.stringify(url.endsWith('/models') ? { models } : agentsView)),
      ),
    )
    render(
      <MemoryRouter initialEntries={['/agents?agent=security']}>
        <Page />
      </MemoryRouter>,
    )
  }

  it('names the model the role last reported, and the fixed effort of the model', async () => {
    showWith({ security: { codex: 'gpt-6-luna', 'claude-code': 'claude-sonnet-5-5' } })
    expect(await screen.findByText(/Último modelo informado.*gpt-6-luna/)).toBeDefined()
    expect(
      screen.getByText(`codex · gpt-6.1-sol · ${ptBR.engine.summaryEffort('high')}`),
    ).toBeDefined()
    expect(
      within(screen.getByLabelText(ptBR.engine.modelOf(ptBR.engine.roleName.security))).getByRole(
        'option',
        { name: ptBR.engine.automaticModel('gpt-6.1-sol'), selected: true },
      ),
    ).toBeDefined()
  })

  it('says the model is not known yet when the agent of the role never reported one', async () => {
    showWith({ security: { 'claude-code': 'claude-sonnet-5-5' } })
    expect(await screen.findByText(/Último modelo informado.*desconhecido/)).toBeDefined()
    expect(screen.queryByText(/claude-sonnet-5-5/)).toBeNull()
    expect(
      screen.getByRole('option', {
        name: ptBR.engine.automaticModel('gpt-6.1-sol'),
        selected: true,
      }),
    ).toBeDefined()
  })

  it('shows the resolved security model and effort even when the last report differs', async () => {
    showWith({ security: { codex: 'old-model' } })
    await screen.findByText(`codex · gpt-6.1-sol · ${ptBR.engine.summaryEffort('high')}`)
    expect(
      screen.getByRole('option', { name: ptBR.engine.automaticModel('gpt-6.1-sol') }),
    ).toBeDefined()
  })

  it('shows the resolved security model before the first pass', async () => {
    showWith({})
    await screen.findByText(`codex · gpt-6.1-sol · ${ptBR.engine.summaryEffort('high')}`)
  })
})

describe('the lens on the agents page (#701)', () => {
  it('is listed with the agents that run in a sandbox, and its choice follows the reviewer', async () => {
    const lens = entry({
      id: 'lens',
      group: 'factory',
      name: 'Lente',
      runsIn: 'sandbox',
      engine: { value: 'claude-code · modelo padrão', change: 'x' },
    })
    const agentsView = {
      ...view,
      settings: {
        ...view.settings,
        effective: { ...view.settings.effective, reviewer: 'claude-code', lens: 'claude-code' },
      },
      agents: [lens],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: string) =>
          new Response(JSON.stringify(url.endsWith('/models') ? { models: {} } : agentsView)),
      ),
    )
    render(
      <MemoryRouter initialEntries={['/agents?agent=lens']}>
        <Page />
      </MemoryRouter>,
    )
    const box = await screen.findByLabelText(ptBR.engine.roleLabel.lens)
    expect(
      within(box).getByRole('option', { name: ptBR.engine.sameAsReviewer('claude-code') }),
    ).toBeDefined()
    expect(screen.getAllByText(ptBR.agentGroups.factory.title).length).toBeGreaterThan(0)
  })
})
