import { useState } from 'react'
import { useSearchParams } from 'react-router'

import type { PendingScorers as Pending, SelfImprovementBoard } from '../../shared/panel'
import {
  PageHeader,
  Pane,
  Quiet,
  Stats,
  Surface,
  Workbench,
  type Tone,
} from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import { ago } from '../lib/format'
import { useResource } from '../lib/live'
import { percent, smallMoney, totalsOf } from '../lib/self-improvement'

import { Calibration } from './calibration'
import { PendingScorers, ScorerForm } from './scorer-form'
import { Settings } from './settings'

import {
  Cycle,
  Dot,
  Proposals,
  Rules,
  ScorerCard,
  VERDICT_FILTERS,
  Verdicts,
  matches,
  type VerdictFilter,
} from './parts'

const MODE_TONE: Record<SelfImprovementBoard['mode'], Tone> = {
  off: 'neutral',
  trial: 'info',
  auto: 'success',
}

const TABS = ['verdicts', 'proposals', 'rules', 'calibration', 'settings', 'create'] as const
type Tab = (typeof TABS)[number]

const SEGMENT = (on: boolean) =>
  `h-8 shrink-0 px-3 text-sm ${on ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`

/** The self-improvement page: how the agents were judged, verdict by verdict, and what the factory proposed. */
export default function SelfImprovementPage() {
  const { t } = useCopy()
  const c = t.selfImprovement
  const board = useResource<SelfImprovementBoard>('/api/panel/self-improvement', { stream: false })
  // Read on GitHub, apart from the board, so a GitHub that does not answer leaves the rest of the page.
  const pending = useResource<Pending>('/api/panel/self-improvement/scorers', { stream: false })
  const [picked, setPicked] = useState<string>()
  const [params, setParams] = useSearchParams()
  const tab = TABS.find((name) => name === params.get('tab')) ?? TABS[0]
  const filter: VerdictFilter =
    VERDICT_FILTERS.find((name) => name === params.get('filter')) ?? 'all'
  /** Keeps a choice in the address, where a reload or a shared link finds it. The first one is left out. */
  const choose = (key: 'tab' | 'filter', value: string, first: string) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value === first) next.delete(key)
        else next.set(key, value)
        return next
      },
      { replace: true },
    )
  const setTab = (value: Tab) => choose('tab', value, TABS[0])
  const setFilter = (value: VerdictFilter) => choose('filter', value, 'all')
  const data = board.data

  if (!data) {
    return (
      <>
        <PageHeader title={c.heading} lede={c.intro} />
        {board.error ? <p className="mb-3 text-sm text-destructive">{board.error}</p> : null}
        <Surface>
          <Quiet>{t.layout.loading}</Quiet>
        </Surface>
      </>
    )
  }

  const total = totalsOf(data.rates)
  const verdictCount = total.judged + total.unclear
  const filed = data.proposals.filter((p) => p.issueNumber !== null).length
  const ofScorer = data.verdicts.filter((v) => picked === undefined || v.scorer === picked)
  const shown = ofScorer.filter((v) => matches(v, filter))
  const proposals = data.proposals.filter((p) => picked === undefined || p.scorer === picked)
  const count: Record<Tab, number | undefined> = {
    verdicts: ofScorer.length,
    proposals: proposals.length,
    rules: undefined,
    calibration: undefined,
    settings: undefined,
    create: undefined,
  }

  return (
    <Workbench
      columns="grid-cols-[minmax(340px,2fr)_minmax(0,5fr)]"
      header={
        <>
          <PageHeader
            title={c.heading}
            lede={c.intro}
            actions={
              <div
                title={c.modeAbout[data.mode]}
                className="flex items-center gap-2 rounded-md border border-border px-3 py-1.5 text-sm"
              >
                <Dot tone={MODE_TONE[data.mode]} />
                <span className="font-medium text-foreground">{c.modes[data.mode]}</span>
              </div>
            }
          />
          {board.error ? <p className="mb-3 text-sm text-destructive">{board.error}</p> : null}
          <div className="mb-4 space-y-4">
            <Stats
              label={c.heading}
              items={[
                {
                  label: c.stats.judged,
                  value: verdictCount,
                  note: verdictCount === 0 ? c.stats.none : c.stats.judgedNote(total.unclear),
                },
                {
                  label: c.stats.rate,
                  value: percent(total.passed, total.judged) ?? '–',
                  note:
                    total.judged === 0
                      ? c.stats.none
                      : c.stats.rateNote(total.passed, total.judged),
                },
                {
                  label: c.stats.waiting,
                  value: total.waiting,
                  note: c.stats.waitingNote(data.limits.due),
                },
                {
                  label: c.stats.proposals,
                  value: data.proposals.length,
                  note: c.stats.proposalsNote(filed),
                },
                {
                  label: c.stats.cost,
                  value: smallMoney(total.costUsd),
                  note:
                    verdictCount === 0
                      ? c.stats.none
                      : c.stats.costNote(smallMoney(total.costUsd / verdictCount)),
                },
                {
                  label: c.stats.last,
                  value: data.lastVerdictAt
                    ? ago(data.lastVerdictAt, Date.now(), t.time)
                    : c.stats.never,
                  note: c.modes[data.mode],
                },
              ]}
            />
            <Cycle board={data} />
          </div>
        </>
      }
    >
      <Pane label={c.scorersTitle}>
        <ScorerCard
          title={c.all}
          about={c.allAbout}
          rates={data.rates}
          byRole={false}
          current={picked === undefined}
          onPick={() => setPicked(undefined)}
          due={data.limits.due}
          passing={data.limits.passingScore}
        />
        {data.rules.map((rule) => (
          <ScorerCard
            key={rule.scorer}
            title={c.scorers[rule.scorer] ?? rule.title}
            about={c.about[rule.scorer] ?? ''}
            off={!rule.enabled}
            rates={data.rates.filter((rate) => rate.scorer === rule.scorer)}
            looptrace={data.looptraceScores.find((view) => view.scorer === rule.scorer)}
            current={picked === rule.scorer}
            onPick={() => setPicked(rule.scorer)}
            due={data.limits.due}
            passing={data.limits.passingScore}
          />
        ))}
        <PendingScorers
          pending={pending.data?.scorers ?? []}
          error={pending.error}
          onRetry={pending.reload}
        />
      </Pane>
      <Pane>
        <Surface padded={false}>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div
              role="tablist"
              aria-label={c.tabs.label}
              className="flex overflow-hidden rounded-md border border-border"
            >
              {TABS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={tab === name}
                  onClick={() => setTab(name)}
                  className={SEGMENT(tab === name)}
                >
                  {c.tabs[name]}
                  {count[name] === undefined ? null : (
                    <span className="ml-1.5 font-mono text-xs tabular-nums text-muted-foreground">
                      {count[name]}
                    </span>
                  )}
                </button>
              ))}
            </div>
            {tab === 'verdicts' ? (
              <div
                role="group"
                aria-label={c.filters.label}
                className="flex overflow-hidden rounded-md border border-border"
              >
                {VERDICT_FILTERS.map((name) => (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={filter === name}
                    onClick={() => setFilter(name)}
                    className={SEGMENT(filter === name)}
                  >
                    {c.filters[name]}
                    <span className="ml-1.5 font-mono text-xs tabular-nums text-muted-foreground">
                      {ofScorer.filter((v) => matches(v, name)).length}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <div role="tabpanel" aria-label={c.tabs[tab]}>
            {tab === 'verdicts' ? (
              <Verdicts
                verdicts={shown}
                repository={data.repository}
                filtered={filter !== 'all' || picked !== undefined}
              />
            ) : tab === 'proposals' ? (
              <Proposals proposals={proposals} repository={data.repository} />
            ) : tab === 'rules' ? (
              <Rules rule={data.rules.find((rule) => rule.scorer === picked)} board={data} />
            ) : tab === 'calibration' ? (
              <Calibration board={data} reload={board.reload} />
            ) : tab === 'settings' ? (
              <Settings board={data} reload={board.reload} />
            ) : (
              <ScorerForm
                repository={data.repository}
                passing={data.limits.passingScore}
                onOpened={pending.reload}
              />
            )}
          </div>
        </Surface>
      </Pane>
    </Workbench>
  )
}
