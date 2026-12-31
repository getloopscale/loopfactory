// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CALIBRATION_SIGNALS,
  type CalibrationCandidate,
  type ScorerCalibrationView,
  type ScorerRateView,
  type ScorerVerdictView,
  type SelfImprovementBoard,
} from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import Page from './page'

vi.mock('../components/Assist', () => ({
  Assist: ({ kind, context }: { kind: string; context?: string }) => (
    <span data-testid="assist" data-kind={kind} data-context={context} />
  ),
}))

window.localStorage.setItem(LANGUAGE_KEY, 'en')
const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

const c = en.selfImprovement

const EFFICIENCY_LABELS = [
  { label: 'efficient', score: 1, judged: true },
  { label: 'minor_waste', score: 0.75, judged: true },
  { label: 'significant_waste', score: 0.25, judged: true },
  { label: 'severely_wasteful', score: 0, judged: true },
  { label: 'insufficient_evidence', score: 0, judged: false },
]

const rate = (over: Partial<ScorerRateView> = {}): ScorerRateView => ({
  scorer: 'efficiency',
  title: 'Efficiency',
  role: 'builder',
  judged: 8,
  passed: 6,
  failed: 2,
  unclear: 1,
  waiting: 2,
  costUsd: 0.018,
  labels: EFFICIENCY_LABELS.map((label, at) => ({ ...label, count: [6, 0, 1, 1, 1][at] ?? 0 })),
  days: [
    { day: '2026-11-29', judged: 3, passed: 2 },
    { day: '2026-11-30', judged: 5, passed: 4 },
  ],
  ...over,
})

const verdict = (over: Partial<ScorerVerdictView> = {}): ScorerVerdictView => ({
  id: 1,
  scorer: 'efficiency',
  title: 'Efficiency',
  role: 'builder',
  result: 'failed',
  label: 'severely_wasteful',
  score: 0,
  reason: 'It ran the same failing command nine times.',
  cause: 'Nothing tells it to stop after a repeated failure.',
  taskId: 77,
  repository: 'getloopscale/loopfactory',
  issueNumber: 906,
  createdAt: new Date().toISOString(),
  harness: 'claude-code',
  model: 'model-x',
  durationMs: 88_000,
  passCostUsd: 0.42,
  costUsd: 0.002,
  proposalIssue: null,
  ...over,
})

/** The limits a judge's calibration in LoopTrace is held to (#1670). */
const LIMITS = { kappaMin: 0.4, abstentionMax: 0.1, minPairs: 10, aloneDays: 14 }

const board = (over: Partial<SelfImprovementBoard> = {}): SelfImprovementBoard => ({
  mode: 'trial',
  defaultModel: 'judge/model',
  repository: 'getloopscale/loopfactory',
  limits: {
    due: 10,
    min: 3,
    ageDays: 7,
    settleMinutes: 30,
    windowDays: 7,
    passingScore: 0.5,
    perPass: 10,
    perHour: 60,
  },
  funnel: { passes: 120, pairs: 200, sampled: 20, judged: 9, pending: 11 },
  lastVerdictAt: new Date().toISOString(),
  rules: [
    {
      scorer: 'efficiency',
      title: 'Efficiency',
      roles: ['builder', 'merger'],
      needsIssue: false,
      computed: false,
      labels: EFFICIENCY_LABELS.map((label) => ({
        ...label,
        passes: label.judged && label.score >= 0.5,
      })),
      enabled: true,
      sample: 10,
      model: 'decisions/model',
      modelChosen: false,
      defaultModel: 'decisions/model',
    },
    {
      scorer: 'verbosity',
      title: 'Verbosity',
      roles: ['reviewer'],
      needsIssue: false,
      computed: false,
      labels: [{ label: 'concise', score: 1, judged: true, passes: true }],
      enabled: false,
      sample: 25,
      model: 'other/judge',
      modelChosen: true,
      defaultModel: 'judge/model',
    },
  ],
  rates: [
    rate(),
    rate({
      scorer: 'verbosity',
      title: 'Verbosity',
      role: 'reviewer',
      judged: 0,
      passed: 0,
      failed: 0,
      unclear: 0,
      waiting: 0,
      costUsd: 0,
      labels: [{ label: 'concise', score: 1, judged: true, count: 0 }],
      days: [
        { day: '2026-11-29', judged: 0, passed: 0 },
        { day: '2026-11-30', judged: 0, passed: 0 },
      ],
    }),
  ],
  verdicts: [],
  proposals: [],
  backfills: [],
  looptraceScores: [],
  calibration: { falsePassMax: 0.2, looptrace: LIMITS, scorers: [] },
  ...over,
})

const answer = (data: SelfImprovementBoard) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(data), { status: 200 })),
  )

const card = (title: string) => {
  const button = screen.getByRole('button', { name: new RegExp(`^${title}`) })
  if (!button.parentElement) throw new Error(`the card ${title} has no parent`)
  return { button, all: within(button.parentElement) }
}

const rowsOfTable = () => within(screen.getByRole('table')).getAllByRole('row')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the self-improvement page', () => {
  it('says how it is set and what the last 30 days add up to', async () => {
    answer(board())
    render(<Page />)
    expect(await screen.findByText(c.modes.trial, { selector: 'span.font-medium' })).toBeDefined()
    const stats = within(screen.getByLabelText(c.heading))
    expect(stats.getByText(c.stats.judgedNote(1))).toBeDefined()
    expect(stats.getByText('75%')).toBeDefined()
    expect(stats.getByText(c.stats.rateNote(6, 8))).toBeDefined()
    expect(stats.getByText('$0.018')).toBeDefined()
    expect(stats.getByText(c.stats.costNote('$0.002'))).toBeDefined()
  })

  it('shows the cycle as steps, with what is left to judge', async () => {
    answer(board())
    render(<Page />)
    const cycle = within(await screen.findByRole('list', { name: c.cycle.title(7) }))
    const steps = cycle.getAllByRole('listitem').map((li) => li.textContent)
    expect(steps[0]).toContain('120')
    expect(steps[1]).toContain(c.cycle.sampledAbout(200))
    expect(steps[2]).toContain(c.cycle.judgedAbout(11, 60))
    expect(steps[3]).toContain(`${c.cycle.failed}2`)
    expect(steps[4]).toContain(`${c.cycle.proposed}0`)
  })

  it('gives each scorer a card with its rate, each agent and the failures that wait', async () => {
    answer(board())
    render(<Page />)
    await screen.findByRole('list', { name: c.cycle.title(7) })
    const efficiency = card(c.scorers.efficiency ?? '')
    expect(efficiency.button.textContent).toContain('75%')
    expect(
      efficiency.all.getAllByText(c.judgedCount(8)).map((e) => e.parentElement?.textContent),
    ).toContain(`75% ${c.judgedCount(8)}`)
    expect(efficiency.all.getByText(c.waitingOf(2, 10))).toBeDefined()
    expect(
      efficiency.all.getByRole('img', {
        name: c.distribution(
          'Efficient 6, Significant waste 1, Severely wasteful 1, Not enough evidence 1',
        ),
      }),
    ).toBeDefined()
    const verbosity = card(c.scorers.verbosity ?? '')
    expect(verbosity.all.getAllByText(c.noneJudged)).toHaveLength(2)
    expect(verbosity.all.queryByText(/failures to a proposal/)).toBeNull()
    expect(card(c.all).button.textContent).toContain('75%')
  })

  it('lists every verdict and opens what the judge saw, its cause, its task and its proposal', async () => {
    answer(
      board({
        verdicts: [
          verdict({ proposalIssue: 1200 }),
          verdict({ id: 2, result: 'passed', label: 'efficient', score: 1, cause: null }),
        ],
      }),
    )
    render(<Page />)
    await screen.findByRole('table')
    const rows = rowsOfTable()
    expect(rows).toHaveLength(3)
    expect(rows[1]?.textContent).toContain(`#906 ${c.roles.builder}`)
    expect(rows[1]?.textContent).toContain(c.results.failed)
    expect(rows[1]?.textContent).toContain(c.labels.severely_wasteful)
    expect(rows[1]?.textContent).toContain('0.00')
    expect(rows[1]?.textContent).toContain('1m 28s')
    expect(rows[1]?.textContent).toContain('$0.002')
    expect(screen.queryByText('It ran the same failing command nine times.')).toBeNull()

    fireEvent.click(within(rows[1] as HTMLElement).getByRole('button', { name: c.showDetails }))
    expect(screen.getByText('It ran the same failing command nine times.')).toBeDefined()
    expect(screen.getByText('Nothing tells it to stop after a repeated failure.')).toBeDefined()
    expect(screen.getByRole('link', { name: c.openTask }).getAttribute('href')).toBe('/tasks/77')
    expect(screen.getByRole('link', { name: c.covered(1200) }).getAttribute('href')).toBe(
      'https://github.com/getloopscale/loopfactory/issues/1200',
    )

    fireEvent.click(within(rows[1] as HTMLElement).getByRole('button', { name: c.showDetails }))
    expect(screen.queryByText('It ran the same failing command nine times.')).toBeNull()
  })

  it('filters the verdicts by result and by the scorer picked', async () => {
    answer(
      board({
        verdicts: [
          verdict(),
          verdict({ id: 2, result: 'passed', label: 'efficient', score: 1 }),
          verdict({ id: 3, result: 'error', label: '', score: null, costUsd: null }),
          verdict({
            id: 4,
            scorer: 'verbosity',
            title: 'Verbosity',
            role: 'reviewer',
            result: 'unclear',
            label: 'insufficient_evidence',
          }),
        ],
      }),
    )
    render(<Page />)
    await screen.findByRole('table')
    expect(rowsOfTable()).toHaveLength(5)
    const filters = within(screen.getByRole('group', { name: c.filters.label }))

    fireEvent.click(filters.getByRole('button', { name: new RegExp(`^${c.filters.failed}\\s*1$`) }))
    expect(rowsOfTable()).toHaveLength(2)

    // An answer that did not read is shown with the ones the judge could not tell.
    fireEvent.click(
      filters.getByRole('button', { name: new RegExp(`^${c.filters.unclear}\\s*2$`) }),
    )
    expect(rowsOfTable()).toHaveLength(3)
    expect(rowsOfTable()[1]?.textContent).toContain(c.results.error)

    fireEvent.click(card(c.scorers.verbosity ?? '').button)
    expect(rowsOfTable()).toHaveLength(2)
    fireEvent.click(filters.getByRole('button', { name: new RegExp(`^${c.filters.failed}\\s*0$`) }))
    expect(screen.getByText(c.noVerdictsFiltered)).toBeDefined()
  })

  it('shows a verdict of the rework scorer, on a whole task, under its own card (#1236)', async () => {
    answer(
      board({
        rules: [
          {
            scorer: 'rework',
            title: 'Rework',
            roles: ['builder'],
            needsIssue: false,
            computed: true,
            labels: [
              { label: 'significant_avoidable_rework', score: 0.25, judged: true, passes: false },
            ],
            enabled: true,
            sample: 10,
            model: 'judge/model',
            modelChosen: false,
            defaultModel: 'judge/model',
          },
        ],
        rates: [rate(), rate({ scorer: 'rework', title: 'Rework' })],
        verdicts: [
          verdict(),
          verdict({
            id: 5,
            scorer: 'rework',
            title: 'Rework',
            label: 'significant_avoidable_rework',
            score: 0.25,
            reason: 'The missing test is raised in [review 1] and again in [review 2].',
          }),
        ],
      }),
    )
    render(<Page />)
    await screen.findByRole('table')
    fireEvent.click(card(c.scorers.rework ?? '').button)
    const rows = rowsOfTable()
    expect(rows).toHaveLength(2)
    expect(rows[1]?.textContent).toContain(c.labels.significant_avoidable_rework)
    expect(rows[1]?.textContent).toContain(c.results.failed)
  })

  it('shows rework as computed from history, with no judge model, in its rules and its settings (#1947)', async () => {
    const computedRule = {
      scorer: 'rework',
      title: 'Rework',
      roles: ['builder'],
      needsIssue: false,
      computed: true,
      labels: [{ label: 'no_avoidable_rework', score: 1, judged: true, passes: true }],
      enabled: true,
      sample: 10,
      model: 'judge/model',
      modelChosen: false,
      defaultModel: 'judge/model',
    }
    answer(
      board({
        rules: [computedRule],
        rates: [rate(), rate({ scorer: 'rework', title: 'Rework' })],
        verdicts: [verdict()],
      }),
    )
    render(<Page />)
    await screen.findByRole('table')
    fireEvent.click(card(c.scorers.rework ?? '').button)
    fireEvent.click(await screen.findByRole('tab', { name: c.tabs.rules }))
    expect(screen.getByText(c.rules.readsHistory)).toBeDefined()
    expect(screen.getByText(c.rules.computed)).toBeDefined()
    expect(screen.queryByText('judge/model')).toBeNull()
    expect(screen.getByText(c.assesses.rework ?? '')).toBeDefined()
    expect(c.about.verbosity).toBeUndefined()
  })

  it("shows LoopTrace's 7-day series on each scorer's card, beside its own rates (#1893)", async () => {
    const k = c.looptraceScores
    answer(
      board({
        looptraceScores: [
          {
            scorer: 'efficiency',
            evaluator: 'efficiency_0a1b2c3d',
            state: 'answered',
            reason: null,
            points: [
              {
                periodStart: '2026-11-29T00:00:00.000Z',
                samples: 5,
                avgScore: 0.8,
                labels: { efficient: 4, significant_waste: 1 },
              },
              { periodStart: '2026-11-30T00:00:00.000Z', samples: 1, avgScore: null, labels: {} },
            ],
          },
          {
            scorer: 'verbosity',
            evaluator: 'verbosity_0a1b2c3d',
            state: 'answered',
            reason: null,
            points: [],
          },
        ],
      }),
    )
    render(<Page />)
    await screen.findAllByText(k.title)
    const efficiency = card(c.scorers.efficiency ?? '').all
    expect(efficiency.getByText(k.title)).toBeDefined()
    expect(efficiency.getByText(k.point('2026-11-29', '80%', 5))).toBeDefined()
    expect(efficiency.getByText(k.point('2026-11-30', '–', 1))).toBeDefined()
    expect(card(c.scorers.verbosity ?? '').all.getByText(k.none)).toBeDefined()
    expect(card(c.all).all.queryByText(k.title)).toBeNull()
  })

  it('still renders, and says LoopTrace was not reached, when its series is unknown (#1893)', async () => {
    const k = c.looptraceScores
    answer(
      board({
        looptraceScores: [
          {
            scorer: 'efficiency',
            evaluator: 'efficiency_0a1b2c3d',
            state: 'unknown',
            reason: 'the scores over 7d: LoopTrace answered 503',
            points: [],
          },
          {
            scorer: 'verbosity',
            evaluator: 'verbosity_0a1b2c3d',
            state: 'off',
            reason: null,
            points: [],
          },
        ],
      }),
    )
    render(<Page />)
    await screen.findAllByText(k.title)
    const efficiency = card(c.scorers.efficiency ?? '').all
    expect(
      efficiency.getByText(k.unknown('the scores over 7d: LoopTrace answered 503')),
    ).toBeDefined()
    expect(efficiency.getAllByText(c.judgedCount(8)).length).toBeGreaterThan(0)
    expect(card(c.scorers.verbosity ?? '').all.getByText(k.off)).toBeDefined()
  })

  it('says nothing was judged yet when there is no verdict at all', async () => {
    answer(board({ lastVerdictAt: null }))
    render(<Page />)
    expect(await screen.findByText(c.noVerdicts)).toBeDefined()
    expect(screen.getByText(c.stats.never)).toBeDefined()
  })

  it('names a scorer this build does not know as the server named it', async () => {
    answer(
      board({
        rules: [
          {
            scorer: 'later',
            title: 'Later Scorer',
            roles: ['builder'],
            needsIssue: false,
            computed: false,
            labels: [],
            enabled: true,
            sample: 10,
            model: 'judge/model',
            modelChosen: false,
            defaultModel: 'judge/model',
          },
        ],
        rates: [rate({ scorer: 'later', title: 'Later Scorer' })],
        verdicts: [verdict({ scorer: 'later', title: 'Later Scorer', label: 'new_label' })],
      }),
    )
    render(<Page />)
    await screen.findByRole('table')
    expect(card('Later Scorer').button).toBeDefined()
    expect(rowsOfTable()[1]?.textContent).toContain('Later Scorer')
    expect(rowsOfTable()[1]?.textContent).toContain('new_label')
  })

  it('keeps the tab and the filter in the address, so a reload shows the same', async () => {
    let address = ''
    const Address = () => {
      address = useLocation().search
      return null
    }
    const show = (at: string) =>
      rtlRender(
        <MemoryRouter initialEntries={[at]}>
          <Page />
          <Address />
        </MemoryRouter>,
        { wrapper: CopyProvider },
      )
    answer(board())
    const first = show('/self-improvement?filter=failed')
    fireEvent.click(await screen.findByRole('tab', { name: c.tabs.rules }))
    expect(address).toBe('?filter=failed&tab=rules')

    first.unmount()
    show(`/self-improvement${address}`)
    const rules = await screen.findByRole('tab', { name: c.tabs.rules })
    expect(rules.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${c.tabs.verdicts}`) }))
    expect(address).toBe('?filter=failed')
    expect(
      screen.getByRole('button', { name: new RegExp(`^${c.filters.failed}`), pressed: true }),
    ).toBeDefined()
  })

  it('tells a trial proposal from a filed one, under its own tab', async () => {
    const proposal = {
      id: 1,
      scorer: 'efficiency',
      title: 'Efficiency',
      role: 'builder',
      mode: 'trial' as const,
      outcome: 'proposed' as const,
      reason: 'ten failures',
      issueNumber: null,
      verdicts: 10,
      passRate: 0.4,
      createdAt: new Date().toISOString(),
    }
    answer(
      board({
        proposals: [proposal, { ...proposal, id: 2, mode: 'auto', issueNumber: 1300 }],
      }),
    )
    render(<Page />)
    fireEvent.click(
      await screen.findByRole('tab', { name: new RegExp(`^${c.tabs.proposals}\\s*2$`) }),
    )
    expect(screen.getByText(c.trialOnly)).toBeDefined()
    expect(screen.getByText(c.outcomes.proposed)).toBeDefined()
    expect(screen.getByRole('link', { name: c.issue(1300) }).getAttribute('href')).toBe(
      'https://github.com/getloopscale/loopfactory/issues/1300',
    )
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('explains how the picked scorer judges, and asks for one when none is picked', async () => {
    answer(board())
    render(<Page />)
    fireEvent.click(await screen.findByRole('tab', { name: c.tabs.rules }))
    expect(screen.getByText(c.rules.pick)).toBeDefined()

    fireEvent.click(card(c.scorers.efficiency ?? '').button)
    expect(screen.getByText(c.assesses.efficiency ?? '')).toBeDefined()
    expect(screen.getByText(`${c.roles.builder}, ${c.roles.merger}`)).toBeDefined()
    expect(screen.getByText(c.rules.readsPass)).toBeDefined()
    const rows = rowsOfTable().map((row) => row.textContent)
    expect(rows[1]).toBe(`${c.labels.efficient}1.00${c.rules.pass}`)
    expect(rows[3]).toBe(`${c.labels.significant_waste}0.25${c.rules.fail}`)
    expect(rows[5]).toBe(`${c.labels.insufficient_evidence}–${c.rules.nothing}`)
    expect(
      screen.getByText(c.rules.thresholdsText({ due: 10, min: 3, ageDays: 7, passing: 0.5 })),
    ).toBeDefined()
  })

  it('says in the rules what the scorer samples and which model judges, and marks one turned off', async () => {
    answer(board())
    render(<Page />)
    fireEvent.click(await screen.findByRole('tab', { name: c.tabs.rules }))
    fireEvent.click(card(c.scorers.efficiency ?? '').button)
    expect(screen.getByText(c.rules.sampleText(10))).toBeDefined()
    expect(screen.getByText('decisions/model')).toBeDefined()
    expect(card(c.scorers.efficiency ?? '').all.queryByText(c.scorerOff)).toBeNull()
    expect(card(c.scorers.verbosity ?? '').all.getByText(c.scorerOff)).toBeDefined()
  })

  it('shows the error of a board that could not be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'no board' }), { status: 500 })),
    )
    render(<Page />)
    expect(await screen.findByText(/no board|500/)).toBeDefined()
  })
})

type Call = { method: string; path: string; body: unknown }

/** A panel that answers the board, and records every write with what it was sent. */
function panel(data: SelfImprovementBoard, answers: Record<string, unknown> = {}) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      if (method !== 'GET') {
        calls.push({ method, path, body: JSON.parse(String(init.body)) })
      }
      const body = method === 'GET' ? data : (answers[path] ?? {})
      return new Response(JSON.stringify(body), { status: 200 })
    }),
  )
  return calls
}

const s = c.settings
const openSettings = async () =>
  fireEvent.click(await screen.findByRole('tab', { name: c.tabs.settings }))

describe('the settings of the self-improvement page', () => {
  it("saves a scorer's sample, and only once it changed", async () => {
    const calls = panel(board())
    render(<Page />)
    await openSettings()
    const name = c.scorers.efficiency ?? ''
    const row = within(screen.getByLabelText(s.sampleOf(name)).closest('tr') as HTMLElement)
    const save = row.getByRole('button', { name: s.save }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(s.sampleOf(name)), { target: { value: '35' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await row.findByRole('button', { name: s.saving })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toEqual({
      method: 'PUT',
      path: '/api/panel/self-improvement/settings',
      body: { scorers: { efficiency: { enabled: true, sample: 35, model: null } } },
    })
  })

  it('does not save a sample that is not a whole percentage', async () => {
    const calls = panel(board())
    render(<Page />)
    await openSettings()
    const name = c.scorers.efficiency ?? ''
    const row = within(screen.getByLabelText(s.sampleOf(name)).closest('tr') as HTMLElement)
    for (const value of ['101', '-1', '2.5', '']) {
      fireEvent.change(screen.getByLabelText(s.sampleOf(name)), { target: { value } })
      expect((row.getByRole('button', { name: s.save }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect(calls).toEqual([])
  })

  it('offers no judge model for a scorer computed from history (#1947)', async () => {
    panel(
      board({
        rules: [
          {
            scorer: 'rework',
            title: 'Rework',
            roles: ['builder'],
            needsIssue: false,
            computed: true,
            labels: [],
            enabled: true,
            sample: 10,
            model: 'judge/model',
            modelChosen: false,
            defaultModel: 'judge/model',
          },
        ],
      }),
    )
    render(<Page />)
    await openSettings()
    const name = c.scorers.rework ?? ''
    expect(screen.queryByLabelText(s.modelOf(name))).toBeNull()
    expect(screen.getByText(s.computed)).toBeDefined()
    expect(screen.getByLabelText(s.sampleOf(name))).toBeDefined()
  })

  it('sends the model the owner typed, and keeps the one already chosen in the field', async () => {
    const calls = panel(board())
    render(<Page />)
    await openSettings()
    const verbosity = c.scorers.verbosity ?? ''
    const field = screen.getByLabelText(s.modelOf(verbosity)) as HTMLInputElement
    expect(field.value).toBe('other/judge')
    const row = within(field.closest('tr') as HTMLElement)
    expect(
      screen.getByRole('checkbox', { name: s.enabledOf(verbosity) }).getAttribute('aria-checked'),
    ).toBe('false')

    fireEvent.click(screen.getByLabelText(s.enabledOf(verbosity)))
    fireEvent.change(field, { target: { value: ' vendor/new ' } })
    fireEvent.click(row.getByRole('button', { name: s.save }))
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]?.body).toEqual({
      scorers: { verbosity: { enabled: true, sample: 25, model: 'vendor/new' } },
    })
    const efficiency = screen.getByLabelText(
      s.modelOf(c.scorers.efficiency ?? ''),
    ) as HTMLInputElement
    expect(efficiency.value).toBe('')
    // Each scorer names its own default: efficiency's is not the board's.
    expect(efficiency.placeholder).toBe(s.modelDefault('decisions/model'))
  })

  it('saves the mode the owner picks, and asks for nothing when it is the one in force', async () => {
    const calls = panel(board())
    render(<Page />)
    await openSettings()
    const modes = within(screen.getByRole('group', { name: s.modeTitle }))
    expect(modes.getByRole('button', { name: c.modes.trial }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    fireEvent.click(modes.getByRole('button', { name: c.modes.trial }))
    expect(calls).toEqual([])
    fireEvent.click(modes.getByRole('button', { name: c.modes.auto }))
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ method: 'PUT', body: { mode: 'auto' } })
  })

  it('shows what a backfill would do before the button that confirms it can be used', async () => {
    const preview = { already: 4, adds: 6, remaining: 2, estimatedUsd: 0.012 }
    const calls = panel(board(), {
      '/api/panel/self-improvement/backfill/preview': preview,
      '/api/panel/self-improvement/backfill': { id: 1, ...preview },
    })
    render(<Page />)
    await openSettings()
    const confirm = screen.getByRole('button', { name: s.confirm }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(s.from), { target: { value: '2026-11-01' } })
    fireEvent.change(screen.getByLabelText(s.to), { target: { value: '2026-11-15' } })
    fireEvent.change(screen.getByLabelText(s.backfillSample), { target: { value: '50' } })
    expect(confirm.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: s.preview }))
    const numbers = within(await screen.findByLabelText(s.preview, { selector: 'dl' }))
    expect(numbers.getByText(s.already).nextElementSibling?.textContent).toBe('4')
    expect(numbers.getByText(s.adds).nextElementSibling?.textContent).toBe('6')
    expect(numbers.getByText(s.remaining).nextElementSibling?.textContent).toBe('2')
    expect(numbers.getByText(s.estimated).nextElementSibling?.textContent).toBe('$0.012')
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/panel/self-improvement/backfill/preview',
      body: {
        scorer: 'efficiency',
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-11-15T23:59:59.999Z',
        sample: 50,
      },
    })
    expect(confirm.disabled).toBe(false)

    fireEvent.click(confirm)
    expect(await screen.findByText(s.queued)).toBeDefined()
    expect(calls[1]).toMatchObject({
      method: 'POST',
      path: '/api/panel/self-improvement/backfill',
      body: calls[0]?.body,
    })
  })

  it('asks for a new preview once the request changed', async () => {
    panel(board(), {
      '/api/panel/self-improvement/backfill/preview': {
        already: 0,
        adds: 3,
        remaining: 0,
        estimatedUsd: null,
      },
    })
    render(<Page />)
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: s.preview }))
    await screen.findByText(s.noEstimate)
    const confirm = screen.getByRole('button', { name: s.confirm }) as HTMLButtonElement
    expect(confirm.disabled).toBe(false)
    fireEvent.change(screen.getByLabelText(s.backfillSample), { target: { value: '20' } })
    expect(confirm.disabled).toBe(true)
    expect(screen.queryByText(s.noEstimate)).toBeNull()
  })

  it('cannot confirm a backfill that adds nothing, or preview a period that ends before it starts', async () => {
    panel(board(), {
      '/api/panel/self-improvement/backfill/preview': {
        already: 5,
        adds: 0,
        remaining: 0,
        estimatedUsd: 0,
      },
    })
    render(<Page />)
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: s.preview }))
    await screen.findByLabelText(s.preview, { selector: 'dl' })
    expect((screen.getByRole('button', { name: s.confirm }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.change(screen.getByLabelText(s.from), { target: { value: '2026-11-20' } })
    fireEvent.change(screen.getByLabelText(s.to), { target: { value: '2026-11-10' } })
    expect((screen.getByRole('button', { name: s.preview }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('lists the requests with the one still running, and warns while the mode is off', async () => {
    panel(
      board({
        mode: 'off',
        backfills: [
          {
            id: 2,
            scorer: 'efficiency',
            title: 'Efficiency',
            from: '2026-11-01T00:00:00.000Z',
            to: '2026-11-15T23:59:59.999Z',
            sample: 50,
            createdAt: new Date().toISOString(),
            doneAt: null,
          },
          {
            id: 1,
            scorer: 'verbosity',
            title: 'Verbosity',
            from: '2026-10-01T00:00:00.000Z',
            to: '2026-10-31T23:59:59.999Z',
            sample: 100,
            createdAt: new Date().toISOString(),
            doneAt: new Date().toISOString(),
          },
        ],
      }),
    )
    render(<Page />)
    await openSettings()
    expect(screen.getByText(s.offWarning)).toBeDefined()
    expect(screen.getByText(s.running)).toBeDefined()
    expect(
      screen.getByText(
        s.requestLine({
          scorer: c.scorers.efficiency ?? '',
          from: '2026-11-01',
          to: '2026-11-15',
          sample: 50,
        }),
      ),
    ).toBeDefined()
    expect(screen.getByText(/^Done /)).toBeDefined()
  })

  it('shows why a save was refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_path: string, init: RequestInit = {}) =>
        (init.method ?? 'GET') === 'GET'
          ? new Response(JSON.stringify(board()), { status: 200 })
          : new Response(JSON.stringify({ message: 'a model id holds letters only' }), {
              status: 400,
            }),
      ),
    )
    render(<Page />)
    await openSettings()
    const name = c.scorers.efficiency ?? ''
    fireEvent.change(screen.getByLabelText(s.sampleOf(name)), { target: { value: '35' } })
    const row = within(screen.getByLabelText(s.sampleOf(name)).closest('tr') as HTMLElement)
    fireEvent.click(row.getByRole('button', { name: s.save }))
    expect(await row.findByText(/model id|400/)).toBeDefined()
  })
})

const k = c.create
const SCORERS_PATH = '/api/panel/self-improvement/scorers'

/** A panel that answers the board, the scorers waiting for review, and a submitted scorer with `submitted`. */
function scorersPanel(pending: unknown[], submitted: { status: number; body: unknown }) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      if (method !== 'GET') {
        calls.push({ method, path, body: JSON.parse(String(init.body)) })
        return new Response(JSON.stringify(submitted.body), { status: submitted.status })
      }
      const body = path === SCORERS_PATH ? { scorers: pending } : board()
      return new Response(JSON.stringify(body), { status: 200 })
    }),
  )
  return calls
}

const openForm = async () =>
  fireEvent.click(await screen.findByRole('tab', { name: c.tabs.create }))

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

describe('a new scorer written on the self-improvement page (#1102)', () => {
  it('asks for every part of a scorer, with an assistant under each text box', async () => {
    scorersPanel([], { status: 200, body: {} })
    render(<Page />)
    await openForm()
    for (const label of [k.name, k.question, k.assess, k.outOfScope]) {
      expect(screen.getByLabelText(label)).toBeDefined()
    }
    for (const role of ['builder', 'reviewer', 'merger']) {
      expect(screen.getByLabelText(c.roles[role]!)).toBeDefined()
    }
    expect(screen.getByLabelText(k.needsIssue)).toBeDefined()
    expect(screen.getByLabelText(k.labelNameOf(3))).toBeDefined()
    expect(screen.getByLabelText(k.scoreOf(1))).toBeDefined()
    expect(screen.getByLabelText(k.meaningOf(2))).toBeDefined()
    expect(
      screen.getByRole('radio', { name: k.cannotTellOf(3) }).getAttribute('aria-checked'),
    ).toBe('true')
    const assists = screen.getAllByTestId('assist')
    expect(assists).toHaveLength(
      screen.getAllByRole('textbox', { name: /./ }).filter((b) => b.tagName === 'TEXTAREA').length,
    )
    expect(assists.every((a) => a.dataset.kind === 'scorer')).toBe(true)
  })

  it('sends what the owner wrote and links the draft pull request it opened', async () => {
    const calls = scorersPanel([], {
      status: 200,
      body: {
        key: 'tests_run',
        number: 41,
        url: 'https://github.com/o/r/pull/41',
        existing: false,
      },
    })
    render(<Page />)
    await openForm()
    type(k.name, 'Tests run')
    type(k.question, 'Did it run the tests?')
    fireEvent.click(screen.getByLabelText(c.roles.reviewer!))
    fireEvent.click(screen.getByLabelText(k.needsIssue))
    type(k.assess, 'Whether tests ran.')
    type(k.outOfScope, 'Whether they pass.')
    type(k.labelNameOf(1), 'Ran')
    type(k.meaningOf(1), 'ran them')
    type(k.labelNameOf(2), 'Skipped')
    type(k.meaningOf(2), 'ran none')
    type(k.labelNameOf(3), 'Unclear')
    type(k.meaningOf(3), 'not shown')
    fireEvent.click(screen.getByRole('button', { name: k.submit }))

    expect(await screen.findByText(k.opened(41))).toBeDefined()
    expect(screen.getByRole('link', { name: k.pullRequest(41) }).getAttribute('href')).toBe(
      'https://github.com/o/r/pull/41',
    )
    expect(calls).toEqual([
      {
        method: 'POST',
        path: SCORERS_PATH,
        body: {
          name: 'Tests run',
          question: 'Did it run the tests?',
          roles: ['builder', 'reviewer'],
          needsIssue: true,
          assess: 'Whether tests ran.',
          outOfScope: 'Whether they pass.',
          labels: [
            { name: 'Ran', score: 1, meaning: 'ran them', cannotTell: false },
            { name: 'Skipped', score: 0, meaning: 'ran none', cannotTell: false },
            { name: 'Unclear', score: 0, meaning: 'not shown', cannotTell: true },
          ],
        },
      },
    ])
  })

  it('says why a scorer was refused and marks the field', async () => {
    scorersPanel([], {
      status: 400,
      body: { error: 'labels.none_failing', message: 'the scorer was refused' },
    })
    render(<Page />)
    await openForm()
    fireEvent.click(screen.getByRole('button', { name: k.submit }))
    expect(await screen.findByText(k.refusals.none_failing!(0.5))).toBeDefined()
    const labels = screen.getByRole('group', { name: k.labels })
    expect(labels.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByLabelText(k.name).getAttribute('aria-invalid')).toBeNull()
  })

  it('lists the scorers whose pull request is open as waiting for review, with the link', async () => {
    scorersPanel(
      [{ key: 'tests_run', name: 'Tests run', number: 41, url: 'https://github.com/o/r/pull/41' }],
      { status: 200, body: {} },
    )
    render(<Page />)
    const waiting = within(await screen.findByRole('region', { name: k.pendingTitle }))
    expect(waiting.getByText('Tests run')).toBeDefined()
    expect(waiting.getByRole('link').getAttribute('href')).toBe('https://github.com/o/r/pull/41')
    expect(waiting.getByText(k.pullRequest(41))).toBeDefined()
  })

  it('says the scorers waiting for review could not load, with a way to try again, when that read fails (#1594)', async () => {
    let scorerReads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path !== SCORERS_PATH) return new Response(JSON.stringify(board()), { status: 200 })
        scorerReads += 1
        if (scorerReads === 1) return new Response('<html>Bad Gateway</html>', { status: 502 })
        const scorers = [
          {
            key: 'tests_run',
            name: 'Tests run',
            number: 41,
            url: 'https://github.com/o/r/pull/41',
          },
        ]
        return new Response(JSON.stringify({ scorers }), { status: 200 })
      }),
    )
    render(<Page />)
    const alert = within(await screen.findByRole('alert'))
    expect(alert.getByText(k.pendingFailed.title)).toBeDefined()
    expect(alert.getByText(k.pendingFailed.body)).toBeDefined()
    expect(alert.getByText(k.pendingFailed.detail('502'))).toBeDefined()
    expect(screen.queryByText('502')).toBeNull()
    // The rest of the page does not depend on that read.
    expect(card(c.scorers.efficiency ?? '').button).toBeDefined()
    expect(screen.getByRole('tablist', { name: c.tabs.label })).toBeDefined()

    fireEvent.click(alert.getByRole('button', { name: k.pendingFailed.retry }))
    const waiting = within(await screen.findByRole('region', { name: k.pendingTitle }))
    expect(await waiting.findByText('Tests run')).toBeDefined()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(scorerReads).toBe(2)
  })
})

describe('the calibration of the judges (#1235)', () => {
  const k = c.calibration
  const calibration = (over: Partial<ScorerCalibrationView> = {}): ScorerCalibrationView => ({
    scorer: 'efficiency',
    title: 'Efficiency',
    status: 'calibrated',
    labelled: 12,
    running: false,
    last: {
      id: 3,
      doneAt: new Date().toISOString(),
      judgeModel: 'judge/model',
      entries: 12,
      answered: 12,
      invalid: 0,
      abstained: 0,
      usable: 12,
      exact: 9,
      passFail: 11,
      humanFailed: 5,
      falsePasses: 1,
      exactRate: 0.75,
      passFailRate: 11 / 12,
      falsePassRate: 0.2,
      prevalence: 5 / 12,
      drawnFailing: 4,
      drawnPassing: 6,
    },
    looptrace: null,
    looptraceNative: null,
    judgedBy: 'factory',
    loopTraceDays: 0,
    ...over,
  })
  const candidate: CalibrationCandidate = {
    runId: 41,
    taskId: 7,
    repository: 'getloopscale/loopfactory',
    issueNumber: 906,
    role: 'builder',
    attempt: 3,
    ok: false,
    at: new Date().toISOString(),
    signals: ['sent_back', 'out_of_time'],
    labels: [],
  }

  /** A panel that answers the board, the candidates and the evidence, and records every write. */
  function calibrationPanel(data: SelfImprovementBoard) {
    const calls: Call[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET'
        if (method !== 'GET') calls.push({ method, path, body: JSON.parse(String(init.body)) })
        const body =
          method !== 'GET'
            ? { ok: true }
            : path.startsWith('/api/panel/self-improvement/calibration/evidence')
              ? { message: 'role: builder\n<transcript>[1] message: starting</transcript>' }
              : path.startsWith('/api/panel/self-improvement/calibration')
                ? { candidates: [candidate] }
                : data
        return new Response(JSON.stringify(body), { status: 200 })
      }),
    )
    return calls
  }

  const open = async () =>
    fireEvent.click(await screen.findByRole('tab', { name: c.tabs.calibration }))

  it('lists each scorer with its agreement and false-pass rate, or says it was never calibrated', async () => {
    calibrationPanel(
      board({
        calibration: {
          falsePassMax: 0.2,
          looptrace: LIMITS,
          scorers: [
            calibration(),
            calibration({
              scorer: 'verbosity',
              title: 'Verbosity',
              status: 'never',
              labelled: 0,
              last: null,
            }),
          ],
        },
      }),
    )
    render(<Page />)
    await open()
    const table = within(screen.getByRole('table', { name: k.title }))
    const [, efficiency, verbosity] = table.getAllByRole('row')
    const first = within(efficiency!)
    expect(first.getByText(k.statuses.calibrated!)).toBeDefined()
    expect(first.getByText(k.rate(9, 12, '75%'))).toBeDefined()
    expect(first.getByText(k.rate(11, 12, '92%'))).toBeDefined()
    expect(first.getByText(k.rate(1, 5, '20%'))).toBeDefined()
    // The set's share of failures and what the run drew, beside its agreement (#1826).
    expect(first.getByText(k.rate(5, 12, '42%'))).toBeDefined()
    expect(first.getByText(k.drawn(4, 6))).toBeDefined()
    expect(screen.getByText(k.prevalenceAbout)).toBeDefined()
    const second = within(verbosity!)
    expect(second.getAllByText(k.statuses.never!).length).toBeGreaterThan(0)
    const run = second.getByRole('button', {
      name: k.runOf(c.scorers.verbosity ?? 'Verbosity'),
    }) as HTMLButtonElement
    expect(run.disabled).toBe(true)
    expect(screen.getByText(k.threshold('20%'))).toBeDefined()
  })

  it("shows each judge's agreement, kappa, false pass rate and abstention rate from LoopTrace (#1670)", async () => {
    const at = new Date().toISOString()
    calibrationPanel(
      board({
        calibration: {
          falsePassMax: 0.2,
          looptrace: LIMITS,
          scorers: [
            calibration({
              looptrace: {
                status: 'above_threshold',
                at,
                from: at,
                to: at,
                n: 40,
                abstained: 2,
                agreement: 0.85,
                kappa: 0.62,
                kappaStandardError: 0.1,
                falsePassRate: 0.25,
                abstentionRate: 2 / 42,
                reason: '',
                unreached: { at, reason: 'the calibration of ev-1: LoopTrace answered 503' },
              },
            }),
            calibration({ scorer: 'verbosity', title: 'Verbosity', looptrace: null }),
          ],
        },
      }),
    )
    render(<Page />)
    await open()
    const table = within(screen.getByRole('table', { name: k.looptrace.title }))
    const [, efficiency, verbosity] = table.getAllByRole('row')
    const first = within(efficiency!)
    expect(first.getByText(k.looptrace.statuses.above_threshold)).toBeDefined()
    expect(first.getByText('85%')).toBeDefined()
    expect(first.getByText(k.looptrace.kappa(0.62, 0.1))).toBeDefined()
    expect(first.getByText('25%')).toBeDefined()
    expect(first.getByText('5%')).toBeDefined()
    expect(first.getByText('40')).toBeDefined()
    expect(
      first.getByText(k.looptrace.unreached('the calibration of ev-1: LoopTrace answered 503')),
    ).toBeDefined()
    expect(within(verbosity!).getByText(k.looptrace.statuses.never)).toBeDefined()
    expect(screen.getByText(k.looptrace.limits('0.4', '10%', 10))).toBeDefined()
  })

  it('shows the native LoopTrace evaluator beside the exported one, under the same scorer (#1744)', async () => {
    const at = new Date().toISOString()
    const view = (over: Partial<NonNullable<ScorerCalibrationView['looptrace']>>) => ({
      status: 'calibrated' as const,
      at,
      from: at,
      to: at,
      n: 40,
      abstained: 1,
      agreement: 0.9,
      kappa: 0.7,
      kappaStandardError: null,
      falsePassRate: 0.1,
      abstentionRate: 0.02,
      reason: '',
      unreached: null,
      ...over,
    })
    calibrationPanel(
      board({
        calibration: {
          falsePassMax: 0.2,
          looptrace: LIMITS,
          scorers: [
            calibration({
              looptrace: view({ status: 'low_agreement', kappa: 0.31 }),
              looptraceNative: view({ kappa: 0.55 }),
            }),
            calibration({ scorer: 'verbosity', title: 'Verbosity', looptrace: null }),
          ],
        },
      }),
    )
    render(<Page />)
    await open()
    const table = within(screen.getByRole('table', { name: k.looptrace.title }))
    const [, exported, native, verbosity] = table.getAllByRole('row')
    const name = c.scorers.efficiency ?? 'Efficiency'
    expect(within(exported!).getByText(name)).toBeDefined()
    expect(within(exported!).getByText(k.looptrace.statuses.low_agreement)).toBeDefined()
    expect(within(exported!).getByText(k.looptrace.kappa(0.31, null))).toBeDefined()
    expect(within(native!).getByText(k.looptrace.native(name))).toBeDefined()
    expect(within(native!).getByText(k.looptrace.statuses.calibrated)).toBeDefined()
    expect(within(native!).getByText(k.looptrace.kappa(0.55, null))).toBeDefined()
    expect(within(verbosity!).getByText(k.looptrace.statuses.never)).toBeDefined()
    expect(screen.getByText(k.looptrace.nativeAbout)).toBeDefined()
  })

  it('says for each scorer where it is judged, and whether its calibration still counts (#1746)', async () => {
    calibrationPanel(
      board({
        calibration: {
          falsePassMax: 0.2,
          looptrace: LIMITS,
          scorers: [
            calibration({ judgedBy: 'looptrace', loopTraceDays: 13 }),
            calibration({
              scorer: 'task_compliance',
              title: 'Task',
              judgedBy: 'looptrace',
              loopTraceDays: 14,
            }),
            calibration({ scorer: 'verbosity', title: 'Verbosity' }),
          ],
        },
      }),
    )
    render(<Page />)
    await open()
    const table = within(screen.getByRole('table', { name: k.title }))
    const [, efficiency, compliance, verbosity] = table.getAllByRole('row')
    expect(within(efficiency!).getByText(k.judgedBy.looptrace)).toBeDefined()
    expect(within(efficiency!).getByText(k.loopTraceDays(13, 14))).toBeDefined()
    expect(within(compliance!).getByText(k.judgedBy.looptrace)).toBeDefined()
    expect(within(compliance!).getByText(k.loopTraceDays(14, 14))).toBeDefined()
    expect(within(verbosity!).getByText(k.judgedBy.factory)).toBeDefined()
    expect(within(verbosity!).queryByText(k.loopTraceDays(0, 14))).toBeNull()
  })

  it('marks a scorer above the threshold, stale or without enough evidence as not calibrated', async () => {
    calibrationPanel(
      board({
        calibration: {
          falsePassMax: 0.2,
          looptrace: LIMITS,
          scorers: [
            calibration({ status: 'above_threshold' }),
            calibration({ scorer: 'verbosity', title: 'Verbosity', status: 'stale' }),
            calibration({ scorer: 'task_compliance', title: 'Task', status: 'insufficient' }),
          ],
        },
      }),
    )
    render(<Page />)
    await open()
    expect(screen.getByText(k.statuses.above_threshold!)).toBeDefined()
    expect(screen.getByText(k.statuses.stale!)).toBeDefined()
    expect(screen.getByText(k.statuses.insufficient!)).toBeDefined()
    expect(screen.queryByText(k.statuses.calibrated!)).toBeNull()
  })

  it('queues a calibration run of a scorer', async () => {
    const calls = calibrationPanel(
      board({ calibration: { falsePassMax: 0.2, looptrace: LIMITS, scorers: [calibration()] } }),
    )
    render(<Page />)
    await open()
    fireEvent.click(screen.getByRole('button', { name: k.runOf(c.scorers.efficiency ?? '') }))
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        path: '/api/panel/self-improvement/calibration',
        body: { scorer: 'efficiency' },
      }),
    )
  })

  it('offers a pass that went badly, shows what the judge reads and stores the label picked', async () => {
    const calls = calibrationPanel(board())
    render(<Page />)
    await open()
    expect(await screen.findByText(k.signals.out_of_time)).toBeDefined()
    expect(screen.getByText(k.signals.sent_back)).toBeDefined()
    const name = c.scorers.efficiency ?? ''
    const select = screen.getByLabelText(k.labelOf(name, 41)) as HTMLSelectElement
    // Only the scorer's judged labels: the one for "cannot tell" is no label to compare a judge with.
    expect([...select.options].map((o) => o.value)).toEqual([
      '',
      'efficient',
      'minor_waste',
      'significant_waste',
      'severely_wasteful',
    ])
    fireEvent.change(select, { target: { value: 'severely_wasteful' } })
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/panel/self-improvement/calibration/labels',
        body: { runId: 41, scorer: 'efficiency', label: 'severely_wasteful' },
      }),
    )
    fireEvent.click(screen.getAllByRole('button', { name: k.showEvidence })[0]!)
    expect(await screen.findByText(/starting/)).toBeDefined()
  })

  it('names every signal the server sends in both languages', () => {
    for (const signal of CALIBRATION_SIGNALS) {
      expect(en.selfImprovement.calibration.signals[signal]).toMatch(/\S/)
      expect(ptBR.selfImprovement.calibration.signals[signal]).toMatch(/\S/)
      expect(ptBR.selfImprovement.calibration.signals[signal]).not.toBe(signal)
      expect(en.selfImprovement.calibration.signals[signal]).not.toBe(signal)
    }
  })

  it('saves the false-pass threshold the owner sets, as a share', async () => {
    const calls = calibrationPanel(board())
    render(<Page />)
    await openSettings()
    fireEvent.change(screen.getByLabelText(s.falsePassLabel), { target: { value: '10' } })
    const section = within(
      screen.getByLabelText(s.falsePassLabel).closest('section') as HTMLElement,
    )
    fireEvent.click(section.getByRole('button', { name: s.save }))
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/panel/self-improvement/settings',
        body: { falsePassMax: 0.1 },
      }),
    )
  })
})
