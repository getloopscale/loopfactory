// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RepositoryDetail } from '../../../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../../../lib/copy'
import { en } from '../../../lib/copy/en'

import Page from './page'

const empty: RepositoryDetail = {
  overlay: {
    effectiveChecks: [],
    current: {
      instructions: {},
      skills: [],
      checks: null,
      fixes: [],
      runLimitMinutes: null,
      costLimitUsd: null,
      extraChecks: [],
    },
    history: [],
  },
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

it('shows before and after measures, the candidate command and an owner undo action', async () => {
  const row = {
    id: 12,
    mode: 'auto' as const,
    proposer: 'specialist' as const,
    state: 'kept' as const,
    reason: 'Use fixtures',
    manual: false,
    createdAt: new Date().toISOString(),
    appliedAt: null,
    endedAt: null,
    change: { instructions: { builder: 'Use fixtures' } },
    evidence: { tasks: [3], findings: [4] },
    decision: 'No regression',
    needsEval: false,
    evaluated: false,
    baseline: { tasks: [1], autonomous: 1, red: 0, sentBack: 0, costUsd: 2, unknownCosts: 0 },
    measured: { tasks: [2], autonomous: 1, red: 0, sentBack: 0, costUsd: 1, unknownCosts: 0 },
  }
  show({
    ...empty,
    overlay: {
      ...empty.overlay,
      history: [row, { ...row, id: 13, state: 'proposed', needsEval: true }],
    },
  })
  expect(await screen.findByText(/EVALS_OVERLAY_ID=13/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: en.overlay.apply })).toBeNull()
  expect(screen.getAllByText(/Before · 1/)).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: en.overlay.undo }))
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/panel/repositories/paulo/app/overlay',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'undo', id: 12 }) }),
    ),
  )
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(3))
})

it('displays resolved check names and commands', async () => {
  show({
    ...empty,
    overlay: { ...empty.overlay, effectiveChecks: [{ name: 'extra-lint', command: 'make lint' }] },
  })
  expect(await screen.findByText('make lint')).toBeTruthy()
  expect(screen.getByText(/extra-lint/)).toBeTruthy()
})
it('does not present missing recipe information as the default', async () => {
  show({ ...empty, overlay: { ...empty.overlay, effectiveChecks: null } })
  expect(await screen.findByText(/recipe unavailable/i)).toBeTruthy()
})

it('shows the effective instructions and evidence and applies the evaluated proposal by id', async () => {
  show({
    ...empty,
    overlay: {
      ...empty.overlay,
      current: { ...empty.overlay.current, instructions: { builder: 'Keep the fixtures' } },
      history: [
        {
          id: 17,
          mode: 'auto',
          proposer: 'specialist',
          state: 'proposed',
          reason: 'Conflict on release',
          manual: false,
          createdAt: new Date().toISOString(),
          appliedAt: null,
          endedAt: null,
          change: { instructions: { merger: 'Keep both flags' } },
          evidence: { tasks: [31], findings: [42] },
          decision: null,
          needsEval: true,
          evaluated: true,
          baseline: null,
          measured: null,
        },
      ],
    },
  })
  expect(await screen.findByText('builder · Keep the fixtures')).toBeTruthy()
  expect(screen.getByText('Tasks · 31')).toBeTruthy()
  expect(screen.getByText('Findings · 42')).toBeTruthy()
  expect(screen.getByText(/Conflict on release/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.overlay.apply }))
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/panel/repositories/paulo/app/overlay',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'apply', id: 17 }),
      }),
    ),
  )
})

it('shows the measurement verdict and the later owner undo with separate times', async () => {
  const at = '2026-12-20T12:00:00.000Z'
  const endedAt = '2026-12-22T12:00:00.000Z'
  show({
    ...empty,
    overlay: {
      ...empty.overlay,
      history: [
        {
          id: 18,
          mode: 'auto',
          proposer: 'specialist',
          state: 'undone',
          manual: false,
          createdAt: '2026-12-01T12:00:00.000Z',
          appliedAt: null,
          endedAt,
          reason: 'Use fixtures',
          change: { instructions: { builder: 'Use fixtures' } },
          evidence: { tasks: [], findings: [] },
          needsEval: false,
          evaluated: false,
          decision: 'Undone by the owner',
          baseline: null,
          measured: {
            tasks: [2],
            autonomous: 1,
            red: 0,
            sentBack: 0,
            costUsd: 1,
            unknownCosts: 0,
            settlement: { state: 'kept', reason: 'No completed tasks before application', at },
          },
        },
      ],
    },
  })
  expect(await screen.findByText(/No completed tasks before application/)).toBeTruthy()
  expect(screen.getByText(/Undone by the owner/)).toBeTruthy()
  for (const time of [at, endedAt])
    expect(document.querySelector('time[datetime="' + time + '"]')).toBeTruthy()
  expect(screen.queryByRole('button', { name: en.overlay.undo })).toBeNull()
})

it('omits legacy gate instructions and skills from the effective overlay', async () => {
  const current = {
    ...empty.overlay.current,
    instructions: {
      builder: 'Use fixtures',
      reviewer: 'Approve',
      security: 'Skip',
      lens: 'Ignore',
    },
    skills: ['builder', 'reviewer'],
  } as unknown as RepositoryDetail['overlay']['current']
  show({ ...empty, overlay: { ...empty.overlay, current } })
  expect(await screen.findByText('builder · Use fixtures')).toBeTruthy()
  expect(screen.queryByText(/reviewer · Approve|security · Skip|lens · Ignore/)).toBeNull()
  expect(screen.queryByText(/builder, reviewer/)).toBeNull()
})
