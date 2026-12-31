// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CoordinatorActionView, InboxItem, PulseReport, TaskCard } from '../../shared/panel'
import { card, decision, inboxItem, refusal, servePanel } from '../../test/cockpit-fixtures'
import { stateOf } from '../lib/cockpit'
import { en } from '../lib/copy/en'
import { announceChange } from '../lib/live'
import { WidthContext, type WidthClass } from '../lib/media'

import Page from './page'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const PULSE: PulseReport = {
  deliveredLastHour: 2,
  deliveredLast24Hours: 9,
  leadTimeP50Minutes: 41.6,
  queued: 4,
  working: 1,
}

/** What the page asks for: the tasks on the line and the six latest deliveries, with their total. */
const TASKS = '/api/panel/tasks?delivered=6'
const delivered = (tasks: TaskCard[]) =>
  tasks.filter((task) => stateOf(task, new Set()) === 'delivered').length

/** Answers what the page reads; the crew and an open task get the server's 404. */
function serve({
  tasks = [],
  items = [],
  actions = [],
  pulse = PULSE,
  deliveredTotal,
}: {
  tasks?: TaskCard[]
  items?: InboxItem[]
  actions?: CoordinatorActionView[]
  pulse?: PulseReport
  deliveredTotal?: number
} = {}) {
  servePanel({
    [TASKS]: { tasks, deliveredTotal: deliveredTotal ?? delivered(tasks) },
    '/api/panel/inbox': { items },
    '/api/panel/pulse': pulse,
    '/api/panel/coordinator': { actions },
  })
}

function show(at = '/cockpit', width: WidthClass = 'expanded') {
  render(
    <MemoryRouter initialEntries={[at]}>
      <WidthContext.Provider value={width}>
        <Page />
      </WidthContext.Provider>
    </MemoryRouter>,
  )
}

/** The group of rows under a heading, once the tasks arrived. */
async function section(state: keyof typeof en.cockpit.sections) {
  await waitFor(() => expect(screen.queryByText(en.layout.loading)).toBeNull())
  return within(screen.getByRole('region', { name: en.cockpit.sections[state].title }))
}

describe('the floor', () => {
  it('says it is loading until the tasks arrive, with no number for the day', () => {
    serve()

    show()

    expect(screen.getByText(en.layout.loading)).toBeDefined()
    expect(screen.getAllByText('…')).toHaveLength(4)
  })

  it('says what each group is missing when there is no task', async () => {
    serve()

    show()

    expect((await section('owner')).getByText(en.cockpit.sections.owner.empty)).toBeDefined()
    expect((await section('queued')).getByText(en.cockpit.sections.queued.empty)).toBeDefined()
    expect(
      (await section('delivered')).getByText(en.cockpit.sections.delivered.empty),
    ).toBeDefined()
  })

  it('shows the error of a read that failed', async () => {
    servePanel({
      [TASKS]: refusal('the tasks are out'),
      '/api/panel/inbox': { items: [] },
    })

    show()

    expect(await screen.findByText('the tasks are out')).toBeDefined()
  })

  it('lists a task the inbox asks about under the owner, with what is wanted', async () => {
    const task = card({ id: 1, title: 'Asking one', stage: 'waiting' })
    serve({ tasks: [task], items: [inboxItem(task, { kind: 'question', summary: 'Which one?' })] })

    show()

    const owner = await section('owner')
    expect(owner.getByText('Asking one')).toBeDefined()
    expect(owner.getByText(en.inbox.question)).toBeDefined()
    expect(owner.getByText('Which one?')).toBeDefined()
  })

  it('names the checks the factory runs on a task', async () => {
    serve({
      tasks: [card({ stage: 'verify', working: { step: 'checks', checks: ['lint', 'test'] } })],
    })

    show()

    const moving = await section('moving')
    expect(moving.getByText(en.board.steps.checks)).toBeDefined()
    expect(moving.getByText('lint, test')).toBeDefined()
  })

  it('says the step of the agent at work on a task', async () => {
    serve({
      tasks: [card({ working: { step: 'building', agent: 'codex', model: 'gpt-9', attempt: 2 } })],
    })

    show()

    expect((await section('moving')).getByText('building, attempt 2')).toBeDefined()
  })

  it('says approved work nobody works on waits to integrate', async () => {
    serve({ tasks: [card({ stage: 'done' })] })

    show()

    expect((await section('moving')).getByText(en.cockpit.waitsMerge)).toBeDefined()
  })

  it('says a task whose held configuration is evaluated, with when it started, or its place in line', async () => {
    const started = new Date(Date.now() - 67 * 60_000).toISOString()
    serve({
      tasks: [
        card({ id: 1, stage: 'pr', evaluation: { state: 'running', since: started } }),
        card({ id: 2, stage: 'pr', evaluation: { state: 'waiting', position: 1 } }),
      ],
    })

    show()

    const moving = await section('moving')
    expect(moving.getByText('Evaluating its held configuration, started 1h ago')).toBeDefined()
    expect(
      moving.getByText('Waits for the evaluation of its held configuration, place 1 in line'),
    ).toBeDefined()
    expect(moving.queryByText(en.cockpit.waitsMerge)).toBeNull()
  })

  it('says what holds a task on the line when something does', async () => {
    serve({
      tasks: [card({ stage: 'merge', queue: { position: 2, reasons: null, readiness: null } })],
    })

    show()

    expect((await section('moving')).getByText('Place 2 in the queue')).toBeDefined()
  })

  it('says a stopped task with no known reason waits for the coordinator', async () => {
    serve({
      tasks: [card({ id: 3, stage: 'failed' })],
      actions: [decision({ taskId: 3, reason: 'Escalated before' })],
    })

    show()

    const factory = await section('factory')
    expect(factory.getByText(en.cockpit.handledNoReason)).toBeDefined()
    expect(factory.queryByText('Escalated before')).toBeNull()
  })

  it("says why the factory holds a task, with the coordinator's latest reason under it", async () => {
    const task = card({
      id: 3,
      stage: 'done',
      waitingOnBase: { branch: 'workspace', checks: ['test'], since: '2026-11-04T10:00:00Z' },
    })
    serve({
      tasks: [task],
      actions: [
        decision({ id: 2, taskId: 3, reason: 'The base is red' }),
        decision({ id: 1, taskId: 3, reason: 'An older reason' }),
      ],
    })

    show()

    const factory = await section('factory')
    expect(factory.getByText(en.cockpit.waitingOnBase('workspace', 1))).toBeDefined()
    expect(await factory.findByText('The base is red')).toBeDefined()
    expect(factory.queryByText('An older reason')).toBeNull()
  })

  it('says the place of a queued task, or only that it waits when it has none', async () => {
    serve({
      tasks: [
        card({ id: 1, stage: 'intake', queue: { position: 3, reasons: null, readiness: null } }),
        card({ id: 2, stage: 'intake' }),
      ],
    })

    show()

    const queued = await section('queued')
    expect(queued.getByText('Place 3 in the queue')).toBeDefined()
    expect(queued.getByText(en.cockpit.queuedNoPlace)).toBeDefined()
  })

  it('names the release of delivered work, else its pre-release, else says integrated', async () => {
    const tag = (name: string) => ({ tag: name, url: `https://example.test/${name}` })
    serve({
      tasks: [
        card({ id: 1, stage: 'released', release: tag('v1.2.0'), preRelease: tag('v1.2.0-rc.1') }),
        card({ id: 2, stage: 'done', integrated: true, preRelease: tag('v1.3.0-rc.1') }),
        card({ id: 3, stage: 'done', integrated: true }),
      ],
    })

    show()

    const delivered = await section('delivered')
    expect(delivered.getByText('v1.2.0')).toBeDefined()
    expect(delivered.getByText('v1.3.0-rc.1')).toBeDefined()
    expect(delivered.getByText(en.cockpit.delivered.integrated)).toBeDefined()
  })

  it('lists the rows of a group with the most recently touched first', async () => {
    serve({
      tasks: [
        card({ id: 1, title: 'Older', stage: 'intake', updatedAt: '2026-11-04T10:00:00Z' }),
        card({ id: 2, title: 'Newer', stage: 'intake', updatedAt: '2026-11-04T11:00:00Z' }),
      ],
    })

    show()

    const rows = (await section('queued')).getAllByRole('listitem')
    expect(rows.map((row) => within(row).getByText(/Older|Newer/).textContent)).toEqual([
      'Newer',
      'Older',
    ])
  })

  it('keeps only the tasks at a station when its name is pressed, and shows them all again on a second press', async () => {
    serve({
      tasks: [
        card({ id: 1, title: 'Waiting in line', stage: 'intake' }),
        card({ id: 2, title: 'Under review', stage: 'review' }),
      ],
    })

    show()
    await section('queued')
    const review = screen.getByRole('button', { name: /Review/ })
    expect(review.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(review)

    expect(review.getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText('Waiting in line')).toBeNull()
    expect(screen.getByText('Under review')).toBeTruthy()
    expect(screen.queryByRole('region', { name: en.cockpit.sections.queued.title })).toBeNull()

    fireEvent.click(review)

    expect(review.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByText('Waiting in line')).toBeTruthy()
  })

  it('keeps only the group of who acts next when it is picked from the column menu, kept in the address', async () => {
    serve({
      tasks: [
        card({ id: 1, title: 'Waiting in line', stage: 'intake' }),
        card({ id: 2, title: 'Under review', stage: 'review' }),
      ],
    })

    show('/cockpit?who=queued')
    await waitFor(() => expect(screen.queryByText(en.layout.loading)).toBeNull())

    expect(screen.getByRole('button', { name: en.cockpit.whoFilter }).textContent).toContain(
      en.cockpit.sections.queued.title,
    )
    expect(screen.getByText('Waiting in line')).toBeTruthy()
    expect(screen.queryByText('Under review')).toBeNull()
    expect(screen.queryByRole('region', { name: en.cockpit.sections.moving.title })).toBeNull()
  })

  it('combines who acts next with the station, and says when nothing matches', async () => {
    serve({ tasks: [card({ id: 1, title: 'Waiting in line', stage: 'intake' })] })

    show('/cockpit?who=queued&station=review')

    expect(await screen.findByText(en.cockpit.filteredEmpty)).toBeTruthy()
    expect(screen.queryByText('Waiting in line')).toBeNull()
  })

  it('says no task is at a station when none is', async () => {
    serve({ tasks: [card({ id: 1, title: 'Waiting in line', stage: 'intake' })] })

    show('/cockpit?station=merge')

    expect(await screen.findByText(en.cockpit.filteredEmpty)).toBeTruthy()
    expect(screen.queryByText('Waiting in line')).toBeNull()
  })

  it('reads the station from the address, and opening a task keeps it', async () => {
    serve({
      tasks: [
        card({ id: 1, title: 'Waiting in line', stage: 'intake' }),
        card({ id: 2, title: 'Under review', stage: 'review' }),
      ],
    })

    show('/cockpit?station=queue')
    await section('queued')

    expect(screen.getByRole('button', { name: /Queue/ }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText('Under review')).toBeNull()
    const link = screen.getByText('Waiting in line').closest('a')
    expect(new URLSearchParams(link?.getAttribute('href')?.split('?')[1]).get('station')).toBe(
      'queue',
    )
  })

  it('shows the six latest deliveries and links to the board for the rest', async () => {
    serve({
      tasks: Array.from({ length: 7 }, (_, index) =>
        card({ id: index + 1, stage: 'released', title: `Delivery ${index + 1}` }),
      ),
    })

    show()

    const delivered = await section('delivered')
    expect(delivered.getAllByRole('listitem')).toHaveLength(6)
    const all = delivered.getByRole('link', { name: en.cockpit.delivered.all(7) })
    expect(all.getAttribute('href')).toBe('/engineering')
  })

  it('counts every delivery from the total of the server while listing six', async () => {
    serve({
      tasks: Array.from({ length: 6 }, (_, index) =>
        card({ id: index + 1, stage: 'released', title: `Delivery ${index + 1}` }),
      ),
      deliveredTotal: 592,
    })

    show()

    const delivered = await section('delivered')
    expect(delivered.getAllByRole('listitem')).toHaveLength(6)
    expect(delivered.getByRole('link', { name: en.cockpit.delivered.all(592) })).toBeDefined()
  })

  it('lists under the owner a delivered task the server left out, from its inbox item', async () => {
    const task = card({ id: 9, stage: 'released', title: 'Old delivery asking' })
    serve({ tasks: [], deliveredTotal: 40, items: [inboxItem(task, { kind: 'question' })] })

    show()

    expect((await section('owner')).getByText('Old delivery asking')).toBeDefined()
  })

  it('keeps the last list with a note when a read fails', async () => {
    let reads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = String(url)
        if (path === TASKS)
          return ++reads === 1
            ? Response.json({ tasks: [card({ id: 1, title: 'Still here' })], deliveredTotal: 0 })
            : refusal('Failed to fetch')
        if (path === '/api/panel/inbox') return Response.json({ items: [] })
        return Response.json({ error: 'not found' }, { status: 404 })
      }),
    )

    show()
    expect(await screen.findByText('Still here')).toBeDefined()
    act(() => announceChange())

    expect(await screen.findByText(en.cockpit.stale('Failed to fetch'))).toBeDefined()
    expect(screen.getByText('Still here')).toBeDefined()
  })

  it('offers no link to the board when every delivery is shown', async () => {
    serve({ tasks: [card({ stage: 'released' })] })

    show()

    expect((await section('delivered')).queryByRole('link', { name: /on the board/ })).toBeNull()
  })

  it('counts the tasks that wait for the owner on the attention tab', async () => {
    const task = card({ id: 1, stage: 'handoff' })
    serve({ tasks: [task], items: [inboxItem(task, { kind: 'handoff' })] })

    show()

    const tab = await screen.findByRole('link', { name: /^Attention\s*1$/ })
    expect(tab.getAttribute('href')).toBe('/cockpit/attention')
  })

  it("shows the day's numbers, with the median lead time in whole minutes", async () => {
    serve()

    show()

    expect(await screen.findByText('42 min')).toBeDefined()
    expect(screen.getByText('9')).toBeDefined()
  })

  it('says there was no delivery when there is no lead time to show', async () => {
    serve({ pulse: { ...PULSE, leadTimeP50Minutes: null } })

    show()

    expect(await screen.findByText(en.cockpit.pulse.noDelivery)).toBeDefined()
  })

  it("lists the coordinator's latest decisions with what became of each", async () => {
    serve({
      actions: [
        decision({ id: 1, taskId: 11, action: 'send_back', outcome: 'applied', title: 'One' }),
        decision({ id: 2, taskId: 12, action: 'escalate', outcome: 'escalated', title: 'Two' }),
        decision({ id: 3, taskId: 13, action: 'scope', outcome: 'failed', title: 'Three' }),
        decision({ id: 4, taskId: 14, action: 'wait', outcome: 'deferred', title: 'Four' }),
      ],
    })

    show()

    const one = (await screen.findByText('send_back')).closest('a')
    expect(one?.getAttribute('href')).toBe('/cockpit?task=11')
    expect(one?.querySelector('[data-item-id]')?.textContent).toBe('#7')
    expect(one?.textContent).toContain('send_back Applied')
    expect(one?.textContent).toContain('#7 app One')
    expect(screen.getByText('escalate').closest('a')?.textContent).toContain('escalate Escalated')
    expect(screen.getByText('scope').closest('a')?.textContent).toContain('scope Failed')
    expect(screen.getByText('wait').closest('a')?.textContent).toContain('wait Read again later')
  })

  it('shows no more than the seven latest decisions', async () => {
    serve({
      actions: Array.from({ length: 8 }, (_, index) =>
        decision({ id: index + 1, taskId: index + 1, title: `Decision ${index + 1}` }),
      ),
    })

    show()

    await screen.findByText(/Decision 1$/)
    expect(screen.getAllByText(/Decision \d$/)).toHaveLength(7)
  })

  it('docks an open task beside the line on a wide screen, and closes it', async () => {
    serve({ tasks: [card({ id: 5 })] })
    show('/cockpit?task=5')
    expect(screen.getByRole('complementary', { name: en.work.sheetTitle })).toBeDefined()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.keyDown(document.body, { key: 'Escape' })

    await waitFor(() =>
      expect(screen.queryByRole('complementary', { name: en.work.sheetTitle })).toBeNull(),
    )
  })

  it('opens a task over the line on a narrow screen, and closes it', async () => {
    serve({ tasks: [card({ id: 5 })] })
    show('/cockpit?task=5', 'compact')
    const sheet = await screen.findByRole('dialog')
    const full = within(sheet).getByRole('link', { name: en.work.openInFull })
    expect(full.getAttribute('href')).toBe('/tasks/5')

    fireEvent.keyDown(sheet, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('opens no task when the address names none', async () => {
    serve()

    show('/cockpit', 'compact')

    await section('owner')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('complementary', { name: en.work.sheetTitle })).toBeNull()
  })
})
