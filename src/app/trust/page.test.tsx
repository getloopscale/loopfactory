// @vitest-environment jsdom
import { cleanup, render as rtlRender, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TrustBoard } from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import Page from './page'

window.localStorage.setItem(LANGUAGE_KEY, 'en')
const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

const c = en.trust

const serve = (board: Partial<TrustBoard>) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        state: 'answered',
        reason: null,
        violations: [],
        themes: [],
        trends: [],
        ...board,
      }),
    ),
  )

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the Trust page', () => {
  it('shows violations linked to their tasks, themes and trends', async () => {
    serve({
      violations: [
        {
          id: 'v1',
          policy: 'credential-mask',
          severity: 'high',
          blocked: false,
          at: null,
          conversationId: 'pass-41',
          taskId: 7,
        },
        {
          id: 'v2',
          policy: 'jailbreak',
          severity: null,
          blocked: null,
          at: null,
          conversationId: 'chat-c1',
          taskId: null,
        },
      ],
      themes: [{ name: 'deploys', count: 3 }],
      trends: [{ period: '2026-12-30', sentiment: 0.25, conversations: 9, violations: 1 }],
    })
    render(<Page />)

    expect(await screen.findByText('credential-mask')).toBeTruthy()
    expect(screen.getByText(c.through)).toBeTruthy()
    expect(screen.getByRole('link', { name: c.task(7) }).getAttribute('href')).toBe('/tasks/7')
    expect(screen.getByText(c.noTask)).toBeTruthy()
    expect(screen.getByText('deploys')).toBeTruthy()
    expect(screen.getByText(c.sentiment('0.25'))).toBeTruthy()
    expect(screen.getByText(c.violationCount(1))).toBeTruthy()
  })

  it('says unknown, with why, when the trust layer is down', async () => {
    serve({ state: 'unknown', reason: 'GET /v1/trust/policy-violations answered 503' })
    render(<Page />)

    expect(await screen.findByText(c.unknown)).toBeTruthy()
    expect(
      screen.getByText(c.unknownWhy('GET /v1/trust/policy-violations answered 503')),
    ).toBeTruthy()
    expect(screen.queryByText(c.violations)).toBeNull()
  })

  it('says the factory sends nothing when the trust layer is off', async () => {
    serve({ state: 'off' })
    render(<Page />)
    expect(await screen.findByText(c.off)).toBeTruthy()
  })
})
