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

  it.each([
    [
      'en',
      en,
      'error',
      'Could you please create an issue titled "Fix login" in o/other?',
      'Open issue 42 to see the comments',
    ],
    [
      'pt-BR',
      ptBR,
      'done',
      'Você pode, por favor, criar uma issue em o/other?\nTítulo: Fix login\nCorpo: Compare em other/project',
      'Abra a issue 42 para ler os comentários',
    ],
  ] as const)(
    'offers an editable default-model draft only for creation in %s',
    async (language, copy, status, prompt, unrelated) => {
      window.localStorage.setItem(LANGUAGE_KEY, language)
      try {
        agent.thread = [text('u', 'user', unrelated)]
        const view = render(tree())
        expect(screen.queryByRole('button', { name: copy.chat.createManually })).toBeNull()
        expect(screen.getByText(copy.chat.failedHint)).toBeDefined()

        agent.status = status
        agent.thread = [text('u2', 'user', prompt)]
        view.rerender(tree())
        fireEvent.click(screen.getByRole('button', { name: copy.chat.createManually }))
        const title = await screen.findByDisplayValue('Fix login')
        expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('o/other')
        expect(
          (screen.getByRole('checkbox', { name: copy.newJob.startNow }) as HTMLInputElement)
            .checked,
        ).toBe(false)
        fireEvent.change(title, { target: { value: 'Reviewed title' } })
        expect(screen.getByDisplayValue('Reviewed title')).toBeDefined()
        expect(paths[0]).toBe('/api/agents/chat')
        expect(paths).not.toContain('/api/agents/chat-codex')
        expect(calls.some((call) => call.url === '/api/panel/chat/connection')).toBe(false)
        expect(writes()).toHaveLength(0)
      } finally {
        window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
      }
    },
  )

  it.each([
    ['en', en],
    ['pt-BR', ptBR],
  ] as const)('offers recovery for the %s composer starter', (language, copy) => {
    window.localStorage.setItem(LANGUAGE_KEY, language)
    try {
      agent.thread = [text('u', 'user', copy.composer.startIssue.text + repository)]
      render(tree())
      expect(screen.getByRole('button', { name: copy.chat.createManually })).toBeDefined()
    } finally {
      window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    }
  })

  it.each([
    ['en', en, '500 errors in ', 'Open issue in o/repo number 42'],
    ['pt-BR', ptBR, '404 em ', 'Abra a issue em o/repo número 42'],
  ] as const)(
    'distinguishes numeric descriptions from issue numbers in %s',
    (language, copy, description, existing) => {
      window.localStorage.setItem(LANGUAGE_KEY, language)
      try {
        agent.thread = [text('u', 'user', copy.composer.startIssue.text + description + repository)]
        const view = render(tree())
        expect(screen.getByRole('button', { name: copy.chat.createManually })).toBeDefined()
        agent.thread = [text('u2', 'user', existing)]
        view.rerender(tree())
        expect(screen.queryByRole('button', { name: copy.chat.createManually })).toBeNull()
        expect(screen.getByText(copy.chat.failedHint)).toBeDefined()
      } finally {
        window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
      }
    },
  )

  it.each([
    ['error', 'Create a new issue 404 page missing in '],
    ['done', 'Crie uma nova issue 500 ao fazer login em '],
  ] as const)(
    'offers a draft for numeric problem descriptions after %s',
    async (status, prompt) => {
      agent.status = status
      agent.thread = [text('u', 'user', prompt + repository)]
      render(tree())
      fireEvent.click(recover()!)
      expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe(repository)
      expect(writes()).toHaveLength(0)
    },
  )

  it.each(['error', 'done'] as const)('confirms one reviewed issue after %s', async (status) => {
    agent.status = status
    routes['POST /api/panel/jobs'] = json({ number: 42, url, started: false })
    render(tree())
    fireEvent.click(recover()!)
    expect(await screen.findByDisplayValue('Improve README welcome')).toBeDefined()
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
          body: '',
          start: false,
        },
      },
    ])
    expect(recover()).toBeNull()
    expect(screen.queryByText(ptBR.chat.noAnswer)).toBeNull()
  })

  it('opens an editable draft with the destination after the body and start unchecked', async () => {
    agent.thread = [
      text(
        'u',
        'user',
        'Create an issue titled Fix login with body "Update docs" in the repository ' + repository,
      ),
    ]
    render(tree())
    fireEvent.click(recover()!)
    const title = await screen.findByDisplayValue('Fix login')
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe(repository)
    expect(
      (screen.getByRole('checkbox', { name: ptBR.newJob.startNow }) as HTMLInputElement).checked,
    ).toBe(false)
    fireEvent.change(title, { target: { value: 'Updated title' } })
    expect(screen.getByDisplayValue('Updated title')).toBeDefined()
    expect(writes()).toHaveLength(0)
  })

  it.each(['', 'o/other'])(
    'never lets body prose change the reviewed destination "%s"',
    async (target) => {
      const destination = target ? ' in ' + target : ''
      agent.thread = [
        text(
          'u',
          'user',
          'Create an issue' +
            destination +
            ' titled Fix login with body: Compare in the repository ' +
            repository,
        ),
      ]
      render(tree())
      fireEvent.click(recover()!)
      const select = (await screen.findByRole('combobox')) as HTMLSelectElement
      expect(select.value).toBe(target)
      expect(screen.getByDisplayValue('Fix login')).toBeDefined()
      expect(
        (screen.getByRole('button', { name: ptBR.newJob.create }) as HTMLButtonElement).disabled,
      ).toBe(!target)
      expect(writes()).toHaveLength(0)
    },
  )

  it.each(['', 'o/other'])(
    'keeps the destination "%s" when body prose starts with a quote',
    async (target) => {
      const destination = target ? ' in ' + target : ''
      agent.thread = [
        text(
          'u',
          'user',
          'Create an issue' +
            destination +
            ' titled Fix login with body: "Sign in" on mobile fails in the repository ' +
            repository,
        ),
      ]
      render(tree())
      fireEvent.click(recover()!)
      const select = (await screen.findByRole('combobox')) as HTMLSelectElement
      expect(select.value).toBe(target)
      expect(screen.getByDisplayValue('Fix login')).toBeDefined()
      expect(writes()).toHaveLength(0)
    },
  )

  it.each([
    'Create an issue in o/other with body: Update docs, with title "Fix login"',
    'Crie uma issue em o/other com descrição: Atualize os testes e com o título "Fix login"',
  ])('recovers an editable title after the description in %s', async (prompt) => {
    agent.thread = [text('u', 'user', prompt)]
    render(tree())
    fireEvent.click(recover()!)
    const select = (await screen.findByRole('combobox')) as HTMLSelectElement
    expect(select.value).toBe('o/other')
    const title = screen.getByDisplayValue('Fix login')
    fireEvent.change(title, { target: { value: 'Review login' } })
    expect(screen.getByDisplayValue('Review login')).toBeDefined()
    expect(
      (screen.getByRole('checkbox', { name: ptBR.newJob.startNow }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(writes()).toHaveLength(0)
  })

  it.each([
    'Create an issue in o/other titled Fix login\nBody: Paste this config\n```\nRepository: getloopscale/factory-sandbox\nTitle: Example\n```',
    'Create an issue\nRepository: o/other, Title: Fix login, Body: Test it',
  ])('keeps the requested fields editable after a model failure for %s', async (prompt) => {
    agent.thread = [text('u', 'user', prompt)]
    render(tree())
    fireEvent.click(recover()!)
    const select = (await screen.findByRole('combobox')) as HTMLSelectElement
    expect(select.value).toBe('o/other')
    const title = screen.getByDisplayValue('Fix login')
    fireEvent.change(title, { target: { value: 'Reviewed' } })
    expect(screen.getByDisplayValue('Reviewed')).toBeDefined()
    expect(
      (screen.getByRole('checkbox', { name: ptBR.newJob.startNow }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(writes()).toHaveLength(0)
  })

  it('keeps the full title when the owner names the repository after a quoted body', async () => {
    agent.thread = [
      text(
        'u',
        'user',
        'Create an issue titled Fix docs in getloopscale/factory-sandbox\nBody: "Paste this\nTitle: Example\nRepository: getloopscale/factory-sandbox\ninto the editor"\nRepository: o/other',
      ),
    ]
    render(tree())
    fireEvent.click(recover()!)
    const select = (await screen.findByRole('combobox')) as HTMLSelectElement
    expect(select.value).toBe('o/other')
    const title = screen.getByDisplayValue('Fix docs in getloopscale/factory-sandbox')
    fireEvent.change(title, { target: { value: 'Reviewed docs' } })
    expect(screen.getByDisplayValue('Reviewed docs')).toBeDefined()
    expect(
      (screen.getByRole('checkbox', { name: ptBR.newJob.startNow }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(writes()).toHaveLength(0)
  })

  it('offers recovery when a stream fails after partial text', async () => {
    agent.status = 'streaming'
    agent.thread = [request, text('a', 'assistant', 'Checking...')]
    const view = render(tree())
    expect(recover()).toBeNull()
    agent.status = 'error'
    view.rerender(tree())
    expect(recover()).toBeTruthy()
    expect(await screen.findByText(/Checking/)).toBeDefined()
    agent.status = 'done'
    view.rerender(tree())
    expect(recover()).toBeNull()
  })

  it.each(['output-denied', 'output-available'])(
    'respects a terminal action after partial text (%s)',
    (state) => {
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
    },
  )

  it('keeps the draft on a failed write without claiming success', async () => {
    routes['POST /api/panel/jobs'] = () =>
      new Response(JSON.stringify({ message: 'GitHub unavailable' }), { status: 503 })
    render(tree())
    fireEvent.click(recover()!)
    await screen.findByDisplayValue('Improve README welcome')
    fireEvent.click(screen.getByRole('button', { name: ptBR.newJob.create }))
    expect(await screen.findByText('GitHub unavailable')).toBeDefined()
    expect(screen.getByDisplayValue('Improve README welcome')).toBeDefined()
    expect(screen.queryByText(/Issue criada/)).toBeNull()
  })

  it('does not offer another issue for a pending or completed action or a later unrelated request', () => {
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
    expect(screen.getByText(ptBR.chat.failedHint)).toBeDefined()
  })
})
