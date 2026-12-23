import { describe, expect, it } from 'vitest'

import type { ChatMessageView, ChatSummary } from '../../shared/panel'

import {
  describeApproval as describe_,
  displayed,
  groupChats as group,
  hasReply,
  issueDraft,
  openedIssue,
  NEW_MESSAGE,
  promptWith,
  textOf,
} from './chat'
import { en } from './copy/en'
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
      'não faz merge nem release',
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

describe('issue creation recovery', () => {
  it.each([
    'Create a small issue titled “Improve README welcome” in getloopscale/factory-sandbox.',
    'Por favor, crie uma issue pequena em getloopscale/factory-sandbox com o título "Improve README welcome".',
    'Open an issue in `getloopscale/factory-sandbox` called "Improve README welcome".',
    'Please open a GitHub issue in getloopscale/factory-sandbox titled Improve README welcome',
  ])('extracts an editable draft from %s', (request) => {
    expect(issueDraft(request)).toEqual({
      repository: 'getloopscale/factory-sandbox',
      title: 'Improve README welcome',
    })
  })

  it.each([en, ptBR])('recognizes the composer starter $composer.startIssue.text', (copy) => {
    expect(issueDraft(copy.composer.startIssue.text + 'o/repo')?.repository).toBe('o/repo')
  })

  it.each([
    'Create a new issue 404 page missing in o/repo',
    'Crie uma nova issue 500 ao fazer login em o/repo',
    'File an issue 403 when saving in o/repo',
    'Open a new issue 502 on startup in o/repo',
    'Abra uma nova issue 403 ao salvar em o/repo',
    'Create an issue 500 errors in o/repo',
    'Crie uma issue 404 erros em o/repo',
    'I want to open an issue for 500 errors in o/repo',
    'Quero abrir uma issue para 404 em o/repo',
    'Create an issue for 404 in o/repo',
    'Crie uma issue para 500 erros no repositório o/repo',
  ])('keeps numeric descriptions in %s', (request) => {
    expect(issueDraft(request)?.repository).toBe('o/repo')
  })

  it.each([
    'Open an issue 404 page missing in o/repo',
    'Open an issue 502 on startup in o/repo',
    'Abra uma issue 500 ao salvar em o/repo',
  ])('recognizes a numeric problem description in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title: '' })
  })

  it.each([
    'Fix title and body rendering',
    'Fix src/auth/login.ts',
    'Update docs/intro in other/project',
    'Fix the function called login',
    'Keep the final period.',
    '500 on GET /api/jobs',
  ])('preserves the explicit title "%s" after a destination', (title) => {
    expect(
      issueDraft(`Create an issue in o/repo titled ${title} with body: See other/project`),
    ).toEqual({ repository: 'o/repo', title })
  })

  it.each([
    'Repository: o/repo, Title: Fix login, Body: Compare in other/project',
    'Title: Fix login; Repository: o/repo; Body: Compare in other/project',
    'Repository: o/repo\nTitle: Fix login\nBody: Compare in other/project',
    'Body: See other/project\nRepository: o/repo\nTitle: Fix login',
    'Title: Fix login\nDescription: See other/project\nRepo: o/repo',
    'with body "Compare in other/project" in o/repo titled "Fix login"',
    'in o/repo with body: See the example, called "login" in other/project, title: Fix login',
  ])('reads only explicit fields from %s', (fields) => {
    expect(issueDraft('Create an issue ' + fields)).toEqual({
      repository: 'o/repo',
      title: 'Fix login',
    })
  })

  it.each([
    'Compare the button, called "Sign in" in other/project',
    'See the note "title: Fix login in other/project" in other/project',
    'Check the repository: other/project',
  ])('never treats body prose as a destination or title in %s', (body) => {
    expect(issueDraft('Create an issue with body: ' + body)).toEqual({ repository: '', title: '' })
  })

  it('keeps the entire title when the explicit repository field comes last', () => {
    expect(
      issueDraft('Create an issue\nTitle: Fix docs/intro in other/project\nRepository: o/repo'),
    ).toEqual({ repository: 'o/repo', title: 'Fix docs/intro in other/project' })
  })

  it.each([
    'Compare the dialog, titled "Sign in" in other/project',
    'Compare a tela, intitulada "Entrar" em other/project',
    'Compare the dialog, titled "Sign in" on mobile in other/project',
  ])('keeps a named object in the body out of both fields in %s', (body) => {
    for (const repository of ['', 'o/repo']) {
      const target = repository ? ' in ' + repository : ''
      expect(issueDraft('Create an issue' + target + ' with body: ' + body)).toEqual({
        repository,
        title: '',
      })
    }
  })

  it.each([
    [
      'Title: Fix title and body rendering in other/project',
      '',
      'Fix title and body rendering in other/project',
    ],
    [
      'Repository: o/repo\nTitle: Fix title and body rendering\nBody: Test the editor',
      'o/repo',
      'Fix title and body rendering',
    ],
    [
      'Title: Update docs/intro in other/project\nBody: Check the docs',
      '',
      'Update docs/intro in other/project',
    ],
    [
      'Título: Testar título e descrição em other/project\nCorpo: Ver em another/project',
      '',
      'Testar título e descrição em other/project',
    ],
    [
      'Title: Keep "this" and body: intact;\nRepository: o/repo',
      'o/repo',
      'Keep "this" and body: intact;',
    ],
    [
      'Title: "Fix title and body rendering"\nBody: Compare, titled "Sign in" in other/project',
      '',
      'Fix title and body rendering',
    ],
  ])('treats labelled lines as complete fields in %s', (fields, repository, title) => {
    expect(issueDraft('Create an issue\n' + fields)).toEqual({ repository, title })
  })

  it.each([
    'Create an issue titled A or titled B in o/repo',
    'Create an issue titled "A" or "B" in o/repo',
    'Crie uma issue intitulada A ou intitulada B em o/repo',
  ])('keeps the destination even when titles are alternatives in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title: '' })
  })

  it.each([
    ['Could you please create an issue titled "Fix login" in o/repo?', 'Fix login'],
    ['Você pode, por favor, criar uma issue em o/repo?', ''],
    ['Please, could you open an issue in o/repo titled "Fix login"?', 'Fix login'],
    ['Por favor, pode abrir uma issue em o/repo?', ''],
  ])('recognizes combined polite phrases in %s', (request, title) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title })
  })

  it('leaves an ambiguous labelled repository unselected', () => {
    expect(issueDraft('Create an issue\nRepository: o/one or o/two\nTitle: Fix login')).toEqual({
      repository: '',
      title: 'Fix login',
    })
  })

  it.each([
    'Create an issue Title: Update docs/intro in other/project',
    'Create an issue Title: Update docs/intro in other/project\nBody: Check the docs',
    'Crie uma issue Título: Update docs/intro in other/project, corpo: Testar',
  ])('preserves a leading title field in %s', (request) => {
    expect(issueDraft(request)).toEqual({
      repository: '',
      title: 'Update docs/intro in other/project',
    })
  })

  it.each([
    'Compare the dialog, with title text missing in other/project',
    'Compare the dialog; with the title text missing in other/project',
    'Compare a tela, com o título ausente em other/project',
    'Compare the dialog, with title "Login" missing in other/project',
    'Compare the dialog and with title text missing in other/project',
  ])('does not reopen fields at punctuation in body prose: %s', (body) => {
    expect(issueDraft('Create an issue with body: ' + body)).toEqual({ repository: '', title: '' })
  })

  it.each([
    'Body: ```yaml\nRepository: other/project\nTitle: Example\n```',
    'with body: ~~~yaml\nRepository: other/project\nTitle: Example\n~~~',
    'Body: Paste this config\n  Repository: other/project\n  Title: Example',
    'Body: Paste this config\n```\nRepository: other/project\nTitle: Example\n```',
    'Descrição: Cole a configuração\n~~~yaml\nRepositório: other/project\nTítulo: Example\n~~~',
    'with body: Paste this config\n```yaml\nRepository: other/project\nTitle: Example\n```',
    'Body: Paste this config\n    Repository: other/project\n    Title: Example',
    'Body: Paste this config\nExample follows\nRepository: other/project\nTitle: Example',
  ])('keeps examples inside the body opaque: %s', (body) => {
    expect(issueDraft('Create an issue in o/repo titled Fix login\n' + body)).toEqual({
      repository: 'o/repo',
      title: 'Fix login',
    })
    expect(issueDraft('Create an issue\n' + body)).toEqual({ repository: '', title: '' })
  })

  it.each([
    'Repository: o/repo, Title: Fix login, Body: Test it',
    'Title: Fix login; Repository: o/repo; Body: Test it',
    'Repository:\no/repo\nTitle:\nFix login\nBody:\nTest it',
    'Repositório:\no/repo\nTítulo:\nFix login\nCorpo:\nTestar',
    'Body: "Test it" in o/repo titled Fix login',
  ])('retains explicit fields on and after a new line: %s', (fields) => {
    expect(issueDraft('Create an issue\n' + fields)).toEqual({
      repository: 'o/repo',
      title: 'Fix login',
    })
  })

  it.each([
    'Title: Fix login, Body: Paste this config\nCompare in other/project',
    'Title: Fix login; Body: Paste this config\nExample follows\nRepository: other/project',
    'Title: Fix login\nBody: Paste this config\n    Repository: other/project',
    'Title: Fix login\nBody: Paste this config\n> Repository: other/project',
  ])('does not read body continuation lines as destinations in %s', (fields) => {
    expect(issueDraft('Create an issue\n' + fields)).toEqual({ repository: '', title: 'Fix login' })
  })

  it.each([
    'Title: Fix login with body rendering, Repository: o/repo',
    'Repository: o/repo; Title: Fix login with body rendering',
    'Title: Fix login with body rendering\nRepository: o/repo',
  ])('preserves labelled values in combined fields: %s', (fields) => {
    expect(issueDraft('Create an issue\n' + fields)).toEqual({
      repository: 'o/repo',
      title: 'Fix login with body rendering',
    })
  })

  it.each([
    'titled Fix docs in other/project\nRepository: o/repo',
    'Repository: o/repo\ntitled Fix docs in other/project',
  ])('resolves a labelled destination before interpreting a title in %s', (fields) => {
    expect(issueDraft('Create an issue ' + fields)).toEqual({
      repository: 'o/repo',
      title: 'Fix docs in other/project',
    })
  })

  it('does not consume a code fence as a missing field value', () => {
    expect(issueDraft('Create an issue\nTitle:\n```\nRepository: other/project\n```')).toEqual({
      repository: '',
      title: '',
    })
  })

  it('does not overwrite explicit fields with repeated labels after the body', () => {
    expect(
      issueDraft(
        'Create an issue in o/repo titled Fix login\nBody: Paste the following\nRepository: other/project\nTitle: Example',
      ),
    ).toEqual({ repository: 'o/repo', title: 'Fix login' })
  })

  it.each([
    'Create an issue titled Fix docs in other/project\nBody: Check links\nRepository: o/repo',
    'Create an issue titled Fix docs in other/project\nBody: Check links, Repo: o/repo',
    'Crie uma issue intitulada Fix docs in other/project\nDescrição: Testar\nRepositório: o/repo',
  ])('resolves a repository after the body before splitting the title in %s', (request) => {
    expect(issueDraft(request)).toEqual({
      repository: 'o/repo',
      title: 'Fix docs in other/project',
    })
  })

  it.each([
    'Body:\n"Copy these lines\nRepository: other/project\nTitle: Example\ninto the editor"',
    'Body: "Copy these lines\nRepository: other/project\nTitle: Example\ninto the editor"',
    'with description “Copy these lines\nRepository: other/project\nTitle: Example\ninto the editor”',
    "Body: 'Copy these lines\r\nRepo: other/project\r\nTitle: Example\r\ninto the editor'",
    'Corpo: `Copie\nRepositório: other/project\nTítulo: Example\nno editor`',
  ])('keeps multiline quoted body values opaque in %s', (body) => {
    expect(issueDraft('Create an issue\n' + body)).toEqual({ repository: '', title: '' })
    expect(
      issueDraft('Create an issue\n' + body + '\nRepository: o/repo\nTitle: Fix login'),
    ).toEqual({
      repository: 'o/repo',
      title: 'Fix login',
    })
  })

  it.each([
    'Create an issue with body "Check links" and with title Fix login in o/repo',
    'Crie uma issue com descrição "Testar" e com o título Fix login em o/repo',
    'Create an issue with body: Check links, with title "Fix login", Repository: o/repo',
  ])('retains a title and destination following a complete field in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title: 'Fix login' })
  })

  it.each([
    'Body: "Copy the \\"login\\" example\nRepository: other/project\nTitle: Example\ninto the editor"',
    "Body: 'Copy the owner's example\nRepository: other/project\nTitle: Example\ninto the editor'",
    'Body: "Copy the example\nRepository: other/project\nTitle: Example',
    'Body: "Copy the example, Repository: other/project, Title: Example',
    'with body: "Copy the example, title: Example in other/project',
  ])(
    'does not expose labels inside a quoted body with embedded or missing quotes in %s',
    (body) => {
      expect(issueDraft('Create an issue\n' + body)).toEqual({ repository: '', title: '' })
    },
  )

  it.each([
    'Create an issue titled "Fix docs" in other/project\nBody: Check links\nRepository: o/repo',
    'Create an issue titled Fix docs\nBody: "Check links" in other/project\nRepository: o/repo',
  ])('prefers a repository field over a location suffix in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title: 'Fix docs' })
  })

  it('preserves a labelled title containing a quoted body phrase', () => {
    expect(
      issueDraft('Create an issue\nTitle: Fix preview with body "Hello"\nRepository: o/repo'),
    ).toEqual({ repository: 'o/repo', title: 'Fix preview with body "Hello"' })
  })

  it('preserves apostrophes within a quoted title', () => {
    expect(issueDraft(`Open an issue titled "Update the owner's guide"`)?.title).toBe(
      "Update the owner's guide",
    )
  })

  it.each([
    'Create an issue in o/repo titled Improve README welcome with body "Update the introduction"',
    'Create an issue titled Improve README welcome in o/repo',
    'Create an issue titled "Improve README welcome" on o/repo',
    'Create an issue titled "Improve README welcome" in the repository o/repo',
    'Crie uma issue com o título "Improve README welcome" no repositório o/repo',
    'Create an issue titled "Improve README welcome" in o/repo with description "See docs/intro"',
    'Crie uma issue com o título Improve README welcome em o/repo com a descrição "Atualize a introdução"',
    'Create an issue in o/repo, title: Improve README welcome, body: "Update the introduction"',
  ])('separates the title, repository and body in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title: 'Improve README welcome' })
  })

  it.each([
    'Create an issue in o/repo with body "Update the introduction"',
    'Open an issue in o/repo about "a regression"',
    'Create an issue in o/repo titled "A" or "B"',
    'Create an issue in o/repo titled "unfinished',
    'Open an issue in o/repo titled A or titled B',
  ])('does not guess an uncertain title in %s', (request) => {
    expect(issueDraft(request)?.title).toBe('')
  })

  it.each([
    'Create an issue titled Fix login with body "Update docs" in o/repo',
    'Create an issue in o/repo titled Fix login and body: Add tests',
    'Create an issue titled Fix login and body "Add tests" on o/repo',
    'Crie uma issue com o título Fix login e descrição "Atualize os testes" em o/repo',
    'Create an issue with body "Update docs" and title: Fix login on o/repo',
    'Create an issue in o/repo with body: Update docs, with title "Fix login"',
    'Create an issue in o/repo with body: Inspect the function, called login in other/project, with title "Fix login"',
    'Create an issue in o/repo with body "Update docs" titled Fix login',
    'Crie uma issue em o/repo com descrição: Atualize os testes e com o título "Fix login"',
    'Create an issue with body: Compare in other/project; with the title "Fix login" in o/repo',
    'Crie uma issue em o/repo com descrição: Atualize os testes, intitulada "Fix login"',
    'Create an issue in o/repo with body: Update docs, titled "Fix login"',
    'Create an issue in o/repo with body: Update docs and with title Fix login',
    'Create an issue in o/repo with body: Update docs, and with title "Fix login"',
    'Create an issue with body: Check in other/project, title: Fix login on o/repo',
    'Crie uma issue com descrição: Compare no repositório other/project e título: Fix login em o/repo',
    'Create an issue in o/repo with body: See https://github.com/other/project\nTitle: Fix login',
    'Create an issue with body "Update docs" in o/repo titled Fix login',
    'Create an issue with body "Update docs" in o/repo and with title "Fix login"',
    'Crie uma issue com descrição "Atualize os testes" em o/repo e com o título "Fix login"',
    'Create an issue in o/repo with body "See docs/intro" and title: Fix login',
    'Crie uma issue com o título Fix login e descrição: "Atualize os testes" no repositório o/repo',
    'Crie uma issue com a descrição "Atualize os testes" e título: Fix login em o/repo',
  ])('keeps explicit fields independent of clause order in %s', (request) => {
    expect(issueDraft(request)).toEqual({ title: 'Fix login', repository: 'o/repo' })
  })

  it.each([
    'Create an issue in o/repo titled Fix login with body: Update tests in src/auth/login.ts',
    'Create an issue titled "Fix login" in https://github.com/o/repo',
    'Crie uma issue em https://github.com/o/repo/ com o título Fix login',
    'Create an issue titled Fix login on `https://github.com/o/repo`.',
    'Create an issue titled Fix login with body "Update tests" in https://github.com/o/repo/',
    'Create an issue in o/repo about src/auth/login.ts titled Fix login',
    'Create an issue in o/repo titled Fix login with body: Update tests in src/login.ts',
    'Create an issue in o/repo titled Fix login with body: Update tests in src/auth',
    'Create an issue in o/repo titled Fix login with body: Check the fix in https://github.com/other/project',
    'Create an issue titled "Fix login" in o/repo with body: See changes in other/project',
    'Create an issue in o/repo titled "Fix login" with body: See https://github.com/other/project',
  ])('keeps a complete repository and title in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: 'o/repo', title: 'Fix login' })
  })

  it.each([
    'Create an issue titled Fix login with body: Update tests in src/auth/login.ts',
    'Create an issue titled Fix login with body: Update tests in src/login.ts',
    'Create an issue titled Fix login with body: Update tests in src/auth',
    'Create an issue titled "Fix login" in https://github.com/o/repo/tree/main',
    'Create an issue titled "Fix login" in src/auth/login.ts',
    'Crie uma issue em src/auth/login.ts com o título Fix login',
    'Create an issue about ./src/auth/login.ts titled Fix login',
    'Create an issue in https://github.com/o/repo/tree/main titled Fix login',
    'Create an issue in https://example.org/o/repo titled Fix login',
  ])('never selects a repository from a path in %s', (request) => {
    expect(issueDraft(request)).toEqual({ repository: '', title: 'Fix login' })
  })

  it.each([
    '"Short summary" and description: Compare in the repository other/project',
    '"Sign in" with title text missing in other/project',
    'Compare with the function, called login in other/project',
    'Click submit and check the screen, titled Login in other/project',
    '"Sign in" on mobile fails in the repository other/project',
    '"Sign in" with a password fails in other/project',
    '"Sign in" in mobile browsers fails in https://github.com/other/project',
    '"Sign in" in other/project fails on mobile',
    '“Entrar” no celular falha no repositório other/project',
    '`Entrar` com senha falha em other/project',
    '"Sign in" fails in https://github.com/other/project',
    '`login` fails in the repository other/project',
    'Check the fix in https://github.com/other/project',
    'Compare with the implementation in the repository other/project',
    'Compare with the function called login in the repository other/project',
    'Compare to the issue titled Fix login in https://github.com/other/project',
    'Compare com o código no repositório other/project',
    'Compare com a versão em https://github.com/other/project',
  ])('keeps body prose out of the requested fields: %s', (body) => {
    for (const repository of ['', 'o/repo']) {
      const destination = repository ? ' in ' + repository : ''
      expect(issueDraft('Create an issue' + destination + ' with body: ' + body)).toEqual({
        repository,
        title: '',
      })
      expect(
        issueDraft('Create an issue' + destination + ' titled Fix login with body: ' + body),
      ).toEqual({ repository, title: 'Fix login' })
    }
  })

  it('leaves a destination inside an unquoted Portuguese description uncertain', () => {
    expect(
      issueDraft(
        'Crie uma issue com o título Fix login e descrição: Atualize os testes no repositório o/repo',
      ),
    ).toEqual({ repository: '', title: 'Fix login' })
  })

  it('does not use a path in the title as the destination', () => {
    expect(issueDraft('Create an issue titled "docs/intro" in o/repo')).toEqual({
      title: 'docs/intro',
      repository: 'o/repo',
    })
  })

  it('leaves alternative destinations after a title for the owner to choose', () => {
    expect(issueDraft('Create an issue titled Fix login in o/one or o/two')).toEqual({
      title: 'Fix login',
      repository: '',
    })
  })

  it('leaves ambiguous defaults for the owner', () => {
    expect(issueDraft('Open an issue in o/one or o/two about "a" and "b"')).toEqual({
      repository: '',
      title: '',
    })
  })

  it.each([
    'Open issue 42 to see the comments',
    'Open issue 42 from o/repo',
    'Open issue 502 to review the discussion',
    'Abra a issue 42 para ler os comentários',
    'Abrir issue 404 do projeto o/repo',
    'Open an issue 42 and summarize it',
    'Abra a issue 42 e resuma',
    'Create a new issue #42 in o/repo',
    'Crie uma nova issue número 42 em o/repo',
    'Open issue 42 and summarize it',
    'Abra a issue 42 por favor',
    'Open issue in https://github.com/o/repo/issues/42',
    'Abra a issue em https://github.com/o/repo/issues/42 e resuma',
    'Open issue on the repository https://github.com/o/repo/issues/42',
    'Abra a issue no repositório o/repo número 42 e resuma',
    'Open issue in o/repo, number 42',
    'Abra a issue o/repo número 42',
    'Open issue in o/repo number 42',
    'Abra a issue em o/repo número 42',
    'Abra a issue no repositório o/repo nº 42',
    'Open issue on the repository o/repo #42',
    'Open issue #42 in o/repo',
    'Abra a issue nº 42 em o/repo',
    'Open issue o/repo#42',
    'Open issue 42',
    'Open issue number #42 in o/repo',
    'Open issue in o/repo #42',
    'Abra a issue #42 em o/repo',
    'Could you please open issue 42 to see the comments?',
    'Você pode, por favor, mostrar a issue 42?',
    'Could you please explain how to create an issue?',
    'Show open issues',
    'Do not create an issue',
    'Add the factory label',
    'How do I open an issue?',
  ])('ignores %s', (request) => {
    expect(issueDraft(request)).toBeUndefined()
  })
})
