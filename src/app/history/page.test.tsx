// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import Page from './page'

window.localStorage.setItem(LANGUAGE_KEY, 'en')
const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const on = { enabled: true, variable: 'FACTORY_TRACE_BASE_URL' }

function search() {
  fireEvent.change(screen.getByLabelText(en.history.search), { target: { value: 'needle' } })
  fireEvent.click(screen.getByRole('button', { name: en.history.submit }))
}

describe('the history page', () => {
  it('says search is not set up and asks the owner to contact their administrator', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer({ enabled: false, variable: 'FACTORY_TRACE_BASE_URL' })),
    )
    render(<Page />)
    await screen.findByText(en.history.off)
    expect(screen.queryByText(/FACTORY_TRACE_BASE_URL/)).toBeNull()
    expect(screen.queryByText(/\bSet\b/)).toBeNull()
    expect(screen.queryByRole('button', { name: en.history.submit })).toBeNull()
  })

  it('shows a result with its links', async () => {
    const result = {
      taskId: 4,
      issueNumber: 12,
      displayIdentifier: null,
      title: 'Fix it',
      repository: 'o/r',
      runId: 9,
      role: 'builder',
      attempt: 2,
      at: null,
      costUsd: 0.5,
      inputPreview: 'in text',
      outputPreview: 'out text',
      traceUrl: 'http://lt/traces/abc',
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/status')
          ? answer(on)
          : answer({ enabled: true, results: [result], page: 1, hasMore: false }),
      ),
    )
    render(<Page />)
    search()
    await screen.findByText(/Fix it/)
    expect(screen.getByText(/out text/)).toBeTruthy()
    expect(screen.getByRole('link', { name: en.history.openTask }).getAttribute('href')).toBe(
      '/tasks/4?pass=9',
    )
    expect(screen.getByRole('link', { name: en.history.openTrace }).getAttribute('href')).toBe(
      'http://lt/traces/abc',
    )
  })

  it('says Looptrace did not answer on a 502', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/status')
          ? answer(on)
          : answer({ error: 'trace_unavailable', message: 'down' }, 502),
      ),
    )
    render(<Page />)
    search()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(en.history.unavailable))
  })

  describe('answers that arrive out of order', () => {
    const item = (title: string) => ({
      taskId: 4,
      issueNumber: 12,
      displayIdentifier: null,
      title,
      repository: 'o/r',
      runId: 9,
      role: 'builder',
      attempt: null,
      at: null,
      costUsd: null,
      inputPreview: 'in',
      outputPreview: 'out',
      traceUrl: null,
    })
    function deferred() {
      const pages = new Map<string, (r: Response) => void>()
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) => {
          if (url.includes('/status')) return Promise.resolve(answer(on))
          const page = new URL(url, 'http://x').searchParams.get('page')!
          return new Promise<Response>((resolve) => pages.set(page, resolve))
        }),
      )
      return pages
    }
    const results = (title: string) => ({
      enabled: true,
      results: [item(title)],
      page: 1,
      hasMore: true,
    })

    async function twoClicksOnNext(pages: Map<string, (r: Response) => void>) {
      render(<Page />)
      await screen.findByLabelText(en.history.search)
      search()
      await waitFor(() => expect(pages.has('1')).toBe(true))
      pages.get('1')!(answer(results('Page one')))
      await screen.findByText(/Page one/)
      fireEvent.click(screen.getByRole('button', { name: en.history.next }))
      fireEvent.click(screen.getByRole('button', { name: en.history.next }))
      await waitFor(() => expect(pages.has('3')).toBe(true))
      expect(screen.getByText(en.history.page(3))).toBeTruthy()
    }

    it('shows the list of the last request made', async () => {
      const pages = deferred()
      await twoClicksOnNext(pages)
      pages.get('3')!(answer(results('Page three')))
      await screen.findByText(/Page three/)
      pages.get('2')!(answer(results('Page two')))
      await new Promise((r) => setTimeout(r, 20))
      expect(screen.queryByText(/Page two/)).toBeNull()
      expect(screen.getByText(/Page three/)).toBeTruthy()
    })

    it('lets no older failure clear the latest list or show its error', async () => {
      const pages = deferred()
      await twoClicksOnNext(pages)
      pages.get('3')!(answer(results('Page three')))
      await screen.findByText(/Page three/)
      pages.get('2')!(answer({ error: 'trace_unavailable', message: 'down' }, 502))
      await new Promise((r) => setTimeout(r, 20))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByText(/Page three/)).toBeTruthy()
    })
  })
})
