import { describe, expect, it } from 'vitest'

import { GUIDE_IDS } from '../../shared/guides'
import { PERSONAS } from '../../shared/personas'
import { SANDBOX_KNOWLEDGE_DIR } from '../knowledge/format'
import { ASSISTANT_KNOWLEDGE_NOTE } from '../knowledge/prompt'

import { ACTING_TOOLS, CHAT_TOOLS } from './chat-agent'

import { agentCatalog } from './agent-catalog'
import { buildPrompt } from './harness'
import { planPrompt } from './plan'
import { reviewPrompt } from './review'

const read = () => 'CONTEXT OF THE FACTORY'
const KNOWLEDGE = ['knowledge_search', 'knowledge_read']
const catalog = (env: NodeJS.ProcessEnv = {}) => agentCatalog(env, read)
const agent = (id: string, env: NodeJS.ProcessEnv = {}) =>
  catalog(env).agents.find((a) => a.id === id)!

describe('the catalog of agents', () => {
  it('gives the agents that build a persona', () => {
    for (const id of ['builder', 'reviewer', 'planner'] as const) {
      expect(agent(id).persona).toEqual(PERSONAS[id])
    }
  })

  it('lists the ones that build first and the ones that talk to the owner after, each once', () => {
    const { agents } = catalog()
    expect(agents.map((a) => a.id)).toEqual([
      'builder',
      'reviewer',
      'merger',
      'security',
      'lens',
      'planner',
      'chat',
      ...GUIDE_IDS.map((id) => `guide-${id}`),
      'assist',
      'assist-setup',
    ])
    expect(new Set(agents.map((a) => a.id)).size).toBe(agents.length)
    expect(agents.filter((a) => a.group === 'factory').map((a) => a.runsIn)).toEqual([
      'sandbox',
      'sandbox',
      'sandbox',
      'sandbox',
      'sandbox',
      'sandbox',
    ])
    expect(agents.filter((a) => a.group === 'panel').every((a) => a.runsIn === 'server')).toBe(true)
  })

  it('shows the prompts the code builds, with marks where the data of a task goes', () => {
    const builder = agent('builder')
    expect(builder.prompts.map((p) => p.id)).toEqual([
      'build',
      'build-silent',
      'build-feedback',
      'rework',
      'answer',
    ])
    const first = builder.prompts[0].text
    expect(first).toBe(
      buildPrompt({
        repo: '‹repositório›',
        issueNumber: 0,
        title: '‹título da issue›',
        body: '‹texto da issue›',
        branch: '‹branch›',
        knowledgeDir: SANDBOX_KNOWLEDGE_DIR,
      }).replaceAll('#0)', '#‹número›)'),
    )
    expect(first).toContain('(#‹número›)')
    expect(first).not.toContain('#0')
    expect(builder.prompts.every((p) => p.template)).toBe(true)
    expect(agent('reviewer').prompts[0].text).toBe(
      reviewPrompt({
        repo: '‹repositório›',
        issueNumber: 0,
        title: '‹título da issue›',
        body: '‹texto da issue›',
        branch: '‹branch›',
        baseSha: '‹commit base›',
        knowledgeDir: SANDBOX_KNOWLEDGE_DIR,
      }).replaceAll('#0)', '#‹número›)'),
    )
    expect(agent('planner').prompts[0].text).toBe(
      planPrompt({
        repo: '‹repositório›',
        goal: '‹o objetivo que você escreveu›',
        knowledgeDir: SANDBOX_KNOWLEDGE_DIR,
      }),
    )
  })

  it('tells the variants of the builder prompt apart by what really differs', () => {
    const [first, silent, feedback, rework, answer] = agent('builder').prompts.map((p) => p.text)
    expect(first).toContain('QUESTION:')
    expect(silent).not.toContain('QUESTION:')
    expect(silent).toContain('do not ask one')
    expect(feedback).toContain('‹o pedido da pessoa›')
    expect(rework).toContain('‹comando do check›')
    expect(rework).toContain('‹arquivo›')
    expect(answer).toContain('‹a resposta›')
  })

  it('gives a panel agent its instructions whole, and has no marks in them', () => {
    for (const a of catalog().agents.filter((x) => x.group === 'panel')) {
      expect(a.prompts).toHaveLength(1)
      expect(a.prompts[0].template, a.id).toBe(false)
      expect(a.prompts[0].text.length, a.id).toBeGreaterThan(200)
    }
    expect(agent('guide-board').prompts[0].text).toContain('How you speak')
    expect(agent('guide-board').prompts[0].text).toContain('Board')
    expect(agent('guide-health').prompts[0].text).not.toContain('"New plan"')
  })

  it('says which tools only read and which ask the owner, the same ones the agents are held to', () => {
    const chat = agent('chat')
    expect(chat.tools.map((t) => t.name)).toEqual([...CHAT_TOOLS, ...KNOWLEDGE])
    expect(chat.tools.filter((t) => t.effect === 'asks').map((t) => t.name)).toEqual(ACTING_TOOLS)
    expect(chat.tools.every((t) => t.description.length > 10)).toBe(true)
    expect(agent('guide-setup').tools.map((t) => t.effect)).toEqual([
      'reads',
      'reads',
      'reads',
      'reads',
      'reads',
    ])
    expect(agent('guide-agents').tools.map((t) => [t.name, t.effect])).toEqual([
      ['list_agents', 'reads'],
      ['agent_prompt', 'reads'],
      ['update_agent_settings', 'asks'],
      ['history_search', 'reads'],
      ['history_read', 'reads'],
      ['knowledge_search', 'reads'],
      ['knowledge_read', 'reads'],
    ])
    expect(agent('assist-setup').tools.map((t) => t.name)).toEqual([
      'propose',
      'repo_files',
      'repo_file',
      ...KNOWLEDGE,
    ])
    expect(agent('assist').tools.map((t) => t.name)).toEqual(['propose', ...KNOWLEDGE])
  })

  it('says the agents that build act only inside the sandbox, and read the knowledge base there', () => {
    for (const id of ['builder', 'reviewer', 'merger', 'planner']) {
      expect(agent(id).tools.map((t) => [t.name, t.effect])).toEqual([
        ['sandbox', 'sandbox'],
        ['knowledge', 'reads'],
      ])
    }
  })

  it('lists the merger with its prompt, which names the files in conflict and both sides', () => {
    const merger = agent('merger')
    expect(merger.prompts[0].text).toContain('‹arquivo em conflito›')
    expect(merger.prompts[0].text).toContain('git add')
    expect(agent('merger', { FACTORY_MERGER: 'codex' }).engine.value).toContain('codex')
  })

  it('does not call the security effort the highest of the model, since a ceiling holds it', () => {
    const value = agent('security').engine.value
    expect(value).toBe(
      'claude-code · sonnet · esforço fixo (o mesmo agente do construtor, numa sessão nova)',
    )
    expect(value).not.toContain('máximo')
    expect(
      agent('security', {
        FACTORY_HARNESS: 'codex',
        FACTORY_MODEL_SECURITY: 'claude-code:sonnet',
        FACTORY_MODEL_REVIEWER: 'codex:gpt-6.1-sol',
      }).engine.value,
    ).toContain('codex · gpt-6.1-sol')
  })

  it.each(['merger', 'planner', 'reviewer', 'lens'])(
    'reports the model and effort of the harness reused by %s',
    (role) => {
      const env = {
        FACTORY_CODEX_AUTH: 'api-key',
        FACTORY_MODEL_BUILDER: 'claude-code:sonnet',
        FACTORY_EFFORT_BUILDER: 'claude-code:medium',
        FACTORY_MODEL_PLANNER: 'claude-code:opus',
        FACTORY_MODEL_MERGER: 'claude-code:opus',
        FACTORY_MODEL_REVIEWER: 'claude-code:opus',
        FACTORY_EFFORT_REVIEWER: 'claude-code:high',
      }
      expect(agent(role, env).engine.value).toContain('claude-code · sonnet · esforço medium')
      expect(
        agent('lens', { ...env, FACTORY_EFFORT_LENS: 'claude-code:low' }).engine.value,
      ).toContain('claude-code · opus · esforço low')
    },
  )

  it('reports the model and the coding agent as they are configured now', () => {
    expect(agent('builder').engine.value).toBe('claude-code · modelo padrão')
    expect(agent('builder', { FACTORY_HARNESS: 'codex' }).engine.value).toBe(
      'codex · modelo padrão',
    )
    expect(
      agent('builder', {
        FACTORY_HARNESS: 'codex',
        FACTORY_MODEL_BUILDER: 'codex:gpt-6.1-sol',
        FACTORY_EFFORT_BUILDER: 'codex:high',
      }).engine.value,
    ).toBe('codex · gpt-6.1-sol · esforço high')
    // A model chosen for the other agent is not the one this agent is told to use.
    expect(agent('builder', { FACTORY_MODEL_BUILDER: 'codex:gpt-6.1-sol' }).engine.value).toBe(
      'claude-code · modelo padrão',
    )
    expect(agent('planner', { FACTORY_HARNESS: 'codex' }).engine.value).toBe(
      'codex · modelo padrão (o mesmo agente do construtor)',
    )
    expect(
      agent('planner', { FACTORY_HARNESS: 'codex', FACTORY_PLANNER: 'claude-code' }).engine.value,
    ).toBe('claude-code · modelo padrão')
    expect(
      agent('planner', { FACTORY_HARNESS: 'codex', FACTORY_MODEL_BUILDER: 'codex:gpt-6.1-sol' })
        .engine.value,
    ).toContain('gpt-6.1-sol')
    expect(
      agent('planner', { FACTORY_HARNESS: 'claude-code', FACTORY_PLANNER: 'codex' }).engine.change,
    ).toContain('label planner:<nome>')
    // Which agent reviews by default depends on the agents that can start on this machine; the choice itself is
    // covered by effectiveOf. Here: the panel always says where the default came from.
    expect(agent('reviewer').engine.value).toMatch(
      /\((o padrão: outro agente que o construtor|o mesmo agente do construtor, numa sessão nova)/,
    )
    expect(agent('reviewer', { FACTORY_REVIEWER: 'codex' }).engine.value).toBe(
      'codex · modelo padrão',
    )
    expect(agent('chat').engine.value).toContain('openrouter/anthropic/claude-haiku-5.5')
    expect(agent('chat', { FACTORY_CHAT_MODEL: 'openrouter/x/y' }).engine.value).toContain(
      'openrouter/x/y',
    )
    expect(agent('guide-board', { FACTORY_GUIDE_MODEL: 'openrouter/g/h' }).engine.value).toContain(
      'openrouter/g/h',
    )
    expect(agent('assist').engine.value).toBe('openrouter/anthropic/claude-haiku-5.5')
    expect(agent('assist-setup', { FACTORY_ASSIST_MODEL: 'openrouter/a/b' }).engine.value).toBe(
      'openrouter/a/b',
    )
    expect(agent('chat').engine.change).toContain('FACTORY_CHAT_MODEL')
  })

  it("names the lens's own agent, and says it follows the reviewer when it has none (#701)", () => {
    expect(agent('lens', { FACTORY_REVIEWER: 'codex' }).engine.value).toBe(
      'codex · modelo padrão (o mesmo agente do revisor, numa sessão nova)',
    )
    expect(
      agent('lens', {
        FACTORY_REVIEWER: 'codex',
        FACTORY_MODEL_REVIEWER: 'codex:gpt-6-luna',
        FACTORY_EFFORT_REVIEWER: 'codex:low',
      }).engine.value,
    ).toBe('codex · gpt-6-luna · esforço low (o mesmo agente do revisor, numa sessão nova)')
    expect(
      agent('lens', { FACTORY_LENS: 'claude-code', FACTORY_MODEL_LENS: 'claude-code:sonnet' })
        .engine.value,
    ).toBe('claude-code · sonnet')
    expect(agent('lens').engine.change).toContain('FACTORY_LENS')
    expect(agent('lens').prompts.map((p) => p.id)).toEqual(['lens-docs'])
    expect(agent('reviewer').prompts.map((p) => p.id)).toEqual(['review'])
  })

  it('says the model of a panel agent is changed in the environment and needs a restart, and a builder one is not', () => {
    for (const id of ['chat', 'guide-board', 'assist', 'assist-setup']) {
      expect(agent(id).engine.change, id).toContain('depois de reiniciar o painel')
    }
    for (const id of ['builder', 'reviewer', 'merger', 'planner']) {
      expect(agent(id).engine.change, id).not.toContain('FACTORY_')
      expect(agent(id).engine.change, id).toContain('Agentes')
    }
  })

  it('adds the context of the factory and of the knowledge base to every panel agent, and to no agent that builds', () => {
    const view = catalog()
    expect(view.shared.map((p) => p.id)).toEqual(['loopzero', 'knowledge'])
    expect(view.shared[0]).toMatchObject({ id: 'loopzero', text: 'CONTEXT OF THE FACTORY' })
    expect(view.shared[1].text).toBe(ASSISTANT_KNOWLEDGE_NOTE)
    for (const a of view.agents) {
      expect(a.shared, a.id).toEqual(a.group === 'panel' ? ['loopzero', 'knowledge'] : [])
    }
  })

  it('has only the knowledge context, and still lists the agents, when the file is not there', () => {
    const view = agentCatalog({}, () => {
      throw new Error('ENOENT')
    })
    expect(view.shared.map((p) => p.id)).toEqual(['knowledge'])
    expect(view.agents.length).toBeGreaterThan(10)
  })

  it('reads the real context file of the factory when it is not told another', () => {
    const view = agentCatalog({})
    expect(view.shared[0].text).toContain('What the aifactory is')
  })

  it('carries no credential: it is built from prompts and names, never from the environment values', () => {
    const view = catalog({
      OPENROUTER_API_KEY: 'sk-or-SECRET',
      GITHUB_APP_PRIVATE_KEY_PATH: '/secret/key',
      FACTORY_PANEL_TOKEN: 'tok-SECRET',
    })
    const text = JSON.stringify(view)
    for (const secret of ['sk-or-SECRET', '/secret/key', 'tok-SECRET'])
      expect(text).not.toContain(secret)
  })
})
