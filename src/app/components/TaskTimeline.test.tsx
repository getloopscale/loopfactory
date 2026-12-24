// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Stage, TimelineEvent } from '../../shared/panel'
import { CopyProvider, DICTIONARIES, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { TaskTimeline } from './TaskTimeline'

afterEach(() => {
  cleanup()
  localStorage.removeItem(LANGUAGE_KEY)
})

const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 10, day, hour, minute).toISOString()
const ev = (id: number, stage: Stage, when: string): TimelineEvent => ({
  id,
  stage,
  at: when,
  detail: null,
})
const show = (events: TimelineEvent[], now: string) =>
  render(
    <CopyProvider>
      <TaskTimeline events={events} now={Date.parse(now)} />
    </CopyProvider>,
  )
const c = en.task.timelineView

describe('the timeline of a task', () => {
  const pullRequestUrl = 'https://github.com/getloopscale/factory-sandbox/pull/68'
  const done = (id: number, detail: Record<string, unknown>) => ({
    ...ev(id, 'done', at(27, 10, id)),
    detail: { pullRequestUrl, ...detail },
  })

  it.each(['en', 'pt-BR'] as const)('shows a recorded merge and its pull request in %s', (lang) => {
    localStorage.setItem(LANGUAGE_KEY, lang)
    show([done(1, { mergedSha: 'abc123456', preRelease: 'pre/7-def1234' })], at(27, 10, 2))

    const { stages, events } = DICTIONARIES[lang]
    expect(screen.getByText(stages.integrated)).toBeDefined()
    expect(screen.queryByText(stages.done)).toBeNull()
    expect(screen.getByRole('link', { name: pullRequestUrl }).getAttribute('href')).toBe(
      pullRequestUrl,
    )
    expect(screen.getByText(events.mergedAt('abc1234'), { exact: false })).toBeDefined()
  })

  it('does not show an integrated pull request as still running', () => {
    show([done(1, { mergedSha: 'abc1234' })], at(27, 10, 5))

    const row = screen.getByRole('list', { name: en.task.timeline })
    expect(row.textContent).not.toContain('4m')
    expect(row.querySelector('.animate-pulse')).toBeNull()
    expect(screen.getByRole('img').getAttribute('aria-label')).toContain('4m')
  })

  it('keeps an unexpected pull request URL as plain text', () => {
    const url = 'https://github.com.example.org/o/r/pull/68'
    show([done(1, { mergedSha: 'abc1234', pullRequestUrl: url })], at(27, 10, 2))

    expect(screen.getByText(url, { exact: false })).toBeDefined()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('distinguishes waiting for CI from a later integration', () => {
    show(
      [
        done(1, { awaitingChecks: ['CI'] }),
        done(2, { integratedBy: 'auto-merge', mergedSha: 'abc1234' }),
      ],
      at(27, 10, 3),
    )

    const timeline = within(screen.getByRole('list', { name: en.task.timeline }))
    const steps = timeline.getAllByRole('listitem')
    expect(steps[0]?.textContent).toContain(en.stages.waitingForChecks)
    expect(steps[1]?.textContent).toContain(en.stages.integrated)
    expect(steps[1]?.textContent).toContain(en.events.mergedBy('auto-merge', 'abc1234'))
    expect(steps[1]?.textContent).not.toContain(c.sofar('1m'))
  })

  it('keeps a pull request open when only the work commit is recorded', () => {
    show([done(1, { sha: 'abc1234' })], at(27, 10, 2))

    expect(screen.getByText(en.stages.done)).toBeDefined()
    expect(screen.getByText(c.sofar('1m'))).toBeDefined()
    expect(screen.queryByText(en.stages.integrated)).toBeNull()
  })

  it('identifies work already resolved without a pull request', () => {
    const detail = { resolved: true, sha: 'abc1234' }
    show([{ ...ev(1, 'done', at(27, 10, 1)), detail }], at(27, 10, 2))

    expect(screen.getByText(en.stages.alreadyResolved)).toBeDefined()
  })

  it('lists the stages oldest first, each with its name and how long the task stayed', () => {
    show(
      [
        ev(2, 'build', at(27, 10, 5)),
        ev(1, 'intake', at(27, 10, 0)),
        ev(3, 'released', at(27, 10, 35)),
      ],
      at(27, 12, 0),
    )

    const steps = within(screen.getByRole('list', { name: en.task.timeline })).getAllByRole(
      'listitem',
    )
    expect(steps.map((s) => s.getAttribute('data-stage'))).toEqual(['intake', 'build', 'released'])
    expect(steps[0]?.textContent).toContain(en.stages.intake)
    expect(steps[0]?.textContent).toContain('5m')
    expect(steps[1]?.textContent).toContain('30m')
    // A task that ended counts no time after it.
    expect(steps[2]?.textContent).not.toMatch(/\d+[smhd]\b/)
  })

  it('says the time of the stage the task is in runs still', () => {
    show([ev(1, 'intake', at(27, 10, 0)), ev(2, 'build', at(27, 10, 5))], at(27, 10, 25))

    expect(screen.getByText(c.sofar('20m'))).toBeDefined()
  })

  it('splits the time by who had the task, with the share of each', () => {
    show(
      [
        ev(1, 'intake', at(27, 10, 0)),
        ev(2, 'build', at(27, 10, 10)),
        ev(3, 'handoff', at(27, 10, 40)),
        ev(4, 'released', at(27, 11, 40)),
      ],
      at(27, 12, 0),
    )

    const bar = screen.getByRole('img', {
      name: `${c.groups.queue} 10m, ${c.groups.agent} 30m, ${c.groups.person} 1h`,
    })
    const widths = [...bar.querySelectorAll<HTMLElement>('[data-group]')].map((g) => [
      g.dataset.group,
      g.style.width,
    ])
    expect(widths).toEqual([
      ['queue', '10%'],
      ['agent', '30%'],
      ['person', '60%'],
    ])
    expect(screen.getByText('60%')).toBeDefined()
  })

  it('starts a new day with a heading', () => {
    show([ev(1, 'intake', at(26, 23, 0)), ev(2, 'build', at(27, 1, 0))], at(27, 2, 0))

    const day = new Intl.DateTimeFormat('en', { weekday: 'short', day: 'numeric', month: 'short' })
    expect(screen.getByText(day.format(new Date(at(26, 23, 0))))).toBeDefined()
    expect(screen.getByText(day.format(new Date(at(27, 1, 0))))).toBeDefined()
  })

  it('shows no bar for a task with no event', () => {
    show([], at(27, 10, 0))

    expect(screen.queryByText(c.where)).toBeNull()
  })
})
