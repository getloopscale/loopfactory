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
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Agent = {
  thread: { id: string; role: string; parts: unknown[] }[]
  status: 'idle' | 'streaming' | 'done' | 'error'
  error: Error | undefined
  pendingApprovals: { approvalId: string; toolName?: string; input?: unknown }[]
  send: ReturnType<typeof vi.fn>
  reset: ReturnType<typeof vi.fn>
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
  reset: vi.fn(() => {
    agent.thread = []
    agent.status = 'idle'
    agent.error = undefined
  }),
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
        <Routes>
          <Route path="/" element={<ChatView />} />
          <Route path="/chat/:chatId" element={<Kept />} />
        </Routes>
        <Where />
      </ChatsProvider>
    </MemoryRouter>
  )

  const request = text('u', 'user', 'Abra uma issue em getloopscale/factory-sandbox')
  function firstTurn(id: string) {
    routes['POST /api/panel/chats'] = json({ id })
    routes[`PUT /api/panel/chats/${id}/messages`] = json({ id })
    agent.thread = [request]
    agent.status = 'streaming'
    return render(pages())
  }

  // AgentClient keeps completed turns but replaces the failed user message and partial answer.
  function retry(id: string, body: string) {
    agent.send.mockImplementationOnce(({ message }: { message: string }) => {
      if (agent.status === 'error') {
        const lastRequest = agent.thread.map((m) => m.role).lastIndexOf('user')
        agent.thread = agent.thread.slice(0, lastRequest)
      }
      agent.thread = [...agent.thread, text(id, 'user', message)]
      agent.status = 'streaming'
      agent.error = undefined
    })
    const box = screen.getByLabelText(ptBR.composer.message)
    fireEvent.change(box, { target: { value: body } })
    fireEvent.keyDown(box, { key: 'Enter' })
  }

  const lastSave = () => calls.filter((c) => c.method === 'PUT').at(-1)?.body

  it('keeps the first failed answer visible after saving the conversation', async () => {
    const view = firstTurn('failed')
    agent.status = 'error'
    agent.error = new Error('sem chave')
    await act(async () => view.rerender(pages()))
    expect(calls.some((c) => c.method === 'PUT')).toBe(true)
    expect(screen.getByLabelText('where').textContent).toBe('/')
    expect(screen.getByText(/sem chave/)).toBeDefined()
    expect(screen.getByText(/factory-sandbox/)).toBeDefined()

    retry('u2', 'Tente outra vez')
    const answer = text('a', 'assistant', 'Pronto.')
    agent.status = 'done'
    agent.thread = [...agent.thread, answer]
    await act(async () => view.rerender(pages()))
    expect(lastSave()).toEqual({
      messages: [request, text('u2', 'user', 'Tente outra vez'), answer],
    })
    expect(screen.getByLabelText('where').textContent).toBe('/chat/failed')
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    agent = fresh()
    view.rerender(pages())
    expect(screen.getAllByText(/factory-sandbox/)).toHaveLength(1)
    expect(screen.getAllByText('Tente outra vez')).toHaveLength(1)
  })

  it('keeps previous turns and partial replies exactly once across consecutive failures', async () => {
    const view = firstTurn('repeated')
    const earlier = [text('old', 'user', 'Oi'), text('reply', 'assistant', 'Olá')]
    const partial = text('partial', 'assistant', 'Vou verificar')
    agent.thread = [...earlier, request, partial]
    agent.status = 'error'
    await act(async () => view.rerender(pages()))
    retry('u2', 'Segunda tentativa')
    agent.status = 'error'
    await act(async () => view.rerender(pages()))
    retry('u3', 'Terceira tentativa')
    const answer = text('a', 'assistant', 'Pronto.')
    agent.thread = [...agent.thread, answer]
    agent.status = 'done'
    await act(async () => view.rerender(pages()))
    expect(lastSave()).toEqual({
      messages: [
        ...earlier,
        request,
        partial,
        text('u2', 'user', 'Segunda tentativa'),
        text('u3', 'user', 'Terceira tentativa'),
        answer,
      ],
    })
  })

  it('finishes saving the failed turn before replacing the transcript with the retry', async () => {
    const view = firstTurn('slow')
    let finish!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => {
      finish = resolve
    })
    routes['PUT /api/panel/chats/slow/messages'] = () => pending
    agent.status = 'error'
    await act(async () => view.rerender(pages()))
    retry('u2', 'Outra tentativa')
    const answer = text('a', 'assistant', 'Pronto.')
    agent.thread = [...agent.thread, answer]
    agent.status = 'done'
    await act(async () => view.rerender(pages()))
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
    routes['PUT /api/panel/chats/slow/messages'] = json({ id: 'slow' })
    await act(async () => finish(json({ id: 'slow' })()))
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2)
    expect(lastSave()).toEqual({
      messages: [request, text('u2', 'user', 'Outra tentativa'), answer],
    })
    expect(screen.getByLabelText('where').textContent).toBe('/chat/slow')
  })

  it('explains a completed turn with no visible answer', async () => {
    const view = firstTurn('empty')
    agent.thread = [
      text('old', 'assistant', 'Resposta anterior'),
      request,
      { id: 'a', role: 'assistant', parts: [{ type: 'tool-start_job', state: 'output-error' }] },
    ]
    agent.status = 'done'
    await act(async () => view.rerender(pages()))
    expect(calls.some((c) => c.method === 'PUT')).toBe(true)
    expect(screen.getByRole('alert').textContent).toBe(ptBR.chat.noAnswer)
    expect(screen.getByLabelText('where').textContent).toBe('/')
  })

  it('keeps the start_job approval available on the first turn', async () => {
    const view = firstTurn('approval')
    agent.pendingApprovals = [
      {
        approvalId: 'issue',
        toolName: 'start_job',
        input: { repository: 'getloopscale/factory-sandbox', title: 'Note', body: 'Add a note' },
      },
    ]
    view.rerender(pages())
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /aprovar/i }))
    expect(agent.approve).toHaveBeenCalledWith('issue', { approved: true })
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
    agent.pendingApprovals = []
    agent.status = 'done'
    agent.thread = [
      request,
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'tool-start_job',
            state: 'output-available',
            output:
              'Opened https://github.com/getloopscale/factory-sandbox/issues/42 and started the factory on it.',
          },
        ],
      },
    ]
    view.rerender(pages())
    await waitFor(() => expect(screen.getByLabelText('where').textContent).toBe('/chat/approval'))
  })

  it('does not warn about an answer the owner stopped', async () => {
    routes['GET /api/panel/chats/stopped'] = json({ chat: { model: 'openrouter' }, messages: [] })
    routes['PUT /api/panel/chats/stopped/messages'] = json({ id: 'stopped' })
    agent.thread = [request]
    agent.status = 'streaming'
    const view = render(tree('stopped'))
    fireEvent.click(await screen.findByRole('button', { name: 'Parar' }))
    agent.status = 'done'
    await act(async () => view.rerender(tree('stopped')))
    expect(calls.some((c) => c.method === 'PUT')).toBe(true)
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
