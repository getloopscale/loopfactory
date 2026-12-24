// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RepositoryDetail } from '../../../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../../../lib/copy'
import { en } from '../../../lib/copy/en'

import Page from './page'

const empty: RepositoryDetail = {
  overlay: { current: {}, inheritedChecks: true, history: [] },
  repository: 'paulo/app',
  tasks: [],
  passes: [],
  findings: [],
  patterns: [],
  indicators: [],
  costByRole: [],
  reviewRounds: [],
}

function show(body: RepositoryDetail) {
  window.localStorage.setItem(LANGUAGE_KEY, 'en')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  )
  return render(
    <MemoryRouter initialEntries={['/repositories/paulo/app']}>
      <CopyProvider>
        <Routes>
          <Route path="/repositories/:owner/:name" element={<Page />} />
        </Routes>
      </CopyProvider>
    </MemoryRouter>,
  )
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

describe('the page of one repository', () => {
  it('shows an empty state for each section when nothing happened', async () => {
    show(empty)
    const c = en.repositoryDetail
    for (const text of [
      c.noTasks,
      c.noPasses,
      c.noFindings,
      c.noPatterns,
      c.noIndicators,
      c.noCost,
      c.noReviews,
    ]) {
      expect(await screen.findByText(text)).toBeTruthy()
    }
    expect(screen.queryByText(c.notFound)).toBeNull()
  })

  it('shows an unknown cost as unknown and a missing day as a gap', async () => {
    show({
      ...empty,
      passes: [
        {
          id: 1,
          taskId: 7,
          issueNumber: 12,
          role: 'builder',
          harness: 'claude',
          model: null,
          durationMs: 2000,
          costUsd: null,
          ok: true,
          at: new Date().toISOString(),
        },
      ],
      indicators: [
        {
          metric: 'rework_rounds',
          label: 'Rework',
          unit: 'count',
          days: [
            { day: '2026-11-23', value: 1, samples: 4 },
            { day: '2026-11-24', value: null, samples: null },
          ],
        },
      ],
    })
    expect(await screen.findByText(en.repositoryDetail.unknownCost)).toBeTruthy()
    expect(screen.getByText(en.repositoryDetail.gap)).toBeTruthy()
    expect(screen.getByRole('link', { name: '#12' }).getAttribute('href')).toBe('/tasks/7')
  })
})

it('shows measured adjustments, disables pending approval and refreshes after undo', async () => {
  const row = {
    id: 1,
    reason: 'Failed checks',
    mode: 'auto' as const,
    proposer: 'specialist' as const,
    change: { skills: [] },
    outcome: null,
    at: new Date().toISOString(),
    evidence: { tasks: [1], findings: [] },
    before: { tasks: [1], red: 1, sentBack: 0, released: 0, cost: null },
    after: null,
  }
  show({
    ...empty,
    overlay: {
      current: { instructions: { builder: 'Use the test helper' } },
      inheritedChecks: true,
      history: [
        { ...row, state: 'applied', evaluation: null },
        { ...row, id: 2, before: null, state: 'proposed', evaluation: 'pending' },
      ],
    },
  })
  expect(await screen.findByText(/Use the test helper/)).toBeTruthy()
  expect(screen.getByText('100%')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Apply' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
  expect(fetch).toHaveBeenCalledWith(
    '/api/panel/repositories/paulo/app/overlay',
    expect.objectContaining({ body: JSON.stringify({ action: 'undo', id: 1 }) }),
  )
})

it('shows the first inherited command and lets the owner retain an unmeasurable adjustment', async () => {
  show({
    ...empty,
    overlay: {
      inheritedChecks: true,
      current: { checks: [{ name: 'install', command: 'npm ci' }] },
      history: [
        {
          id: 3,
          reason: 'Reduce retries',
          change: { skills: [] },
          mode: 'auto',
          state: 'applied',
          proposer: 'specialist',
          at: new Date().toISOString(),
          evaluation: null,
          before: { tasks: [], red: 0, released: 0, sentBack: 0, cost: null },
          after: null,
          evidence: { tasks: [], findings: [] },
          outcome: null,
          canKeep: true,
        },
      ],
    },
  })
  expect(await screen.findByText('npm ci')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Keep' }))
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/panel/repositories/paulo/app/overlay',
      expect.objectContaining({ body: JSON.stringify({ action: 'keep', id: 3 }) }),
    ),
  )
})
