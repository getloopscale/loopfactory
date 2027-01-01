// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  ReleaseCheckBoard,
  ReleaseCheckFindingView,
  ReleaseCheckJourneyView,
  ReleaseCheckRoundView,
} from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import Page from './page'

window.localStorage.setItem(LANGUAGE_KEY, 'en')
const render = (ui: ReactElement) =>
  rtlRender(<MemoryRouter>{ui}</MemoryRouter>, { wrapper: CopyProvider })

const c = en.releaseCheck

const round = (over: Partial<ReleaseCheckRoundView>): ReleaseCheckRoundView => ({
  id: 1,
  tag: 'v1.0.0',
  sha: 'abc',
  mode: 'auto',
  state: 'found',
  skippedTags: [],
  startedAt: new Date().toISOString(),
  endedAt: null,
  reason: null,
  journeys: [],
  findings: [],
  ...over,
})

const journey = (over: Partial<ReleaseCheckJourneyView>): ReleaseCheckJourneyView => ({
  journey: 'release',
  title: 'Release what was delivered',
  state: 'passed',
  oracle: 'A tag appears.',
  observed: null,
  steps: ['Ask for a release.'],
  evidence: [],
  ...over,
})

const finding = (over: Partial<ReleaseCheckFindingView>): ReleaseCheckFindingView => ({
  id: 7,
  source: 'release',
  title: 'The tag is missing',
  severity: 'high',
  state: 'filed',
  steps: '1. Ask for a release. 2. Wait.\n3) Look again.',
  expected: 'A tag appears.',
  actual: 'No tag appears.',
  issueNumber: null,
  evidence: [],
  refusal: null,
  ...over,
})

const serve = (board: Partial<ReleaseCheckBoard>) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ repository: 'o/factory', mode: 'auto', staging: true, rounds: [], ...board }),
    ),
  )

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the release check board', () => {
  it('says no round has run when there is none', async () => {
    serve({})
    render(<Page />)

    expect(await screen.findByText(c.empty)).toBeTruthy()
    expect(screen.queryByText(c.off)).toBeNull()
    expect(screen.queryByText(c.noStaging)).toBeNull()
  })

  it.each([
    ['it is off', { mode: 'off' as const }, c.off],
    ['no staging is set', { staging: false }, c.noStaging],
  ])('says why no round starts when %s', async (_name, board, text) => {
    serve(board)
    render(<Page />)

    expect(await screen.findByText(text)).toBeTruthy()
  })

  it('says why a round ended before any agent ran', async () => {
    const why = 'staging serves commit ab40351b0000, not v1.0.0 (abc)'
    serve({ rounds: [round({ state: 'incomplete', reason: why })] })
    render(<Page />)

    expect(await screen.findByText(c.unrun(why))).toBeTruthy()
  })

  it.each([
    ['blocked', 'canary: No worker reached sandbox. Environment issue #100.'],
    ['incomplete', 'The round exceeded its six-hour time limit.'],
  ] as const)('shows the reason for a %s round', async (state, why) => {
    serve({ rounds: [round({ state, reason: why })] })
    render(<Page />)

    expect(await screen.findByText(c.unrun(why))).toBeTruthy()
    expect(screen.getByText(new RegExp(c.roundStates[state]))).toBeTruthy()
  })

  it('shows the newest round as a board, each journey and finding in the lane of its state', async () => {
    serve({
      rounds: [
        round({
          id: 2,
          tag: 'v1.1.0',
          skippedTags: ['v1.0.4', 'v1.0.3', 'v1.0.2', 'v1.0.1'],
          journeys: [
            journey({ state: 'failed', observed: 'No tag.' }),
            journey({
              journey: 'send-work-back',
              title: 'Send work back with a note',
              state: 'planned',
              oracle: 'It runs again.',
            }),
            journey({
              journey: 'read-a-failure',
              title: 'Read why a task failed',
              state: 'unknown',
              observed: 'The agent did not finish.',
            }),
          ],
          findings: [
            finding({ issueNumber: 41 }),
            finding({ id: 8, source: 'explorer', title: 'The menu overlaps', state: 'found' }),
          ],
        }),
        round({ id: 1, tag: 'v1.0.0', state: 'passed' }),
      ],
    })
    render(<Page />)

    const lane = async (name: string) => within(await screen.findByRole('region', { name }))
    const failed = await lane(c.lanes.failed)
    expect(failed.getByText('Release what was delivered')).toBeTruthy()
    expect(failed.getByText(`${c.journey}: ${c.journeyStates.failed}`)).toBeTruthy()
    expect(failed.getByText('No tag.', { exact: false })).toBeTruthy()
    // A journey nobody saw end did not pass: it sits with the failed ones under its own words.
    expect(failed.getByText(`${c.journey}: ${c.journeyStates.unknown}`)).toBeTruthy()
    expect((await lane(c.lanes.planned)).getByText('Send work back with a note')).toBeTruthy()
    expect((await lane(c.lanes.passed)).getByText(en.board.nothingHere)).toBeTruthy()
    expect((await lane(c.lanes.findings)).getByText('The menu overlaps')).toBeTruthy()
    const issues = await lane(c.lanes.issues)
    expect(issues.getByText('The tag is missing')).toBeTruthy()
    expect(issues.getByText(`${c.findingStates.filed}, ${c.severities.high}, release`)).toBeTruthy()
    expect(screen.getByText(/Also covers v1\.0\.4, v1\.0\.3, v1\.0\.2 and 1 more,/)).toBeTruthy()
    expect(
      screen.getByText(/v1\.1\.0, Auto, Found problems, .* 2 of 3 journeys ended, 2 findings/),
    ).toBeTruthy()
  })

  it('says on each card how much evidence it has', async () => {
    serve({
      rounds: [
        round({
          journeys: [
            journey({
              evidence: [
                { kind: 'step', by: 'journey:release', did: null, saw: 'a', url: null, shotId: 3 },
                {
                  kind: 'step',
                  by: 'journey:release',
                  did: null,
                  saw: 'b',
                  url: null,
                  shotId: null,
                },
              ],
            }),
          ],
          findings: [finding({})],
        }),
      ],
    })
    render(<Page />)

    expect(await screen.findByText(c.evidenceCount(2, 1))).toBeTruthy()
    expect(screen.getByText(c.evidenceCount(0, 0))).toBeTruthy()
  })

  it('says on the card of a held finding why the trust layer refused to file it', async () => {
    serve({
      rounds: [
        round({
          findings: [
            finding({ id: 7, title: 'Over the limit', state: 'held' }),
            finding({
              id: 8,
              title: 'Refused by the guard',
              state: 'held',
              refusal: { policy: 'pii_exposure', reason: 'The text looks like a phone number.' },
            }),
          ],
        }),
      ],
    })
    render(<Page />)

    const label = await screen.findByText(`${c.refused('pii_exposure')}:`)
    const card = label.closest('button')!
    expect(within(card).getByText('Refused by the guard')).toBeTruthy()
    expect(card.textContent).toContain('The text looks like a phone number.')
    expect(screen.getAllByText(`${c.refused('pii_exposure')}:`)).toHaveLength(1)
  })

  it('opens the details of a finding with its steps, its evidence and each screenshot', async () => {
    serve({
      rounds: [
        round({
          findings: [
            finding({
              issueNumber: 41,
              evidence: [
                {
                  kind: 'step',
                  by: 'journey:release',
                  did: 'Asked for a release.',
                  saw: 'The page said "No tag".',
                  url: 'https://staging.example/work',
                  shotId: 12,
                },
                {
                  kind: 'second_pass',
                  by: 'reproduce:7',
                  did: null,
                  saw: 'The same failure.',
                  url: null,
                  shotId: null,
                },
              ],
            }),
          ],
        }),
      ],
    })
    render(<Page />)

    fireEvent.click(await screen.findByRole('button', { name: /The tag is missing/ }))

    const details = within(screen.getByRole('dialog', { name: 'The tag is missing' }))
    expect(details.getAllByRole('listitem').map((li) => li.textContent)).toEqual(
      expect.arrayContaining(['Ask for a release.', 'Wait.', 'Look again.']),
    )
    expect(details.getByText('No tag appears.')).toBeTruthy()
    expect(details.getByRole('link', { name: c.issue(41) }).getAttribute('href')).toBe(
      'https://github.com/o/factory/issues/41',
    )
    const evidence = within(details.getByRole('list', { name: c.evidence }))
    expect(evidence.getByText('Asked for a release.')).toBeTruthy()
    expect(evidence.getByText('The page said "No tag".')).toBeTruthy()
    expect(evidence.getByText(`${c.page}: https://staging.example/work`)).toBeTruthy()
    expect(evidence.getByText('journey:release')).toBeTruthy()
    expect(evidence.getByText('reproduce:7')).toBeTruthy()
    const shot = evidence.getByRole('img', { name: c.shotOf('The page said "No tag".') })
    expect(shot.getAttribute('src')).toBe('/api/panel/release-check/shots/12')
    expect(shot.closest('a')?.getAttribute('href')).toBe('/api/panel/release-check/shots/12')
    expect(evidence.getAllByRole('img')).toHaveLength(1)
  })

  it('says that an item has no evidence, and that a journey has not run yet', async () => {
    serve({
      rounds: [
        round({
          journeys: [journey({ state: 'planned' })],
          findings: [finding({})],
        }),
      ],
    })
    render(<Page />)

    fireEvent.click(await screen.findByRole('button', { name: /The tag is missing/ }))
    expect(screen.getByText(c.noEvidence)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: c.close }))

    fireEvent.click(screen.getByRole('button', { name: /Release what was delivered/ }))
    expect(screen.getByText(c.notRunYet)).toBeTruthy()
    expect(screen.queryByText(c.noEvidence)).toBeNull()
  })

  it('closes the details with its button and with Escape', async () => {
    serve({ rounds: [round({ findings: [finding({})] })] })
    render(<Page />)
    const card = await screen.findByRole('button', { name: /The tag is missing/ })
    const shown = () => screen.queryByRole('dialog')

    fireEvent.click(card)
    expect(shown()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: c.close }))
    expect(shown()).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /The tag is missing/ }))
    fireEvent.keyDown(shown()!, { key: 'Escape' })
    expect(shown()).toBeNull()
  })

  it('shows another round when it is picked', async () => {
    serve({
      rounds: [
        round({ id: 2, tag: 'v1.1.0' }),
        round({
          id: 1,
          tag: 'v1.0.0',
          journeys: [journey({ journey: 'send-work-back', title: 'Send work back with a note' })],
        }),
      ],
    })
    render(<Page />)

    fireEvent.click(await screen.findByRole('button', { name: 'v1.0.0' }))

    expect(
      within(screen.getByRole('region', { name: c.lanes.passed })).getByText(
        'Send work back with a note',
      ),
    ).toBeTruthy()
  })
})
