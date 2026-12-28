// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { automationsView } from '../../server/panel/automations'
import type { AutomationsView } from '../../shared/panel'
import { triggers } from '../../shared/repository-configuration'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { announceChange } from '../lib/live'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'
import Page from './page'

const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

const at = new Date(Date.now() - 3 * 60_000).toISOString()
const VIEW: AutomationsView = automationsView(
  { FACTORY_IMPROVER_MODE: 'auto', FACTORY_COORDINATOR_MODE: 'yes' },
  {
    releaseOverrides: 2,
    latest: {
      release_check_round: {
        table: 'release_check_round',
        at,
        summary: 'v1.2.0, trial, passed, o/f',
      },
      improver_decision: {
        table: 'improver_decision',
        at,
        summary: 'skipped, auto, o/r, missing_test',
        reason: 'a task is running',
      },
    },
  },
)

const serve = (answer: () => Response) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => answer()),
  )

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const rowOf = async (id: string) =>
  within((await screen.findByText(id, { selector: 'span.font-mono' })).closest('li')!)

describe('the automations page (#1099)', () => {
  it('lists every automation with what it does, under crons or steps', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(() => Response.json(VIEW))
    render(<Page />)

    const crons = within(await screen.findByRole('list', { name: en.automations.crons }))
    const steps = within(screen.getByRole('list', { name: en.automations.steps }))
    for (const a of VIEW.automations) {
      const group = a.kind === 'cron' ? crons : steps
      expect(
        group.getByText(en.automations.about[a.id as keyof typeof en.automations.about]),
      ).toBeTruthy()
    }
    expect(steps.getByText(en.automations.everyRun)).toBeTruthy()
    expect(crons.getByText('17 4 * * *')).toBeTruthy()
  })

  it('shows each mode in force, the variable that sets it and where it came from', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(() => Response.json(VIEW))
    render(<Page />)

    const improve = await rowOf('improve')
    const modes = within(improve.getByRole('list', { name: 'improve' }))
    expect(modes.getByText('FACTORY_IMPROVER_MODE')).toBeTruthy()
    expect(modes.getByText('auto')).toBeTruthy()
    expect(modes.getByText(en.automations.sources.environment)).toBeTruthy()

    const coordinate = within((await rowOf('coordinate')).getByRole('list', { name: 'coordinate' }))
    expect(coordinate.getByText(en.automations.invalid('yes'))).toBeTruthy()
    expect(coordinate.getByText('manual')).toBeTruthy()
    expect(coordinate.getByText(`${en.automations.overrides(2)}`)).toBeTruthy()
    expect(coordinate.getAllByText(en.automations.sources.default).length).toBeGreaterThan(0)
  })

  it('shows the newest decision, says when none was recorded, and when an automation records none', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(() => Response.json(VIEW))
    render(<Page />)

    const improve = await rowOf('improve')
    expect(improve.getByText(en.automations.lastDecision, { exact: false })).toBeTruthy()
    expect(improve.getByText('skipped, auto, o/r, missing_test')).toBeTruthy()
    expect(improve.getByText('a task is running')).toBeTruthy()
    expect(improve.getByText(en.time.minutesAgo(3), { exact: false })).toBeTruthy()
    expect((await rowOf('schedule')).getByText(en.automations.noDecision)).toBeTruthy()
    expect((await rowOf('supervise')).getByText(en.automations.noHistory)).toBeTruthy()
    expect(screen.getByText(en.automations.timeNote)).toBeTruthy()
  })

  it('dates the newest decision in full and names it a decision, never a run', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(() => Response.json(VIEW))
    render(<Page />)

    const improve = await rowOf('improve')
    const time = improve.getByText(new Date(at).toLocaleString('en'), { exact: false })
    expect(time.closest('time')?.getAttribute('dateTime')).toBe(at)
    for (const id of ['improve', 'schedule', 'supervise'])
      expect(
        (await rowOf(id)).getByText(en.automations.lastDecision, { exact: false }),
      ).toBeTruthy()
  })

  it('says of every cron that its last pass is not recorded, and of a step nothing of the kind', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(() => Response.json(VIEW))
    render(<Page />)

    const crons = within(await screen.findByRole('list', { name: en.automations.crons }))
    const cronCount = VIEW.automations.filter((a) => a.kind === 'cron').length
    expect(crons.getAllByText(en.automations.lastPass)).toHaveLength(cronCount)
    const steps = within(screen.getByRole('list', { name: en.automations.steps }))
    expect(steps.queryByText(en.automations.lastPass)).toBeNull()
  })

  it('says it loads, then the error the server gave', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    serve(() => Response.json({ message: 'database is down' }, { status: 500 }))
    render(<Page />)

    expect(screen.getAllByText(en.layout.loading).length).toBe(3)
    await waitFor(() => {
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
        'database is down',
        'database is down',
      ])
    })
    expect(screen.queryByText(en.layout.loading)).toBeNull()
  })

  it('speaks Portuguese', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    serve(() => Response.json(VIEW))
    render(<Page />)

    expect(await screen.findByRole('heading', { name: ptBR.automations.heading })).toBeTruthy()
    expect(screen.getByText(ptBR.automations.about.improve)).toBeTruthy()
    expect((await rowOf('schedule')).getByText(ptBR.automations.noDecision)).toBeTruthy()
    expect((await rowOf('schedule')).getByText(ptBR.automations.lastPass)).toBeTruthy()
  })
})

vi.mock('../components/Assist', () => ({ Assist: () => null }))
it('lists every trigger and saves a repository override', async () => {
  window.localStorage.setItem(LANGUAGE_KEY, 'en')
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      writes.push(JSON.parse(String(init.body)))
      return Response.json({})
    }
    return Response.json(
      url.includes('repository-configuration')
        ? {
            repository: 'o/r',
            repositoryEnabled: true,
            reviewExternalPulls: true,
            repositories: ['o/r'],
            history: [],
            skills: {},
            gated: false,
          }
        : VIEW,
    )
  })
  render(<Page />)
  const c = en.configuration
  await screen.findByText(c.events.issue_labeled)
  for (const name of Object.values(c.events)) expect(screen.getByLabelText(name)).toBeTruthy()
  const check = screen.getByRole('checkbox', { name: c.events.check_suite_completed })
  fireEvent.click(check)
  expect(check.getAttribute('aria-checked')).toBe('false')
  expect(within(check.closest('div')!).getByText('Effective now: Enabled')).toBeTruthy()
  fireEvent.change(screen.getByLabelText(c.label), { target: { value: 'build' } })
  fireEvent.click(screen.getByText(c.save))
  await screen.findByText(c.saved)
  expect(writes).toEqual([
    {
      repository: 'o/r',
      section: 'triggers',
      expected: 0,
      value: {
        issue_labeled: { enabled: true, label: 'build' },
        check_suite_completed: { enabled: false },
      },
    },
  ])
})

it('shows the non-relaxable trust limits and the effective selection, including older impossible filters', async () => {
  window.localStorage.setItem(LANGUAGE_KEY, 'en')
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(
      url.includes('repository-configuration')
        ? {
            repository: 'o/r',
            repositoryEnabled: true,
            reviewExternalPulls: true,
            repositories: ['o/r'],
            history: [
              {
                id: 1,
                state: 'active',
                at: new Date().toISOString(),
                value: {
                  answer: { enabled: true, associations: ['NONE'] },
                  pull_request_to_review: { enabled: true, associations: ['MEMBER', 'OWNER'] },
                },
              },
            ],
            skills: {},
            gated: false,
          }
        : VIEW,
    ),
  )
  render(<Page />)
  const events = en.configuration.events
  for (const key of [
    'answer',
    'pull_request_to_review',
    'pull_request_review_submitted',
    'pull_request_review_comment_created',
    'pull_request_comment_created',
  ] as const) {
    const group = within((await screen.findByLabelText(events[key])).closest('div')!)
    expect(group.queryByLabelText('NONE')).toBeNull()
    expect(group.getByLabelText('OWNER')).toBeTruthy()
    expect(group.getByLabelText('COLLABORATOR')).toBeTruthy()
    expect(!!group.queryByLabelText('MEMBER')).toBe(key !== 'pull_request_to_review')
    expect(group.getByText(/Cannot be expanded/)).toBeTruthy()
    if (key === 'answer') {
      expect(group.getByText(/No eligible authors/)).toBeTruthy()
      expect(group.getByText('Effective now: Disabled')).toBeTruthy()
    }
    if (key === 'pull_request_to_review')
      expect(group.getByText('Author association: OWNER')).toBeTruthy()
  }
})

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const)(
  'shows effective trigger states with repository enabled %s and external reviews %s',
  async (repositoryEnabled, reviewExternalPulls) => {
    window.localStorage.setItem(LANGUAGE_KEY, 'en')
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(
        url.includes('repository-configuration')
          ? {
              repository: 'o/r',
              repositories: ['o/r'],
              repositoryEnabled,
              reviewExternalPulls,
              history: [
                {
                  id: 2,
                  state: 'active',
                  at,
                  value: {
                    check_run_completed: { enabled: false },
                    pull_request_comment_created: { enabled: true },
                  },
                },
              ],
              skills: {},
              gated: false,
            }
          : VIEW,
      ),
    )
    render(<Page />)
    for (const [key, name] of Object.entries(en.configuration.events)) {
      const toggle = await screen.findByLabelText<HTMLInputElement>(name)
      const row = within(toggle.closest('div')!)
      const needsRepo = [
        'issue_labeled',
        'pull_request_comment_created',
        'pull_request_review_submitted',
        'pull_request_review_comment_created',
        'pull_request_to_review',
      ].includes(key)
      const blocked = needsRepo && !repositoryEnabled
      const reviewOff = key === 'pull_request_to_review' && !reviewExternalPulls
      const configured = key !== 'check_run_completed'
      expect(toggle.getAttribute('aria-checked')).toBe(String(configured))
      expect(
        row.getByText(
          configured && !blocked && !reviewOff
            ? 'Effective now: Enabled'
            : 'Effective now: Disabled',
        ),
      ).toBeTruthy()
      expect(!!row.queryByText('This repository is disabled.')).toBe(blocked)
      expect(!!row.queryByText('External pull request reviews are off for this repository.')).toBe(
        reviewOff,
      )
    }
  },
)

it('keeps saved label and author filters visible while editing preferences', async () => {
  window.localStorage.setItem(LANGUAGE_KEY, 'en')
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(
      url.includes('repository-configuration')
        ? {
            repository: 'o/r',
            repositories: ['o/r'],
            repositoryEnabled: true,
            reviewExternalPulls: true,
            skills: {},
            history: [
              {
                id: 1,
                at,
                state: 'active',
                value: {
                  issue_labeled: { enabled: true, label: 'ready', associations: ['OWNER'] },
                },
              },
            ],
          }
        : VIEW,
    ),
  )
  render(<Page />)
  const events = en.configuration.events
  const answer = within((await screen.findByLabelText(events.answer)).closest('div')!)
  expect(
    answer.getByText(
      /OWNER, MEMBER, COLLABORATOR or users with verified write, maintain or admin access/,
    ),
  ).toBeTruthy()
  fireEvent.click(answer.getByLabelText('MEMBER'))
  expect(answer.getByText('Author association: MEMBER')).toBeTruthy()
  expect(answer.getByText(/verified write, maintain or admin access/)).toBeTruthy()
  fireEvent.change(screen.getByLabelText(en.configuration.label), { target: { value: 'draft' } })
  for (const key of ['issue_labeled', 'issue_unlabeled'] as const) {
    expect(document.getElementById('effective-' + key)?.textContent).toContain(
      'Intake labels: factory, ready',
    )
  }
  fireEvent.click(
    within(screen.getByLabelText(events.issue_labeled).closest('div')!).getByLabelText('OWNER'),
  )
  expect(document.getElementById('effective-issue_labeled')?.textContent).toContain(
    'Author association: OWNER',
  )
})

it('keeps trigger edits when a refresh discovers another save', async () => {
  window.localStorage.setItem(LANGUAGE_KEY, 'en')
  let id = 1
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(
      url.includes('repository-configuration')
        ? {
            repository: 'o/r',
            repositories: ['o/r'],
            repositoryEnabled: true,
            reviewExternalPulls: true,
            skills: {},
            history: [
              {
                id,
                at,
                state: 'active',
                value: { issue_labeled: { enabled: true, label: 'saved' + id } },
              },
            ],
          }
        : VIEW,
    ),
  )
  render(<Page />)
  fireEvent.change(await screen.findByDisplayValue('saved1'), { target: { value: 'local' } })
  id++
  announceChange()
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('#2 Active'))
  expect(screen.getByDisplayValue('local')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('newer version')
  fireEvent.click(screen.getByText('Discard draft and load latest'))
  expect(screen.getByDisplayValue('saved2')).toBeTruthy()
})

it('lists each saved filter for the selected repository, including the shared intake labels', async () => {
  window.localStorage.setItem(LANGUAGE_KEY, 'en')
  vi.stubGlobal('fetch', async (url: string) => {
    const repository = url.includes('repository=two') ? 'two' : 'one'
    return Response.json(
      url.includes('repository-configuration')
        ? {
            repository,
            repositories: ['one', 'two'],
            repositoryEnabled: true,
            reviewExternalPulls: true,
            skills: {},
            history: [
              {
                id: 1,
                at,
                state: 'active',
                value: {
                  issue_labeled: {
                    enabled: true,
                    label: repository === 'two' ? 'factory' : 'ready',
                  },
                  answer: { enabled: true, associations: ['OWNER'] },
                },
              },
            ],
          }
        : VIEW,
    )
  })
  render(<Page />)
  fireEvent.change(await screen.findByLabelText(en.configuration.repository), {
    target: { value: 'two' },
  })
  await screen.findByDisplayValue('factory')
  for (const key of triggers) {
    const toggle = screen.getByLabelText(en.configuration.events[key])
    const state = document.getElementById(toggle.getAttribute('aria-describedby')!)!
    expect(state.textContent).toContain('Effective now: Enabled')
    if (key === 'issue_labeled' || key === 'issue_unlabeled')
      expect(within(state).getByText('Intake labels: factory')).toBeTruthy()
    const authors = within(state).queryByText(/^Author association/)
    if (key === 'check_run_completed' || key === 'check_suite_completed') expect(authors).toBeNull()
    else if (key === 'answer') expect(authors?.textContent).toBe('Author association: OWNER')
    else if (key === 'pull_request_to_review')
      expect(authors?.textContent).toBe('Author association: OWNER, COLLABORATOR')
    else if (key.startsWith('pull_request_'))
      expect(authors?.textContent).toBe('Author association: OWNER, MEMBER, COLLABORATOR')
    else expect(authors?.textContent).toBe('Author association: All eligible authors')
  }
})
