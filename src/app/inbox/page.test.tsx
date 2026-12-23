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
import { MemoryRouter, useLocation, useNavigationType } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import Page from './page'

window.localStorage.setItem(LANGUAGE_KEY, 'en')
const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const item = (id: number) => ({
  task: {
    id,
    repository: 'o/r',
    issueNumber: id,
    title: `Task ${id}`,
    stage: 'review',
    costUsd: 0,
  },
  kind: 'review',
  summary: `summary ${id}`,
  at: new Date().toISOString(),
})

/** An inbox whose list the test changes, and the address the router holds. */
function wide(entry = '/inbox') {
  const list = { items: [item(1), item(2)] }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      String(url).includes('/api/panel/inbox')
        ? Response.json(list)
        : // The pane's own read answers with the task it asked for, which is how the test sees it.
          Response.json({ message: `pane of ${String(url).split('/').pop()}` }, { status: 404 }),
    ),
  )
  const at = { search: '', type: '' }
  function Where() {
    const location = useLocation()
    const navigation = useNavigationType()
    at.search = location.search
    at.type = navigation
    return null
  }
  rtlRender(
    <MemoryRouter initialEntries={[entry]}>
      <Page />
      <Where />
    </MemoryRouter>,
    { wrapper: CopyProvider },
  )
  return { list, at }
}

const pane = () => screen.findByText(/^pane of /).then((node) => node.textContent)

describe('the inbox', () => {
  it("shows the coordinator's reason for an escalated task", async () => {
    const task = {
      id: 1,
      repository: 'o/r',
      issueNumber: 2,
      title: 'T',
      stage: 'handoff',
      costUsd: 0,
    }
    vi.stubGlobal(
      'fetch',
      // The inbox opens its first task beside the list, so the task's own read gets an answer of its own.
      vi.fn(async (url: string) =>
        String(url).includes('/api/panel/inbox')
          ? Response.json({
              items: [
                {
                  task,
                  kind: 'handoff',
                  summary: 'three attempts',
                  coordinatorReason: 'no way on',
                  at: new Date().toISOString(),
                },
              ],
            })
          : Response.json({ error: 'not found' }, { status: 404 }),
      ),
    )
    render(<Page />)
    expect(await screen.findByText(/no way on/)).toBeTruthy()
  })

  it('lists a task twice when it waits for a stage and a red watch, each row its own', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const list = {
      items: [
        { ...item(1), kind: 'review', summary: 'the stage' },
        { ...item(1), kind: 'main_red', summary: 'the watch' },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).includes('/api/panel/inbox')
          ? Response.json(list)
          : Response.json({ error: 'not found' }, { status: 404 }),
      ),
    )
    render(<Page />)
    expect(await screen.findByText('the stage')).toBeDefined()
    expect(screen.getByText('the watch')).toBeDefined()
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/)
    errors.mockRestore()
  })

  it('shows a queue no worker takes, with its finding and the way to Health (#1253)', async () => {
    const detail =
      '1 queued run of o/r, none started for 15 minutes: no run started in any repository for 15 minutes: check that the workers are running'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          items: [],
          alerts: [],
          queues: [
            {
              cause: 'workers',
              repository: 'o/r',
              taskId: 7,
              detail,
              since: new Date().toISOString(),
            },
          ],
        }),
      ),
    )
    render(<Page />)
    const title = await screen.findByText('No worker takes the queued runs')
    expect(title.closest('a')?.getAttribute('href')).toBe('/health')
    expect(screen.getByText(detail)).toBeDefined()
    expect(screen.getByText(/Check that the workers are running/)).toBeDefined()
    expect(screen.queryByText('Nothing waits for you.')).toBeNull()
  })

  it('shows a queue the sandbox provider holds, with what to do on its account (#1356)', async () => {
    const detail =
      '29 queued runs of o/r wait for the sandbox provider, refused for 20 minutes: the sandbox provider refused for credit or spending (402); runs start again once it accepts'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          items: [],
          alerts: [],
          queues: [
            {
              cause: 'provider',
              repository: 'o/r',
              taskId: 7,
              detail,
              since: new Date().toISOString(),
            },
          ],
        }),
      ),
    )
    render(<Page />)
    const title = await screen.findByText('The sandbox provider refuses new sandboxes')
    expect(title.closest('a')?.getAttribute('href')).toBe('/health')
    expect(screen.getByText(detail)).toBeDefined()
    expect(screen.getByText(/Add credit or raise the spending limit/)).toBeDefined()
    expect(screen.queryByText('No worker takes the queued runs')).toBeNull()
  })

  it('offers the notification button', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ items: [] })),
    )
    vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn() })
    render(<Page />)
    expect(screen.getByRole('button', { name: 'Notify me' })).toBeDefined()
  })

  it('keeps the first task beside the list when it leaves the list (#892)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { list, at } = wide()
    await waitFor(() => expect(at.search).toBe('?task=1'))
    expect(await pane()).toBe('pane of 1')
    list.items = [item(2)]
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(screen.queryByText('summary 1')).toBeNull()
    expect(await pane()).toBe('pane of 1')
  })

  it('writes the first task to the address by replacing the entry, keeping the rest', async () => {
    const { at } = wide('/inbox?x=y')
    await waitFor(() => expect(at.search).toBe('?x=y&task=1'))
    expect(at.type).toBe('REPLACE')
  })

  it('leaves a task the address already names', async () => {
    const { at } = wide('/inbox?task=2')
    await screen.findByText('summary 1')
    expect(at.search).toBe('?task=2')
    expect(await pane()).toBe('pane of 2')
  })

  it('opens another task the owner picks', async () => {
    const { at } = wide()
    // The first task goes into the address in an effect after the list renders. A click before that effect ran
    // was undone by it, which failed this test on a slow runner.
    await waitFor(() => expect(at.search).toBe('?task=1'))
    fireEvent.click(await screen.findByText('Task 2'))
    expect(at.search).toBe('?task=2')
    expect(await pane()).toBe('pane of 2')
  })
})
