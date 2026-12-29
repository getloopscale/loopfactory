// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RepositoryDetail } from '../../../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../../../lib/copy'
import { en } from '../../../lib/copy/en'

import Page from './page'

const empty: RepositoryDetail = {
  repository: 'paulo/app',
  tasks: [],
  passes: [],
  findings: [],
  patterns: [],
  indicators: [],
  costByRole: [],
  reviewRounds: [],
  overlay: null,
  adjustments: [],
}

type Adjustment = RepositoryDetail['adjustments'][number]

const kept: Adjustment = {
  id: 2,
  proposedBy: { kind: 'specialist', name: 'tester' },
  change: { kind: 'add_instruction', role: 'builder', text: 'Name the test you added.' },
  reason: 'Three reviews asked for the test by name.',
  mode: 'auto',
  state: 'kept',
  refusal: null,
  measure: {
    before: { tasks: 6, values: { sent_back: 0.5, cost_per_task: 2 } },
    after: { tasks: 6, values: { sent_back: 0.25, cost_per_task: 3 } },
    worse: ['cost_per_task'],
  },
  measureReason: 'Kept: no indicator got worse beyond its margin.',
  appliedAt: '2026-12-01T00:00:00.000Z',
  measuredAt: '2026-12-09T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
}

const proposed: Adjustment = {
  id: 1,
  proposedBy: { kind: 'person', name: 'owner' },
  change: { kind: 'set_limits', runLimitMinutes: 30 },
  reason: 'Runs here never need an hour.',
  mode: 'trial',
  state: 'proposed',
  refusal: null,
  measure: null,
  measureReason: null,
  appliedAt: null,
  measuredAt: null,
  createdAt: '2026-11-30T00:00:00.000Z',
}

const before = { instructions: { builder: 'Run pnpm lint.' } }
const withKept: RepositoryDetail = {
  ...empty,
  overlay: { instructions: { builder: 'Run pnpm lint.\n\nName the test you added.' } },
  adjustments: [kept, proposed],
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
      c.noOverlay,
      c.noAdjustments,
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

  it("shows a repository's two adjustments, each with its state, its reason and its measure", async () => {
    show(withKept)
    const c = en.repositoryDetail
    const list = await screen.findByRole('list', { name: c.adjustments })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(2)

    const [first, second] = rows
    expect(
      within(first).getByText(c.changeOf.add_instruction('builder', 'Name the test you added.')),
    ).toBeTruthy()
    expect(within(first).getByText(new RegExp(`^${c.adjustmentStates.kept} `))).toBeTruthy()
    expect(within(first).getByText(kept.reason)).toBeTruthy()
    expect(
      within(first).getByText(c.measureLine(c.indicatorNames.sent_back, '50%', '25%')),
    ).toBeTruthy()
    expect(within(first).getByText(kept.measureReason!)).toBeTruthy()
    expect(within(first).getByText(new RegExp(`\\(${c.worse}\\)`))).toBeTruthy()
    expect(within(first).getByRole('button', { name: c.undo })).toBeTruthy()

    expect(within(second).getByText(new RegExp(`^${c.adjustmentStates.proposed} `))).toBeTruthy()
    expect(within(second).getByText(proposed.reason)).toBeTruthy()
    expect(within(second).getByText(c.notMeasured)).toBeTruthy()
    expect(within(second).queryByRole('button', { name: c.undo })).toBeNull()

    expect(screen.getByRole('list', { name: c.overlay }).textContent).toContain(
      'Name the test you added.',
    )
  })

  it('undo on a kept adjustment shows it undone and the overlay before it', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    const c = en.repositoryDetail
    let undone = false
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        undone = true
        return new Response(JSON.stringify({ id: 2, state: 'undone' }), { status: 200 })
      }
      const body: RepositoryDetail = undone
        ? {
            ...withKept,
            overlay: before,
            adjustments: [
              { ...kept, state: 'undone', measureReason: 'Undone by the owner in the panel.' },
              proposed,
            ],
          }
        : withKept
      return new Response(JSON.stringify(body), { status: 200 })
    })
    vi.stubGlobal('fetch', fetch)
    render(
      <MemoryRouter initialEntries={['/repositories/paulo/app']}>
        <CopyProvider>
          <Routes>
            <Route path="/repositories/:owner/:name" element={<Page />} />
          </Routes>
        </CopyProvider>
      </MemoryRouter>,
    )

    fireEvent.click(await screen.findByRole('button', { name: c.undo }))

    await waitFor(() =>
      expect(screen.getByText(new RegExp(`^${c.adjustmentStates.undone} `))).toBeTruthy(),
    )
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(post?.[0]).toBe('/api/panel/repositories/paulo/app/adjustments/2/undo')
    const overlay = screen.getByRole('list', { name: c.overlay })
    expect(overlay.textContent).toContain('Run pnpm lint.')
    expect(overlay.textContent).not.toContain('Name the test you added.')
    expect(screen.queryByRole('button', { name: c.undo })).toBeNull()
  })
})
