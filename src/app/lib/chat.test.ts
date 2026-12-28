import { describe, expect, it } from 'vitest'

import type { ChatMessageView, ChatSummary } from '../../shared/panel'

import {
  describeApproval as describe_,
  displayed,
  groupChats as group,
  hasReply,
  openedIssue,
  NEW_MESSAGE,
  promptWith,
  textOf,
} from './chat'
import { ptBR } from './copy/pt-BR'

// The words under test are those of the Portuguese dictionary.
const describeApproval = (tool: string | undefined, input: unknown, repo?: RepositoryView) =>
  describe_(tool, input, repo, ptBR.approvals)
const groupChats = (chats: ChatSummary[], filter = '') => group(chats, filter, 'novo chat')
import type { RepositoryView } from '../../shared/panel'

const say = (role: ChatMessageView['role'], text: string): ChatMessageView => ({
  id: text,
  role,
  parts: [{ type: 'text', text }],
})

const summary = (id: string, title: string, pinned = false): ChatSummary => ({
  id,
  title,
  pinned,
  model: 'openrouter',
  updatedAt: '2026-11-05T10:00:00Z',
})

describe('the latest chat outcome', () => {
  const request = say('user', 'Open an issue')
  const tool = (name: string, state: string): ChatMessageView => ({
    id: 'a',
    role: 'assistant',
    parts: [{ type: `tool-${name}`, state }],
  })

  it('ignores previous answers, whitespace, lookups and failed actions', () => {
    expect(
      hasReply([
        say('assistant', 'Previous reply'),
        request,
        say('assistant', '  '),
        tool('factory_status', 'output-available'),
        tool('start_job', 'output-error'),
      ]),
    ).toBe(false)
  })

  it('recognizes prose, completed changes and refused approvals', () => {
    expect(hasReply([request, say('assistant', 'Done')])).toBe(true)
    expect(hasReply([request, tool('start_job', 'output-available')])).toBe(true)
    expect(hasReply([request, tool('start_job', 'output-denied')])).toBe(true)
    expect(hasReply([request, tool('create_issue', 'output-available')])).toBe(true)
    expect(hasReply([request, tool('create_issue', 'output-denied')])).toBe(true)
    expect(hasReply([request, tool('create_issue', 'output-error')])).toBe(false)
  })

  it('keeps a panel issue reference as an answer without sending it back as prose', () => {
    const message = tool('issue_detail', 'output-available')
    message.parts[0].output = 'Panel will load owner/repo#60'
    expect(hasReply([request, message])).toBe(true)
    expect(promptWith([message], 'next')).toBe('next')
    message.parts[0].output = 'Panel will load owner/repo#60 extra text'
    expect(hasReply([request, message])).toBe(false)
  })

  it('only extracts an issue from a successful start_job confirmation', () => {
    const url = 'https://github.com/org/repo.test/issues/42'
    const part = {
      type: 'tool-start_job',
      state: 'output-available',
      output: `Opened ${url} and started the factory on it.`,
    }
    expect(openedIssue(part)).toBe(url)
    expect(openedIssue({ ...part, type: 'tool-list_tasks' })).toBeUndefined()
    expect(openedIssue({ ...part, state: 'output-denied' })).toBeUndefined()
    expect(
      openedIssue({ ...part, output: part.output.replace('github.com', 'github.com.example') }),
    ).toBeUndefined()
    expect(openedIssue({ ...part, output: { url } })).toBeUndefined()
  })

  it('extracts the issue create_issue opened, only from its own confirmation', () => {
    const url = 'https://github.com/org/repo/issues/7'
    const part = {
      type: 'tool-create_issue',
      state: 'output-available',
      output: `Opened ${url} without the factory label.`,
    }
    expect(openedIssue(part)).toBe(url)
    expect(openedIssue({ ...part, state: 'output-error' })).toBeUndefined()
    expect(openedIssue({ ...part, state: 'output-denied' })).toBeUndefined()
    expect(
      openedIssue({ ...part, output: `Opened ${url} and started the factory on it.` }),
    ).toBeUndefined()
    expect(
      openedIssue({ ...part, output: `Opened ${url}/x without the factory label.` }),
    ).toBeUndefined()
  })
})

describe('textOf', () => {
  it('joins the text parts and ignores the rest', () => {
    expect(
      textOf({
        parts: [{ type: 'text', text: 'a' }, { type: 'tool-x' }, { type: 'text', text: 'b' }],
      }),
    ).toBe('ab')
    expect(textOf({ parts: [{ type: 'text', text: 5 }] })).toBe('')
  })
})

describe('promptWith', () => {
  it('is just the text when nothing was said before', () => {
    expect(promptWith([], 'oi')).toBe('oi')
    expect(promptWith([say('system', 'x'), say('user', '   ')], 'oi')).toBe('oi')
  })

  it('puts the conversation first, oldest first, then marks the new message', () => {
    const prompt = promptWith([say('user', 'um'), say('assistant', 'dois')], 'três')
    expect(prompt).toBe(
      `Conversa até aqui, a mais antiga primeiro:\n[dono]: um\n[assistente]: dois\n\n${NEW_MESSAGE}três`,
    )
  })

  it('keeps only the last twenty messages, and the first part of a long one', () => {
    const history = Array.from({ length: 25 }, (_, i) => say('user', `m${i}`))
    const prompt = promptWith(history, 'fim')
    expect(prompt).not.toContain('[dono]: m4\n')
    expect(prompt).toContain('[dono]: m5\n')
    const long = promptWith([say('user', 'x'.repeat(3000))], 'fim')
    expect(long).toContain(`[dono]: ${'x'.repeat(1500)}\n`)
    expect(long).not.toContain('x'.repeat(1501))
  })
})

describe('displayed', () => {
  it('shows a user message without the history that rode along with it', () => {
    const sent = say('user', promptWith([say('user', 'um')], 'três'))
    expect(textOf(displayed(sent))).toBe('três')
  })

  it('leaves alone an answer, a message with no marker, and a part that is not text', () => {
    const answer = say('assistant', `${NEW_MESSAGE}x`)
    expect(displayed(answer)).toBe(answer)
    expect(textOf(displayed(say('user', 'simples')))).toBe('simples')
    const tool = { id: 't', role: 'user', parts: [{ type: 'file' }, { type: 'text', text: 5 }] }
    expect(displayed(tool).parts).toEqual(tool.parts)
  })
})

describe('groupChats', () => {
  const chats = [summary('1', 'Backlog', true), summary('2', 'Tarefa 49'), summary('3', '')]

  it('splits the pinned from the rest, keeping the order', () => {
    const { pinned, recent } = groupChats(chats)
    expect(pinned.map((c) => c.id)).toEqual(['1'])
    expect(recent.map((c) => c.id)).toEqual(['2', '3'])
  })

  it('filters by title, with no case, and counts an untitled chat as "novo chat"', () => {
    expect(groupChats(chats, ' TAREFA ').recent.map((c) => c.id)).toEqual(['2'])
    expect(groupChats(chats, 'novo').recent.map((c) => c.id)).toEqual(['3'])
    expect(groupChats(chats, 'zzz')).toEqual({ pinned: [], recent: [] })
  })
})

describe('describeApproval', () => {
  it('shows the existing issue and the complete reply in both languages', () => {
    const answer = 'Welcome, curious builders!\n' + 'x'.repeat(1000)
    const input = { repository: 'owner/repo', issueNumber: 77, answer }
    const english = describe_('answer_issue', input)
    const portuguese = describeApproval('answer_issue', input)
    expect(english.title).toBe('Reply to the existing issue')
    expect(portuguese.title).toBe('Responder à issue existente')
    for (const card of [english, portuguese]) {
      expect(card.request).toContain('owner/repo#77')
      expect(card.request).toContain(answer)
    }
  })

  it('shows the issue and entire proposed answer in both languages', () => {
    const input = {
      repository: 'owner/repo',
      issueNumber: 88,
      questionId: 3,
      answer: 'Hello!\n' + 'x'.repeat(3900),
    }
    for (const card of [
      describe_('answer_question', input),
      describeApproval('answer_question', input),
    ]) {
      expect(card.request).toContain('owner/repo#88')
      expect(card.request).toContain(input.answer)
    }
  })

  it('names the existing issue and the factory label in both languages', () => {
    const input = { repository: 'owner/repo', issueNumber: 14 }
    for (const card of [describe_('start_issue', input), describeApproval('start_issue', input)]) {
      expect(card.request).toContain('owner/repo#14')
      expect(card.request).toContain('factory')
    }
  })

  it('says in words what each acting tool is about to do', () => {
    expect(describeApproval('retry_task', { id: 49 })).toMatchObject({
      title: 'Repetir uma tarefa',
      request: expect.stringContaining('tarefa 49'),
    })
    expect(describeApproval('request_changes', { id: 7, note: 'troque X' }).request).toContain(
      'troque X',
    )
    expect(describeApproval('request_changes', { id: 7 }).request).toContain('tarefa 7')
    const job = describeApproval('start_job', {
      repository: 'o/r',
      title: 'T',
      body: 'b'.repeat(900),
    })
    expect(job.request).toContain('o/r: T')
    expect(job.request.length).toBeLessThan(700)
    const issue = describeApproval('create_issue', {
      repository: 'o/r',
      title: 'Saudação',
      body: 'Adicionar hello.txt\n\nDone when:\n- o arquivo existe',
    })
    expect(issue.title).toBe(ptBR.approvals.createIssue.title)
    expect(issue.request).toContain('o/r')
    expect(issue.request).toContain('Saudação')
    expect(issue.request).toContain('Done when:')
    expect(issue.request).toContain('sem o rótulo factory')
  })

  it('shows the raw input for a tool it does not know, and copes with no input', () => {
    expect(describeApproval('other', { a: 1 })).toEqual({
      title: 'other',
      request: '{\n  "a": 1\n}',
    })
    expect(describeApproval(undefined, undefined).title).toBe('Ação')
    expect(describeApproval('retry_task', null).request).toContain('undefined')
  })
})

describe('promptWith a preface', () => {
  it('always sets the preface apart from the new message, even with no history, and the owner never sees it', () => {
    const prompt = promptWith([], 'oi', 'Onde o dono está: Quadro')
    expect(prompt).toBe(`Onde o dono está: Quadro\n\n${NEW_MESSAGE}oi`)
    expect(textOf(displayed({ role: 'user', parts: [{ type: 'text', text: prompt }] }))).toBe('oi')
  })

  it('puts it before the conversation so far', () => {
    const prompt = promptWith([say('user', 'um')], 'dois', 'ONDE')
    expect(prompt.indexOf('ONDE')).toBeLessThan(prompt.indexOf('[dono]: um'))
    expect(prompt.endsWith(`${NEW_MESSAGE}dois`)).toBe(true)
  })
})

describe('describeApproval for the choice of agent', () => {
  it('says which role gets which agent, and that it applies to the next runs', () => {
    const out = describeApproval('update_agent_settings', {
      builder: 'claude-code',
      reviewer: 'codex',
    })
    expect(out.title).toBe('Trocar o agente de código')
    expect(out.request).toContain('- Construtor: claude-code')
    expect(out.request).toContain('- Revisor: codex')
    expect(out.request).not.toContain('Planejador')
    expect(out.request).toContain('próximas execuções, sem reiniciar')
  })

  it("says which model and effort each role gets, and that null is the agent's own default", () => {
    const out = describeApproval('update_agent_settings', {
      models: { builder: 'gpt-6.1-sol', reviewer: null },
      efforts: { builder: 'high' },
    })
    expect(out.request).toContain('- Construtor, modelo: gpt-6.1-sol')
    expect(out.request).toContain('- Revisor, modelo: o padrão do agente')
    expect(out.request).toContain('- Construtor, esforço: high')
    expect(out.request).not.toContain('Planejador')
    expect(
      describeApproval('update_agent_settings', { models: {}, efforts: { planner: undefined } })
        .request,
    ).toContain('- nada muda')
  })

  it("says that a null goes back to the builder's agent, and that an empty change changes nothing", () => {
    expect(describeApproval('update_agent_settings', { planner: null }).request).toContain(
      '- Planejador: volta ao padrão (o mesmo agente do Construtor)',
    )
    expect(describeApproval('update_agent_settings', {}).request).toContain('- nada muda')
    expect(describeApproval('update_agent_settings', { builder: undefined }).request).toContain(
      '- nada muda',
    )
  })
})

describe('describeApproval for the guides', () => {
  it('says in words what each change would do', () => {
    expect(describeApproval('approve_task', { id: 4 }).request).toContain(
      'vai então para o branch de integração',
    )
    expect(describeApproval('create_plan', { repository: 'o/r', goal: 'g' }).request).toContain(
      'Nenhuma issue é criada ainda',
    )
    expect(describeApproval('create_plan_issues', { planId: 2, start: true }).request).toContain(
      'já começar',
    )
    expect(describeApproval('create_plan_issues', { planId: 2, start: false }).request).toContain(
      'esperando',
    )
    expect(
      describeApproval('resolve_finding', { id: 1, action: 'delete_snapshot' }).request,
    ).toContain('snapshot')
    expect(describeApproval('resolve_finding', { id: 1, action: 'new_thing' }).request).toContain(
      'new_thing',
    )
    expect(describeApproval('acknowledge_watch', { id: 3 }).title).toBe('Marcar como visto')
  })

  it('shows what a save changes, before and after when the repository is known, and says when nothing does', () => {
    const repo = { releaseBranch: 'main' } as RepositoryView
    const change = describeApproval(
      'update_repository',
      { repository: 'o/r', releaseBranch: 'release' },
      repo,
    )
    expect(change.request).toBe('Em o/r:\n- Branch de release: main → release')
    expect(
      describeApproval('update_repository', { repository: 'o/r', releaseBranch: 'main' }, repo)
        .request,
    ).toContain('nada muda')
    expect(
      describeApproval('update_repository', { repository: 'o/r', releaseBranch: 'x' }).request,
    ).toContain('Branch de release: x')
  })
})

describe('describeApproval in the language of the dictionary given', () => {
  it('speaks the language it is given, and English by default', async () => {
    const { en } = await import('./copy/en')
    expect(describe_('retry_task', { id: 4 }, undefined, en.approvals).title).toBe(
      en.approvals.retryTask.title,
    )
    expect(describe_('retry_task', { id: 4 }).title).toBe(en.approvals.retryTask.title)
    expect(describe_('retry_task', { id: 4 }, undefined, ptBR.approvals).title).toBe(
      ptBR.approvals.retryTask.title,
    )
    expect(describe_(undefined, undefined, undefined, ptBR.approvals).title).toBe(
      ptBR.approvals.fallbackTitle,
    )
  })
})
