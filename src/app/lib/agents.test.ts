import { describe, expect, it } from 'vitest'

import type { AgentEntry } from '../../shared/panel'

import { agentCatalog } from '../../server/factory/agent-catalog'

import { filterAgents, localizeAgents, markCount, pieces } from './agents'
import { DICTIONARIES } from './copy'

const agent = (over: Partial<AgentEntry>): AgentEntry => ({
  id: 'a',
  group: 'panel',
  name: 'Assistente',
  role: 'Ajuda',
  runsIn: 'server',
  engine: { value: 'openrouter/x/y', change: 'X' },
  when: '',
  tools: [],
  prompts: [{ id: 'p', title: 'Instruções', when: '', text: 'Be brief.', template: false }],
  shared: [],
  source: [],
  ...over,
})

describe('filterAgents', () => {
  const agents = [
    agent({
      id: 'builder',
      name: 'Construtor',
      prompts: [
        { id: 'p', title: 'Primeira', when: '', text: 'Implement this issue', template: true },
      ],
    }),
    agent({
      id: 'reviewer',
      name: 'Revisor',
      role: 'Lê a mudança',
      tools: [{ name: 'list_tasks', description: '', effect: 'reads' }],
    }),
    agent({
      id: 'chat',
      name: 'Assistente do chat',
      engine: { value: 'gemini-2.5-flash', change: 'X' },
    }),
  ]

  it('keeps all of them when nothing is typed, or only spaces', () => {
    expect(filterAgents(agents, '')).toHaveLength(3)
    expect(filterAgents(agents, '   ')).toHaveLength(3)
  })

  it('looks in the name, the role, the model, the tools and every word of the prompts', () => {
    expect(filterAgents(agents, 'construtor').map((a) => a.id)).toEqual(['builder'])
    expect(filterAgents(agents, 'mudança').map((a) => a.id)).toEqual(['reviewer'])
    expect(filterAgents(agents, 'gemini').map((a) => a.id)).toEqual(['chat'])
    expect(filterAgents(agents, 'list_tasks').map((a) => a.id)).toEqual(['reviewer'])
    expect(filterAgents(agents, 'implement this').map((a) => a.id)).toEqual(['builder'])
    expect(filterAgents(agents, 'primeira').map((a) => a.id)).toEqual(['builder'])
  })

  it('ignores accents and capitals, in what is typed and in what is searched', () => {
    expect(filterAgents(agents, 'LE A MUDANCA').map((a) => a.id)).toEqual(['reviewer'])
    expect(filterAgents(agents, 'lê a mudança').map((a) => a.id)).toEqual(['reviewer'])
    expect(filterAgents(agents, 'ASSISTENTE').length).toBeGreaterThan(0)
  })

  it('finds nothing for what no agent says', () => {
    expect(filterAgents(agents, 'zzzz')).toEqual([])
  })
})

describe('pieces', () => {
  const kinds = (text: string, query = '') => pieces(text, query).map((p) => `${p.kind}:${p.text}`)

  it('marks the places a task fills in, and leaves the rest plain', () => {
    expect(kinds('on ‹branch› now')).toEqual(['plain:on ', 'mark:‹branch›', 'plain: now'])
    expect(kinds('‹a›‹b›')).toEqual(['mark:‹a›', 'mark:‹b›'])
    expect(kinds('plain only')).toEqual(['plain:plain only'])
    expect(kinds('')).toEqual([])
  })

  it('marks what a search matched, without accents or capitals, keeping the original letters', () => {
    expect(kinds('A mudança e outra MUDANCA', 'mudanca')).toEqual([
      'plain:A ',
      'hit:mudança',
      'plain: e outra ',
      'hit:MUDANCA',
    ])
    expect(kinds('abc', 'zz')).toEqual(['plain:abc'])
    expect(kinds('abc', '  ')).toEqual(['plain:abc'])
  })

  it('does not search inside a mark, so a mark and a match never overlap', () => {
    expect(kinds('‹branch› and branch', 'branch')).toEqual([
      'mark:‹branch›',
      'plain: and ',
      'hit:branch',
    ])
  })

  it('reassembles into exactly the text it was given', () => {
    const text = 'You are on ‹repo›, and the repo is Ünïcode. ‹x›'
    for (const query of ['', 'repo', 'ünï', 'zzz']) {
      expect(
        pieces(text, query)
          .map((p) => p.text)
          .join(''),
      ).toBe(text)
    }
  })
})

describe('markCount', () => {
  it('counts the places a task fills in', () => {
    expect(markCount('‹a› and ‹b› and ‹a›')).toBe(3)
    expect(markCount('none')).toBe(0)
  })
})

describe('localizeAgents (#1095)', () => {
  const server = [
    agent({
      id: 'builder',
      group: 'factory',
      name: 'Construtor',
      role: 'Escreve o código',
      tools: [{ name: 'sandbox', description: 'Roda comandos', effect: 'sandbox' }],
    }),
    agent({
      id: 'reviewer',
      tools: [{ name: 'sandbox', description: 'Pode ler', effect: 'sandbox' }],
    }),
    agent({ id: 'guide-board', name: 'Guia do Quadro', role: 'Especialista' }),
    agent({
      id: 'someday',
      name: 'Novo',
      role: 'Ainda sem cópia',
      tools: [{ name: 'new_tool', description: 'Faz algo', effect: 'asks' }],
    }),
  ]
  const names = DICTIONARIES.en.guides.names

  it('names each agent, says what it does and describes its tools in the language of the panel', () => {
    const [builder, reviewer, guide] = localizeAgents(server, DICTIONARIES.en.agents.catalog, names)
    expect(builder.name).toBe('Builder')
    expect(builder.role).toBe(DICTIONARIES.en.agents.catalog.agents.builder.role)
    expect(builder.tools[0].description).toBe(DICTIONARIES.en.agents.catalog.tools.sandbox)
    expect(reviewer.tools[0].description).toBe(
      DICTIONARIES.en.agents.catalog.toolsOf.reviewer.sandbox,
    )
    expect(guide.name).toBe('Guide of Engineering')
    expect(guide.role).toBe(DICTIONARIES.en.agents.catalog.guideRole)
  })

  it('keeps the prompts, the model and all fields outside the translated copy', () => {
    const [builder] = localizeAgents(server, DICTIONARIES.en.agents.catalog, names)
    const { builderDetails, tools } = DICTIONARIES.en.agents.catalog
    expect(builder).toEqual({
      ...server[0],
      name: 'Builder',
      role: DICTIONARIES.en.agents.catalog.agents.builder.role,
      when: builderDetails.when,
      engine: { ...server[0].engine, change: builderDetails.change },
      tools: [{ name: 'sandbox', description: tools.sandbox, effect: 'sandbox' }],
    })
  })

  it('keeps the words of the server for an agent or a tool it has no copy of', () => {
    const someday = localizeAgents(server, DICTIONARIES.en.agents.catalog, names)[3]
    expect([someday.name, someday.role, someday.tools[0].description]).toEqual([
      'Novo',
      'Ainda sem cópia',
      'Faz algo',
    ])
  })

  it('finds an agent by the name it has in the language of the panel', () => {
    const shown = filterAgents(
      localizeAgents(server, DICTIONARIES.en.agents.catalog, names),
      'guide of engineering',
    )
    expect(shown.map((a) => a.id)).toEqual(['guide-board'])
  })

  describe.each(['en', 'pt-BR'] as const)('the real catalog in %s', (language) => {
    const catalog = agentCatalog({}, () => 'context').agents
    const copy = DICTIONARIES[language].agents.catalog
    const localized = localizeAgents(catalog, copy, DICTIONARIES[language].guides.names)

    it('translates only the Builder timing and model guidance among agent details', () => {
      for (const [index, agent] of catalog.entries()) {
        const { when, engine } = localized[index]
        if (agent.id === 'builder' && language === 'en') {
          expect(when).toContain('When an issue with the factory label becomes a task')
          expect(engine.change).toContain('on the Agents page')
          expect(engine.change).toContain('harness:<name>')
        } else {
          expect(when).toBe(agent.when)
          expect(engine.change).toBe(agent.engine.change)
        }
      }
    })

    it('has a name and a role of its own for every agent', () => {
      for (const [index, agent] of catalog.entries()) {
        const guide = agent.id.startsWith('guide-')
        expect(guide || agent.id in copy.agents, agent.id).toBe(true)
        const names = DICTIONARIES[language].guides.names as Record<string, string>
        if (guide) expect(localized[index].name, agent.id).toBe(names[agent.id.slice(6)])
      }
    })

    it('has a description of its own for every tool of every agent', () => {
      for (const agent of catalog)
        for (const tool of agent.tools)
          expect(
            copy.toolsOf[agent.id]?.[tool.name] ?? copy.tools[tool.name],
            `${agent.id}/${tool.name}`,
          ).toBeTruthy()
    })
  })

  it('says the same tools in English and in Portuguese', () => {
    expect(Object.keys(DICTIONARIES.en.agents.catalog.tools).sort()).toEqual(
      Object.keys(DICTIONARIES['pt-BR'].agents.catalog.tools).sort(),
    )
    expect(Object.keys(DICTIONARIES.en.agents.catalog.agents).sort()).toEqual(
      Object.keys(DICTIONARIES['pt-BR'].agents.catalog.agents).sort(),
    )
  })

  it('leaves no Portuguese name or role in English', () => {
    const catalog = agentCatalog({}, () => 'context').agents
    const english = localizeAgents(
      catalog,
      DICTIONARIES.en.agents.catalog,
      DICTIONARIES.en.guides.names,
    )
    for (const agent of english) {
      expect(agent.name).not.toMatch(/Construtor|Revisor|Assistente|Guia /)
      expect(agent.role).not.toMatch(/ não | uma | você /)
      for (const tool of agent.tools) expect(tool.description).not.toMatch(/ não | uma | você /)
    }
  })
})
