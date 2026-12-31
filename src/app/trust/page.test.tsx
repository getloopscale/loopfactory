// @vitest-environment jsdom
import { cleanup, render as rtlRender, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TrustView } from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import Page from './page'

const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

const VIEW: TrustView = {
  state: 'answered',
  reason: null,
  violations: [
    {
      id: 'v1',
      policy: 'pii',
      severity: 'high',
      blocked: false,
      at: '2026-12-30T10:00:00Z',
      conversationId: 'loopfactory:pass:11',
      task: { id: 9, repository: 'o/r', issueNumber: 42 },
    },
    {
      id: 'v2',
      policy: 'jailbreak',
      severity: null,
      blocked: true,
      at: null,
      conversationId: 'loopfactory:chat:c1',
      task: null,
    },
  ],
  themes: [{ name: 'billing', count: 3 }],
  trends: [
    { period: '2026-12-30', conversations: 5, violations: 2, sentiment: 0.4, intents: { ask: 3 } },
  ],
}

const UNKNOWN: TrustView = {
  state: 'unknown',
  reason: 'GET http://127.0.0.1/v1/trust/policy-violations answered 503',
  violations: [],
  themes: [],
  trends: [],
}

const urls: string[] = []
const serve = (view: TrustView) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(String(url))
      return Response.json(view)
    }),
  )

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  urls.length = 0
})

describe('the Trust page (#1959)', () => {
  it('renders the violations, themes and trends the trust layer found', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(VIEW)
    render(<Page />)

    const violations = within(await screen.findByRole('list', { name: en.trust.violations }))
    expect(violations.getByText('pii')).toBeTruthy()
    expect(violations.getByText('jailbreak')).toBeTruthy()
    expect(violations.getByText(en.trust.notBlocked)).toBeTruthy()
    expect(violations.getByText(en.trust.blocked)).toBeTruthy()
    expect(violations.getByText(en.trust.noTask)).toBeTruthy()
    const themes = within(screen.getByRole('list', { name: en.trust.themes }))
    expect(themes.getByText('billing')).toBeTruthy()
    expect(themes.getByText(en.trust.conversations(3))).toBeTruthy()
    const trends = within(screen.getByRole('list', { name: en.trust.trends }))
    expect(trends.getByText('2026-12-30')).toBeTruthy()
    expect(trends.getByText(en.trust.sentiment('0.40'))).toBeTruthy()
    expect(urls.some((u) => u.includes('/api/panel/trust'))).toBe(true)
  })

  it('links a violation to the task its conversation names', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(VIEW)
    render(<Page />)

    const row = (await screen.findByText('pii')).closest('a')
    expect(row?.getAttribute('href')).toBe('/tasks/9')
    expect(within(row!).getByText('o/r#42')).toBeTruthy()
    expect(screen.getByText('jailbreak').closest('a')).toBeNull()
  })

  it('says unknown, with why, when the trust layer is down', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(UNKNOWN)
    render(<Page />)

    expect(await screen.findByText(en.trust.unknown)).toBeTruthy()
    expect(screen.getByText(en.trust.unknownWhy(UNKNOWN.reason!))).toBeTruthy()
    expect(screen.queryByRole('list', { name: en.trust.violations })).toBeNull()
  })

  it('says the trust layer is off', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve({ ...UNKNOWN, state: 'off', reason: null })
    render(<Page />)
    expect(await screen.findByText(en.trust.off)).toBeTruthy()
  })

  it('speaks Portuguese', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    serve(UNKNOWN)
    render(<Page />)
    expect(await screen.findByText(ptBR.trust.unknown)).toBeTruthy()
    expect(screen.getByRole('heading', { name: ptBR.trust.heading })).toBeTruthy()
  })
})
