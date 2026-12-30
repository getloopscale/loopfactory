// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react'
import type { ReactElement } from 'react'
import { Link, MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Agent = {
  thread: { id: string; role: string; parts: unknown[] }[]
  status: 'idle' | 'streaming' | 'done' | 'error'
  error: Error | undefined
  pendingApprovals: { approvalId: string; toolName?: string; input?: unknown }[]
  send: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  approve: ReturnType<typeof vi.fn>
}

let agent: Agent
let paths: string[]

vi.mock('loopzero/client', () => ({
  Metadata: () => null,
  useAgent: (path: string) => {
    paths.push(path)
    return agent
  },
}))

import { ChatsProvider } from '../../lib/chats'

import { ChatView } from './ChatView'
import { CopyProvider, LANGUAGE_KEY } from '../../lib/copy'
import { en } from '../../lib/copy/en'
import { ptBR } from '../../lib/copy/pt-BR'
// The owner's language is Portuguese here; the dictionary keys say what is on the screen.
window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: CopyProvider })

const fresh = (): Agent => ({
  thread: [],
  status: 'idle',
  error: undefined,
  pendingApprovals: [],
  send: vi.fn(),
  abort: vi.fn(),
  approve: vi.fn(async () => {}),
})

const text = (id: string, role: string, body: string) => ({
  id,
  role,
  parts: [{ type: 'text', text: body }],
})

type Call = { url: string; method: string; body?: unknown }
let calls: Call[]
let routes: Record<string, () => Response | Promise<Response>>

beforeEach(() => {
  agent = fresh()
  paths = []
  calls = []
  routes = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined })
      const make = routes[`${method} ${url}`]
      return make ? make() : new Response('{}', { status: 404 })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const Where = () => <p aria-label="where">{useLocation().pathname}</p>
const json = (body: unknown) => () => new Response(JSON.stringify(body))

const tree = (chatId?: string) => (
  <MemoryRouter initialEntries={[chatId ? `/chat/${chatId}` : '/']}>
    <ChatsProvider enabled={false}>
      <Routes>
        <Route path="/" element={<ChatView />} />
        <Route path="/chat/:chatId" element={<ChatView chatId={chatId} />} />
      </Routes>
      <Where />
    </ChatsProvider>
  </MemoryRouter>
)

describe('the empty conversation', () => {
  it('greets, offers things to ask, and sends a suggestion as the first message', () => {
    render(tree())
    expect(screen.getByText(ptBR.chat.ready)).toBeDefined()
    fireEvent.click(screen.getByText('Como está a fábrica agora?'))
    expect(agent.send).toHaveBeenCalledWith({ message: 'Como está a fábrica agora?' })
    expect(paths[0]).toBe('/api/agents/chat')
  })

  it('sends what is typed, and ignores a blank message', () => {
    render(tree())
    fireEvent.change(screen.getByLabelText(ptBR.composer.message), { target: { value: '   ' } })
    fireEvent.keyDown(screen.getByLabelText(ptBR.composer.message), { key: 'Enter' })
    expect(agent.send).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(ptBR.composer.message), { target: { value: 'oi' } })
    fireEvent.keyDown(screen.getByLabelText(ptBR.composer.message), { key: 'Enter' })
    expect(agent.send).toHaveBeenCalledWith({ message: 'oi' })
  })

  it('does not send over an answer that is still coming', () => {
    agent.status = 'streaming'
    agent.thread = [text('u', 'user', 'oi')]
    render(tree())
    expect(screen.getByRole('button', { name: 'Parar' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }))
    expect(agent.abort).toHaveBeenCalled()
  })
})

describe('a conversation that was kept', () => {
  const id = '11111111-1111-4111-8111-111111111111'

  it('comes back from the database, with the history that rode along hidden from the owner', async () => {
    routes[`GET /api/panel/chats/${id}`] = json({
      chat: {
        id,
        title: 'T',
        pinned: false,
        model: 'openrouter',
        updatedAt: '2026-11-05T10:00:00Z',
      },
      messages: [
        text(
          'a',
          'user',
          'Conversa até aqui, a mais antiga primeiro:\n[dono]: x\n\nNova mensagem do dono:\nolá',
        ),
        text('b', 'assistant', 'Oi, dono.'),
      ],
    })
    render(tree(id))
    expect(screen.getByText(ptBR.chat.loading)).toBeDefined()
    await waitFor(() => expect(screen.getByText('Oi, dono.')).toBeDefined())
    expect(screen.getByText('olá')).toBeDefined()
    expect(screen.queryByText(/Conversa até aqui/)).toBeNull()
  })

  it('says so when the conversation does not exist', async () => {
    render(tree(id))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Não encontrei'))
  })

  it('opens on the model the conversation was kept with', async () => {
    routes[`GET /api/panel/chats/${id}`] = json({
      chat: { id, title: 'T', pinned: false, model: 'codex', updatedAt: '2026-11-05T10:00:00Z' },
      messages: [text('a', 'user', 'oi')],
    })
    routes['GET /api/panel/chat/connection'] = json({ connected: true, login: { status: 'idle' } })
    render(tree(id))
    await waitFor(() => expect(paths).toContain('/api/agents/chat-codex'))
  })

  it('keeps the whole conversation after an answer, under the same address', async () => {
    routes[`GET /api/panel/chats/${id}`] = json({
      chat: {
        id,
        title: 'T',
        pinned: false,
        model: 'openrouter',
        updatedAt: '2026-11-05T10:00:00Z',
      },
      messages: [text('a', 'user', 'oi')],
    })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    const view = render(tree(id))
    await waitFor(() => expect(screen.getByText('oi')).toBeDefined())

    agent.status = 'streaming'
    view.rerender(tree(id))
    agent.status = 'done'
    agent.thread = [text('c', 'assistant', 'Pronto.')]
    view.rerender(tree(id))

    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    const saved = calls.find((c) => c.method === 'PUT')?.body as { messages: { id: string }[] }
    expect(saved.messages.map((m) => m.id)).toEqual(['a', 'c'])
    expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`)
  })
})

describe('a new conversation', () => {
  it.each([true, false])('asks before replying to the waiting issue (%s)', (approved) => {
    const answer = 'Use "Welcome, curious builders!" in welcome-message.txt followed by a newline.'
    agent.thread = [text('u', 'user', `Reply to issue #77: ${answer}`)]
    agent.status = 'streaming'
    agent.pendingApprovals = [
      {
        approvalId: 'reply',
        toolName: 'answer_issue',
        input: {
          repository: 'getloopscale/factory-sandbox',
          issueNumber: 77,
          taskId: 114,
          questionId: 8,
          answer,
        },
      },
    ]
    render(tree())
    expect(screen.getByText(ptBR.approvals.answerIssue.title)).toBeDefined()
    expect(screen.getByText(/factory-sandbox#77/).textContent).toContain(answer)
    expect(screen.queryByText(ptBR.approvals.startJob.title)).toBeNull()
    expect(agent.approve).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole('button', { name: approved ? ptBR.chat.approve : ptBR.chat.reject }),
    )
    expect(agent.approve).toHaveBeenCalledWith('reply', { approved })
  })

  it.each([true, false])(
    'keeps the first approval live until the decision (%s)',
    async (approved) => {
      const id = '33333333-3333-4333-8333-333333333333'
      routes['POST /api/panel/chats'] = json({ id })
      routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
      agent.thread = [text('u', 'user', 'Adicionar a etiqueta factory')]
      agent.status = 'streaming'
      const view = render(tree())
      agent.pendingApprovals = [
        {
          approvalId: 'label',
          toolName: 'start_issue',
          input: { repository: 'owner/repo', issueNumber: 14 },
        },
      ]
      view.rerender(tree())
      expect(screen.getByText(/owner\/repo#14/)).toBeDefined()
      fireEvent.click(
        screen.getByRole('button', { name: approved ? ptBR.chat.approve : ptBR.chat.reject }),
      )
      expect(agent.approve).toHaveBeenCalledWith('label', { approved })
      expect(screen.getByLabelText('where').textContent).toBe('/')
      agent.pendingApprovals = []
      agent.status = 'done'
      const answer = approved ? 'Etiqueta adicionada.' : 'Pedido recusado.'
      agent.thread = [...agent.thread, text('a', 'assistant', answer)]
      view.rerender(tree())
      await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
      expect(screen.getByText(answer)).toBeDefined()
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    },
  )

  it('does not navigate away when a stream ends with an outstanding approval', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    routes['POST /api/panel/chats'] = json({ id })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    agent.thread = [text('u', 'user', 'Adicionar a etiqueta factory')]
    agent.status = 'streaming'
    const view = render(tree())
    agent.pendingApprovals = [
      {
        approvalId: 'label',
        toolName: 'start_issue',
        input: { repository: 'owner/repo', issueNumber: 14 },
      },
    ]
    agent.status = 'done'
    view.rerender(tree())
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(screen.getByLabelText('where').textContent).toBe('/')
    expect(screen.getByText(/owner\/repo#14/)).toBeDefined()
  })

  it.each([
    'Adicionar a etiqueta factory',
    'Add the factory label to issue #14 in getloopscale/factory-sandbox.',
  ])('keeps the error visible and reuses the chat after retry for %s', async (request) => {
    const id = '55555555-5555-4555-8555-555555555555'
    routes['POST /api/panel/chats'] = json({ id })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    agent.thread = [text('u', 'user', request)]
    agent.status = 'streaming'
    const view = render(tree())
    agent.status = 'error'
    agent.error = new Error('sem chave')
    view.rerender(tree())
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(screen.getByLabelText('where').textContent).toBe('/')
    expect(screen.getByText(/sem chave/)).toBeDefined()
    agent.status = 'streaming'
    agent.error = undefined
    view.rerender(tree())
    agent.status = 'done'
    agent.thread = [...agent.thread, text('a', 'assistant', 'Pronto.')]
    view.rerender(tree())
    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })

  it('is created when the first answer is finished, and the owner is taken to its address', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    routes['POST /api/panel/chats'] = json({ id, title: '', pinned: false, model: 'openrouter' })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    agent.thread = [text('u', 'user', 'oi')]
    agent.status = 'streaming'
    const view = render(tree())
    agent.status = 'done'
    agent.thread = [text('u', 'user', 'oi'), text('r', 'assistant', 'Olá!')]
    view.rerender(tree())

    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ model: 'openrouter' })
  })
})

describe('a conversation that could not be kept', () => {
  const id = '44444444-4444-4444-8444-444444444444'
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  beforeEach(() => {
    unhandled.length = 0
    process.on('unhandledRejection', onUnhandled)
  })
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  /** One answer finishes: the stream starts and ends with the thread given. */
  const answer = (
    view: ReturnType<typeof render>,
    ui: () => ReactElement,
    thread: Agent['thread'],
  ) => {
    agent.status = 'streaming'
    view.rerender(ui())
    agent.status = 'done'
    agent.thread = thread
    view.rerender(ui())
  }
  const puts = () => calls.filter((c) => c.method === 'PUT')
  const posts = () => calls.filter((c) => c.method === 'POST')

  it('says so when the save fails, keeps the answer on the page, and leaves no rejection', async () => {
    routes[`GET /api/panel/chats/${id}`] = json({
      chat: {
        id,
        title: 'T',
        pinned: false,
        model: 'openrouter',
        updatedAt: '2026-11-05T10:00:00Z',
      },
      messages: [text('a', 'user', 'oi')],
    })
    routes[`PUT /api/panel/chats/${id}/messages`] = () => new Response('{}', { status: 500 })
    const view = render(tree(id))
    await waitFor(() => expect(screen.getByText('oi')).toBeDefined())
    answer(view, () => tree(id), [text('c', 'assistant', 'Pronto.')])

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ptBR.chat.notSaved))
    expect(screen.getByText('Pronto.')).toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  it('says so when the conversation cannot be created, and gives it no address', async () => {
    routes['POST /api/panel/chats'] = () => new Response('{}', { status: 500 })
    agent.thread = [text('u', 'user', 'oi')]
    const view = render(tree())
    answer(view, () => tree(), [text('u', 'user', 'oi'), text('r', 'assistant', 'Olá!')])

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ptBR.chat.notSaved))
    expect(screen.getByText('Olá!')).toBeDefined()
    expect(screen.getByLabelText('where').textContent).toBe('/')
    expect(puts()).toEqual([])
    fireEvent.change(screen.getByLabelText(ptBR.composer.message), { target: { value: 'e aí' } })
    fireEvent.keyDown(screen.getByLabelText(ptBR.composer.message), { key: 'Enter' })
    expect(agent.send).toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  it('tries again after the next answer, in the conversation it created, and clears the message', async () => {
    routes['POST /api/panel/chats'] = json({ id, title: '', pinned: false, model: 'openrouter' })
    routes[`PUT /api/panel/chats/${id}/messages`] = () => new Response('{}', { status: 500 })
    agent.thread = [text('u', 'user', 'oi')]
    const view = render(tree())
    answer(view, () => tree(), [text('u', 'user', 'oi'), text('r', 'assistant', 'Olá!')])
    await waitFor(() => expect(screen.getByRole('alert')).toBeDefined())
    expect(screen.getByLabelText('where').textContent).toBe('/')

    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    answer(view, () => tree(), [
      text('u', 'user', 'oi'),
      text('r', 'assistant', 'Olá!'),
      text('u2', 'user', 'e aí'),
      text('r2', 'assistant', 'Tudo certo.'),
    ])

    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
    expect(posts()).toHaveLength(1)
    const saved = puts().at(-1)?.body as { messages: { id: string }[] }
    expect(saved.messages.map((m) => m.id)).toEqual(['u', 'r', 'u2', 'r2'])
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('the page a new conversation is taken to', () => {
  const Kept = () => {
    const { chatId } = useParams()
    return <ChatView key={chatId} chatId={chatId} />
  }
  const pages = () => (
    <MemoryRouter initialEntries={['/']}>
      <ChatsProvider enabled={false}>
        <Link to="/elsewhere">Leave chat</Link>
        <Routes>
          <Route path="/elsewhere" element={<p>Elsewhere</p>} />
          <Route path="/" element={<ChatView />} />
          <Route path="/chat/:chatId" element={<Kept />} />
        </Routes>
        <Where />
      </ChatsProvider>
    </MemoryRouter>
  )

  const request = text('u', 'user', 'Create a GitHub issue')
  const label = 'Add the factory label to issue #28 in getloopscale/factory-sandbox.'
  const labelRequest = text('label', 'user', label)
  const chatWrites = () =>
    calls.filter((c) => c.url.startsWith('/api/panel/chats') && c.method !== 'GET')
  const begin = () => {
    agent.thread = [request]
    agent.status = 'streaming'
    return render(pages())
  }

  it.each(['streaming', 'done'] as const)(
    'protects the approval from model changes while %s',
    (status) => {
      agent.status = status
      agent.thread = [request]
      agent.pendingApprovals = [{ approvalId: 'issue', toolName: 'start_job' }]
      render(pages())
      const model = screen.getByRole('button', { name: ptBR.chat.model })
      fireEvent.keyDown(model, { key: 'Enter' })
      const other = screen.queryByRole('menuitem', { name: /ChatGPT/ })
      if (other) fireEvent.click(other)
      expect(paths).not.toContain('/api/agents/chat-codex')
      expect(model.matches(':disabled')).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: ptBR.chat.reject }))
      expect(agent.approve).toHaveBeenCalledWith('issue', { approved: false })
    },
  )

  it('protects the approval from another submission and keeps approval actionable', () => {
    agent.status = 'done'
    agent.thread = [request]
    agent.pendingApprovals = [{ approvalId: 'issue', toolName: 'start_job' }]
    render(pages())
    const box = screen.getByLabelText(ptBR.composer.message)
    fireEvent.change(box, { target: { value: 'next' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.submit(screen.getByRole('button', { name: ptBR.composer.send }).closest('form')!)
    expect(agent.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: ptBR.chat.approve }))
    expect(agent.approve).toHaveBeenCalledWith('issue', { approved: true })
  })

  it('protects the approval from stopping the live stream', () => {
    agent.status = 'streaming'
    agent.thread = [request]
    agent.pendingApprovals = [{ approvalId: 'issue', toolName: 'start_job' }]
    render(pages())
    fireEvent.click(screen.getByRole('button', { name: ptBR.composer.stop }))
    expect(agent.abort).not.toHaveBeenCalled()
  })

  it.each(['POST', 'PUT'])(
    'blocks overlapping turns during a delayed %s and hands over once',
    async (method) => {
      const id = method === 'POST' ? 'slow-create' : 'slow-save'
      let release!: (response: Response) => void
      const delayed = new Promise<Response>((resolve) => {
        release = resolve
      })
      routes['POST /api/panel/chats'] = method === 'POST' ? () => delayed : json({ id })
      routes[`PUT /api/panel/chats/${id}/messages`] =
        method === 'PUT' ? () => delayed : json({ id })
      const view = begin()
      agent.thread = [request, text('a', 'assistant', 'Created issue #42')]
      agent.status = 'done'
      view.rerender(pages())
      await waitFor(() => expect(chatWrites().at(-1)?.method).toBe(method))
      const box = screen.getByLabelText(ptBR.composer.message)
      fireEvent.change(box, { target: { value: 'next' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(agent.send).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: ptBR.chat.model }).matches(':disabled')).toBe(true)
      expect(screen.getByLabelText('where').textContent).toBe('/')
      release(json({ id })())
      await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
      agent = fresh()
      view.rerender(pages())
      expect(chatWrites().map((c) => c.method)).toEqual(['POST', 'PUT'])
      expect(screen.getByText('Created issue #42')).toBeDefined()
      const next = screen.getByLabelText(ptBR.composer.message)
      fireEvent.change(next, { target: { value: 'next' } })
      fireEvent.keyDown(next, { key: 'Enter' })
      expect(agent.send).toHaveBeenCalledWith({
        message: expect.stringContaining('Created issue #42'),
      })
    },
  )

  it('does not navigate back to a chat left during a delayed save', async () => {
    const id = 'left-chat'
    routes['POST /api/panel/chats'] = json({ id })
    let release!: (response: Response) => void
    routes[`PUT /api/panel/chats/${id}/messages`] = () =>
      new Promise<Response>((resolve) => {
        release = resolve
      })
    const view = begin()
    agent.thread = [request, text('a', 'assistant', 'Created issue #42')]
    agent.status = 'done'
    view.rerender(pages())
    await waitFor(() => expect(chatWrites().at(-1)?.method).toBe('PUT'))
    fireEvent.click(screen.getByText('Leave chat'))
    await screen.findByText('Elsewhere')
    await act(async () => {
      release(json({ id })())
    })
    expect(screen.getByLabelText('where').textContent).toBe('/elsewhere')
  })

  it.each([
    [200, 'after'],
    [500, 'after'],
    [200, 'before'],
    [500, 'before'],
  ] as const)(
    'reopens the last successful transcript for a second PUT (%i) when returning %s it settles',
    async (status, when) => {
      const id = `reopen-${status}-${when}`
      const save = `PUT /api/panel/chats/${id}/messages`
      routes['POST /api/panel/chats'] = json({ id })
      routes[save] = () => {
        // The permanent address mounts its own agent with an empty live thread.
        agent = fresh()
        return json({ id })()
      }
      const view = begin()
      const first = [request, text('a', 'assistant', 'Created issue #42')]
      agent.thread = first
      agent.status = 'done'
      view.rerender(pages())
      await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))

      let release!: (response: Response) => void
      routes[save] = () =>
        new Promise<Response>((resolve) => {
          release = resolve
        })
      agent.status = 'streaming'
      agent.thread = [text('u2', 'user', 'Where is it?')]
      view.rerender(pages())
      agent.thread = [...agent.thread, text('a2', 'assistant', 'In factory-sandbox')]
      agent.status = 'done'
      view.rerender(pages())
      await waitFor(() => expect(chatWrites()).toHaveLength(3))
      fireEvent.click(screen.getByText('Leave chat'))
      await screen.findByText('Elsewhere')
      const finish = () =>
        act(async () => {
          release(new Response('{}', { status }))
        })
      if (when === 'after') await finish()
      expect(screen.getByLabelText('where').textContent).toBe('/elsewhere')
      view.unmount()

      const saved = status === 200 ? [...first, ...agent.thread] : first
      routes[`GET /api/panel/chats/${id}`] = json({
        chat: { id, model: 'openrouter' },
        messages: saved,
      })
      routes[save] = json({ id })
      agent = fresh()
      const reopened = render(tree(id))
      if (when === 'before') {
        expect(screen.getByText(ptBR.chat.loading)).toBeDefined()
        expect(calls.some((c) => c.method === 'GET' && c.url === `/api/panel/chats/${id}`)).toBe(
          false,
        )
        await finish()
      }
      await screen.findByText('Created issue #42')
      expect(Boolean(screen.queryByText('In factory-sandbox'))).toBe(status === 200)
      agent.status = 'streaming'
      agent.thread = [text('u3', 'user', 'Thanks')]
      reopened.rerender(tree(id))
      agent.thread = [...agent.thread, text('a3', 'assistant', 'You are welcome')]
      agent.status = 'done'
      reopened.rerender(tree(id))
      await waitFor(() => expect(chatWrites()).toHaveLength(4))
      expect(chatWrites().at(-1)?.body).toEqual({ messages: [...saved, ...agent.thread] })
      expect(chatWrites().map((call) => call.method)).toEqual(['POST', 'PUT', 'PUT', 'PUT'])
    },
  )

  it('keeps the issue approval actionable and saves only the completed answer', async () => {
    const id = '55555555-5555-4555-8555-555555555555'
    routes['POST /api/panel/chats'] = json({ id })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    const view = begin()
    agent.pendingApprovals = [
      {
        approvalId: 'issue',
        toolName: 'start_job',
        input: {
          repository: 'getloopscale/factory-sandbox',
          title: 'Release check',
          body: 'Verify',
        },
      },
    ]
    agent.status = 'done'
    view.rerender(pages())
    expect(chatWrites()).toHaveLength(0)
    expect(screen.getByText(/getloopscale\/factory-sandbox/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: ptBR.chat.approve }))
    expect(agent.approve).toHaveBeenCalledWith('issue', { approved: true })

    // The result can arrive without another observed transition through streaming.
    agent.pendingApprovals = []
    agent.thread = [request, text('a', 'assistant', 'Created issue #42')]
    view.rerender(pages())
    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
    agent = fresh()
    view.rerender(pages())
    expect(screen.getByText('Created issue #42')).toBeDefined()
    expect(chatWrites().map((c) => c.method)).toEqual(['POST', 'PUT'])
  })

  it.each([
    ['openrouter:credit', ptBR.assistProblems.openRouterCredit],
    ['sem chave', 'sem chave'],
    ['An error occurred.', ptBR.chat.failedHint],
  ])('keeps the first request error visible for %s', async (error, detail) => {
    const view = begin()
    agent.status = 'error'
    agent.error = new Error(error)
    await act(async () => {
      view.rerender(pages())
    })
    expect(screen.getByText(detail)).toBeDefined()
    expect(chatWrites()).toHaveLength(0)
  })

  it('explains an unanswered factory label request even after a lookup', () => {
    agent.thread = [labelRequest]
    agent.status = 'done'
    const view = render(pages())
    expect(screen.getByText(ptBR.chat.noAnswer)).toBeDefined()
    agent.thread = [
      labelRequest,
      {
        id: 'lookup',
        role: 'assistant',
        parts: [{ type: 'tool-factory_status', state: 'output-available' }],
      },
    ]
    view.rerender(pages())
    expect(screen.getByText(ptBR.chat.noAnswer)).toBeDefined()
    expect(chatWrites()).toHaveLength(0)
  })

  it.each([false, true])(
    'explains an unanswered label request restored from the database (prior answer: %s)',
    async (prior) => {
      const id = 'unanswered-label'
      routes[`GET /api/panel/chats/${id}`] = json({
        chat: { id, model: 'openrouter' },
        messages: prior
          ? [request, text('a', 'assistant', 'Created #28'), labelRequest]
          : [labelRequest],
      })
      const view = render(tree(id))
      await screen.findByText(label)
      expect(screen.getByText(ptBR.chat.noAnswer)).toBeDefined()
      expect(chatWrites()).toHaveLength(0)
      expect(agent.send).not.toHaveBeenCalled()

      agent.status = 'streaming'
      view.rerender(tree(id))
      expect(screen.queryByText(ptBR.chat.noAnswer)).toBeNull()
      agent.status = 'done'
      agent.pendingApprovals = [{ approvalId: 'issue', toolName: 'start_job' }]
      view.rerender(tree(id))
      expect(screen.queryByText(ptBR.chat.noAnswer)).toBeNull()
      agent.pendingApprovals = []
      agent.status = 'error'
      agent.error = new Error('offline')
      view.rerender(tree(id))
      expect(screen.getByText('offline')).toBeDefined()
      expect(screen.queryByText(ptBR.chat.noAnswer)).toBeNull()
    },
  )

  it('keeps the label limitation explanation when the chat is reopened', async () => {
    const id = 'label-explained'
    const reply = 'I cannot change labels. Select factory under Labels on GitHub.'
    routes['POST /api/panel/chats'] = json({ id })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    agent.thread = [labelRequest]
    agent.status = 'streaming'
    const view = render(pages())
    agent.thread = [labelRequest, text('answer', 'assistant', reply)]
    agent.status = 'done'
    view.rerender(pages())
    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))
    expect(chatWrites().at(-1)?.body).toEqual({ messages: agent.thread })
    view.unmount()
    agent = fresh()
    render(tree(id))
    expect(await screen.findByText(reply)).toBeDefined()
    expect(screen.queryByText(ptBR.chat.noAnswer)).toBeNull()
  })

  it('explains an empty completed turn without claiming the issue was created', () => {
    const view = begin()
    expect(screen.queryByRole('alert')).toBeNull()
    agent.status = 'done'
    view.rerender(pages())
    expect(screen.getByRole('alert').textContent).toBe(ptBR.chat.noAnswer)
    expect(chatWrites()).toHaveLength(0)
    agent.status = 'streaming'
    view.rerender(pages())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the answer at once, without loading what was just kept', async () => {
    const id = '33333333-3333-4333-8333-333333333333'
    routes['POST /api/panel/chats'] = json({ id, title: '', pinned: false, model: 'openrouter' })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    agent.thread = [text('u', 'user', 'oi')]
    agent.status = 'streaming'
    const view = render(pages())
    agent.status = 'done'
    agent.thread = [text('u', 'user', 'oi'), text('r', 'assistant', 'Olá!')]
    view.rerender(pages())
    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe(`/chat/${id}`))

    // The page at the new address has a live conversation of its own, which is empty.
    agent = fresh()
    view.rerender(pages())
    expect(screen.queryByText(ptBR.chat.loading)).toBeNull()
    expect(screen.getByText('Olá!')).toBeDefined()
    expect(calls.some((c) => c.method === 'GET' && c.url === `/api/panel/chats/${id}`)).toBe(false)
  })
})

describe('what the assistant asks the owner', () => {
  it('shows an approval in words, and passes the decision on', () => {
    agent.thread = [text('u', 'user', 'reabra')]
    agent.pendingApprovals = [{ approvalId: 'ap1', toolName: 'retry_task', input: { id: 49 } }]
    render(tree())
    expect(screen.getByText('Repetir uma tarefa')).toBeDefined()
    expect(screen.getByText(/tarefa 49/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /approve|aprovar/i }))
    expect(agent.approve).toHaveBeenCalledWith('ap1', { approved: true })
  })

  it('shows an error as a card, with the reason', () => {
    agent.thread = [text('u', 'user', 'oi')]
    agent.status = 'error'
    agent.error = new Error('sem chave')
    render(tree())
    expect(screen.getByText('Não consegui responder')).toBeDefined()
    expect(screen.getByText(/sem chave/)).toBeDefined()
  })

  it('tells the owner to sign in again when the panel refuses the request, never its internals (#1816)', () => {
    agent.thread = [text('u', 'user', 'abra uma issue')]
    agent.status = 'error'
    agent.error = new Error(
      'Agent request to /api/agents/chat failed: 403. Access denied by the policy exported from agent "chat". Send the credential your app turns into `ctx.subject` in server/context.ts; the server log records which check refused this request.',
    )
    render(tree())
    expect(screen.getByText('Não consegui responder')).toBeDefined()
    expect(screen.getByText(ptBR.assistProblems.signIn)).toBeDefined()
    expect(screen.queryByText(/context\.ts|server log|403/)).toBeNull()
  })

  it('asks the owner to try again when the request fails another way, never its path or the server reason (#1830)', () => {
    agent.thread = [text('u', 'user', 'oi')]
    agent.status = 'error'
    agent.error = new Error(
      'Agent request to /api/agents/chat failed: 500 Internal Server Error. ctx.subject was undefined in server/context.ts',
    )
    render(tree())
    expect(screen.getByText('Não consegui responder')).toBeDefined()
    expect(screen.getByText(ptBR.chat.failedHint)).toBeDefined()
    expect(screen.queryByText(/api\/agents|500|ctx\.subject|context\.ts/)).toBeNull()
  })
})

describe('choosing the ChatGPT subscription', () => {
  it('asks the owner to connect it when it is not, and talks to the other agent', async () => {
    routes['GET /api/panel/chat/connection'] = json({ connected: false, login: { status: 'idle' } })
    render(tree())
    fireEvent.keyDown(screen.getByRole('button', { name: 'Modelo' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /ChatGPT/ }))
    await waitFor(() => expect(screen.getByLabelText(ptBR.chatgpt.label)).toBeDefined())
    expect(paths.at(-1)).toBe('/api/agents/chat-codex')
  })

  it('shows no connection card when it is connected', async () => {
    routes['GET /api/panel/chat/connection'] = json({ connected: true, login: { status: 'idle' } })
    render(tree())
    fireEvent.keyDown(screen.getByRole('button', { name: 'Modelo' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /ChatGPT/ }))
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/panel/chat/connection')).toBe(true),
    )
    expect(screen.queryByLabelText(ptBR.chatgpt.label)).toBeNull()
  })
})

describe('creating an issue when the model cannot answer', () => {
  const repository = 'getloopscale/factory-sandbox'
  const url = 'https://github.com/getloopscale/factory-sandbox/issues/42'
  const request = text(
    'u',
    'user',
    'Create a small issue titled “Improve README welcome” in ' + repository,
  )
  beforeEach(() => {
    agent.status = 'error'
    agent.thread = [request]
    routes['GET /api/panel/repositories'] = json({
      repositories: [
        { fullName: 'o/other', enabled: true },
        { fullName: repository, enabled: true },
      ],
    })
  })

  const recover = () => screen.queryByRole('button', { name: ptBR.chat.createManually })
  const writes = () => calls.filter((c) => c.url === '/api/panel/jobs')

  async function openMenu(copy: typeof en = ptBR) {
    fireEvent.keyDown(screen.getByRole('button', { name: copy.composer.moreActions }), {
      key: 'Enter',
    })
    return screen.findByRole('menu')
  }

  async function chooseIssue(copy: typeof en = ptBR) {
    await openMenu(copy)
    fireEvent.click(screen.getByRole('menuitem', { name: copy.chat.useLastMessage }))
  }

  it.each(['error', 'done'] as const)(
    'keeps unrelated failures unchanged after %s',
    async (status) => {
      agent.status = status
      agent.thread = [text('u', 'user', 'How is the factory?')]
      render(tree())
      expect(
        screen.getByText(status === 'error' ? ptBR.chat.failedHint : ptBR.chat.noAnswer),
      ).toBeDefined()
      expect(recover()).toBeNull()
      expect(screen.queryByText(ptBR.chat.checkIssue)).toBeNull()
      await openMenu()
      expect(screen.getAllByRole('menuitem')[0].textContent).toBe(ptBR.composer.startIssue.label)
    },
  )

  it.each([
    '  Create an issue in other/project  ',
    'Create an issue titled X',
    'Open issue #42',
    'First line\nNova mensagem do dono:\nLast line',
  ])('uses the exact message as the body and leaves the title empty for %s', async (message) => {
    agent.thread = []
    agent.status = 'idle'
    const view = render(tree())
    const box = screen.getByLabelText(ptBR.composer.message)
    fireEvent.change(box, { target: { value: message } })
    fireEvent.keyDown(box, { key: 'Enter' })
    agent.thread = [text('u', 'user', agent.send.mock.calls[0][0].message)]
    agent.status = 'error'
    view.rerender(tree())
    await chooseIssue()
    fireEvent.click(recover()!)
    expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe('')
    expect((screen.getByLabelText(ptBR.newJob.titleField) as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText(ptBR.newJob.bodyField) as HTMLTextAreaElement).value).toBe(
      message,
    )
    expect(
      screen.getByRole('checkbox', { name: ptBR.newJob.startNow }).getAttribute('aria-checked'),
    ).toBe('false')
    expect(paths[0]).toBe('/api/agents/chat')
    expect(paths).not.toContain('/api/agents/chat-codex')
    expect(calls.some((call) => call.url === '/api/panel/chat/connection')).toBe(false)
    expect(writes()).toHaveLength(0)
  })

  it('keeps the repository selected in this chat for the next draft', async () => {
    const view = render(tree())
    await chooseIssue()
    fireEvent.click(recover()!)
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: repository } })
    fireEvent.click(screen.getByRole('button', { name: ptBR.newJob.close }))
    const message = 'Create an issue in o/other'
    agent.thread = [request, text('next', 'user', message)]
    view.rerender(tree())
    expect(recover()).toBeNull()
    expect(screen.queryByText(ptBR.chat.checkIssue)).toBeNull()
    await chooseIssue()
    fireEvent.click(recover()!)
    expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe(repository)
    expect(screen.getByDisplayValue(message)).toBeDefined()
  })

  it('defaults to the only enabled repository when the chat has no selection', async () => {
    routes['GET /api/panel/repositories'] = json({
      repositories: [
        { fullName: repository, enabled: false },
        { fullName: 'o/other', enabled: true },
      ],
    })
    render(tree())
    await chooseIssue()
    fireEvent.click(recover()!)
    expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe('o/other')
  })

  it.each([
    ['en', en],
    ['pt-BR', ptBR],
  ] as const)('offers recovery on explicit request in %s', async (language, copy) => {
    window.localStorage.setItem(LANGUAGE_KEY, language)
    try {
      agent.thread = [text('u', 'user', copy.composer.startIssue.text + repository)]
      render(tree())
      expect(screen.queryByText(copy.chat.checkIssue)).toBeNull()
      await chooseIssue(copy)
      expect(screen.getByText(copy.chat.checkIssue)).toBeDefined()
      fireEvent.click(screen.getByRole('button', { name: copy.chat.createManually }))
      expect(
        await screen.findByDisplayValue(copy.composer.startIssue.text + repository),
      ).toBeDefined()
    } finally {
      window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    }
  })

  async function review() {
    await chooseIssue()
    fireEvent.click(recover()!)
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: repository } })
    fireEvent.change(screen.getByLabelText(ptBR.newJob.titleField), {
      target: { value: 'Improve README welcome' },
    })
    fireEvent.change(screen.getByLabelText(ptBR.newJob.bodyField), {
      target: { value: 'Reviewed body' },
    })
  }

  it.each(['error', 'done'] as const)('confirms one reviewed issue after %s', async (status) => {
    agent.status = status
    routes['POST /api/panel/jobs'] = json({ number: 42, url, started: false })
    render(tree())
    await review()
    expect(writes()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: ptBR.newJob.create }))
    const link = await screen.findByRole('link', { name: ptBR.chat.issueCreated + ' #42' })
    expect(link.getAttribute('href')).toBe(url)
    expect(writes()).toEqual([
      {
        method: 'POST',
        url: '/api/panel/jobs',
        body: {
          repository,
          title: 'Improve README welcome',
          body: 'Reviewed body',
          start: false,
          needsApproval: false,
        },
      },
    ])
    expect(recover()).toBeNull()
    expect(screen.queryByText(ptBR.chat.noAnswer)).toBeNull()
    await openMenu()
    expect(screen.queryByRole('menuitem', { name: ptBR.chat.useLastMessage })).toBeNull()
  })

  it('offers recovery when a stream fails after partial text', async () => {
    agent.status = 'streaming'
    agent.thread = [request, text('a', 'assistant', 'Checking...')]
    const view = render(tree())
    expect(recover()).toBeNull()
    agent.status = 'error'
    view.rerender(tree())
    await chooseIssue()
    expect(recover()).toBeTruthy()
    expect(await screen.findByText(/Checking/)).toBeDefined()
    agent.status = 'done'
    view.rerender(tree())
    expect(recover()).toBeNull()
  })

  it.each(['output-denied', 'output-available'])(
    'respects a terminal action after partial text (%s)',
    async (state) => {
      agent.thread = [
        request,
        text('a', 'assistant', 'Checking...'),
        {
          id: 'tool',
          role: 'assistant',
          parts: [{ type: 'dynamic-tool', toolName: 'start_job', state }],
        },
      ]
      render(tree())
      expect(recover()).toBeNull()
      await openMenu()
      expect(screen.queryByRole('menuitem', { name: ptBR.chat.useLastMessage })).toBeNull()
    },
  )

  it('keeps the draft on a failed write without claiming success', async () => {
    routes['POST /api/panel/jobs'] = () =>
      new Response(JSON.stringify({ message: 'GitHub unavailable' }), { status: 503 })
    render(tree())
    await review()
    fireEvent.click(screen.getByRole('button', { name: ptBR.newJob.create }))
    expect(await screen.findByText('GitHub unavailable')).toBeDefined()
    expect(screen.getByDisplayValue('Improve README welcome')).toBeDefined()
    expect(screen.queryByText(/Issue criada/)).toBeNull()
  })

  it('does not offer another issue for a pending or completed action or a later unrelated failure', () => {
    agent.pendingApprovals = [{ approvalId: '1', toolName: 'start_job' }]
    const view = render(tree())
    expect(recover()).toBeNull()
    agent.pendingApprovals = []
    agent.thread = [
      request,
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'tool-start_job',
            state: 'output-available',
            output: 'Opened ' + url + ' and started the factory on it.',
          },
        ],
      },
    ]
    view.rerender(tree())
    expect(recover()).toBeNull()
    agent.thread = [request, text('u2', 'user', 'How is the factory?')]
    view.rerender(tree())
    expect(recover()).toBeNull()
    expect(screen.queryByText(ptBR.chat.checkIssue)).toBeNull()
    expect(screen.getByText(ptBR.chat.failedHint)).toBeDefined()
  })
})
