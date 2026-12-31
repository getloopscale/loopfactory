import { Table } from '@getloopscale/ui'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Fragment, useState } from 'react'
import { Link } from 'react-router'
import { MetaLine } from 'loopzero-ui/meta-line'

import type {
  LoopTraceScoresView,
  ScorerDay,
  ScorerLabelCount,
  ScorerRateView,
  ScorerRuleView,
  ScorerVerdictView,
  SelfImprovementBoard,
} from '../../shared/panel'
import { Quiet, Row, Rows, TONE_DOT, type Tone } from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import { agentName, ago } from '../lib/format'
import {
  RESULT_TONE,
  labelTone,
  passTime,
  percent,
  smallMoney,
  totalsOf,
  trendPoints,
} from '../lib/self-improvement'

export const Dot = ({ tone }: { tone: Tone }) => (
  <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE_DOT[tone]}`} />
)

const LINK = 'font-medium text-foreground underline-offset-2 hover:underline'

const issueUrl = (repository: string, number: number) =>
  `https://github.com/${repository}/issues/${number}`

/** The labels a scorer answered as one bar, each as wide as its share, with the words for a screen reader. */
export function Distribution({
  labels,
  passing,
}: {
  labels: readonly ScorerLabelCount[]
  passing: number
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const answered = labels.filter((label) => label.count > 0)
  const total = answered.reduce((sum, label) => sum + label.count, 0)
  const name = (label: string) => c.labels[label] ?? label
  if (total === 0) return <div aria-hidden className="h-2 rounded-full bg-muted" />
  return (
    <div
      role="img"
      aria-label={c.distribution(answered.map((l) => `${name(l.label)} ${l.count}`).join(', '))}
      className="flex h-2 gap-px overflow-hidden rounded-full bg-muted"
    >
      {answered.map((label) => (
        <span
          key={label.label}
          title={`${name(label.label)}: ${label.count}`}
          className={TONE_DOT[labelTone(label, passing)]}
          style={{ width: `${(label.count / total) * 100}%` }}
        />
      ))}
    </div>
  )
}

const TREND = { width: 120, height: 28 }

/** The pass rate of each day with a verdict: a line through them and a point on each. */
export function Trend({ days }: { days: readonly ScorerDay[] }) {
  const { t } = useCopy()
  const points = trendPoints(days, TREND.width, TREND.height)
  return (
    <svg
      role="img"
      aria-label={t.selfImprovement.trend(days.length)}
      viewBox={`-3 -3 ${TREND.width + 6} ${TREND.height + 6}`}
      className="h-8 w-32 shrink-0"
    >
      <line
        x1={0}
        x2={TREND.width}
        y1={TREND.height}
        y2={TREND.height}
        className="stroke-border"
        strokeWidth={1}
      />
      {points.length > 1 ? (
        <polyline
          points={points.map((p) => `${p.x},${p.y}`).join(' ')}
          fill="none"
          className="stroke-muted-foreground"
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      ) : null}
      {points.map((p) => (
        <circle
          key={p.day}
          cx={p.x}
          cy={p.y}
          r={2.5}
          className={p.passed === p.judged ? 'fill-success' : 'fill-warning'}
        >
          <title>{`${p.day}: ${p.passed}/${p.judged}`}</title>
        </circle>
      ))}
    </svg>
  )
}

/** One agent of a scorer: its pass rate, the labels it got, the trend and how close it is to a proposal. */
function RoleLine({ rate, due, passing }: { rate: ScorerRateView; due: number; passing: number }) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const share = percent(rate.passed, rate.judged)
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{c.roles[rate.role] ?? rate.role}</span>
            <span className="font-mono tabular-nums text-muted-foreground">
              {share ? <MetaLine items={[share, c.judgedCount(rate.judged)]} /> : c.noneJudged}
            </span>
          </div>
          <div className="mt-1.5">
            <Distribution labels={rate.labels} passing={passing} />
          </div>
        </div>
        <Trend days={rate.days} />
      </div>
      {rate.waiting > 0 ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Dot tone="warning" />
          <span>{c.waitingOf(rate.waiting, due)}</span>
          <span aria-hidden className="h-1 min-w-8 flex-1 overflow-hidden rounded-full bg-muted">
            <span
              className="block h-full bg-warning"
              style={{ width: `${Math.min(100, (rate.waiting / due) * 100)}%` }}
            />
          </span>
        </div>
      ) : null}
    </div>
  )
}

/** A mean score LoopTrace gave, as a whole percentage, or a dash without one. */
const scoreOf = (score: number | null) => (score === null ? '–' : `${Math.round(score * 100)}%`)

/**
 * The score series LoopTrace holds for the scorer's current judge over the last 7 days (#1893), beside the factory's
 * own rates: a point a day, or why there is none.
 */
export function LoopTraceScores({ view }: { view: LoopTraceScoresView }) {
  const { t } = useCopy()
  const k = t.selfImprovement.looptraceScores
  return (
    <div className="space-y-1 text-xs" title={k.about(view.evaluator)}>
      <div className="font-medium text-foreground">{k.title}</div>
      {view.state === 'off' ? <p className="text-muted-foreground">{k.off}</p> : null}
      {view.state === 'unknown' ? (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Dot tone="warning" />
          {k.unknown(view.reason ?? '')}
        </p>
      ) : null}
      {view.state === 'answered' && view.points.length === 0 ? (
        <p className="text-muted-foreground">{k.none}</p>
      ) : null}
      {view.state === 'answered' && view.points.length > 0 ? (
        <ul aria-label={k.title} className="font-mono tabular-nums text-muted-foreground">
          {view.points.map((point) => (
            <li key={point.periodStart}>
              {k.point(point.periodStart.slice(0, 10), scoreOf(point.avgScore), point.samples)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** A scorer as a card the owner picks: what it asks, and each agent it judges. */
export function ScorerCard({
  title,
  about,
  rates,
  byRole = true,
  off = false,
  current,
  onPick,
  due,
  passing,
  looptrace,
}: {
  title: string
  about: string
  rates: readonly ScorerRateView[]
  /** The scorer's score series in LoopTrace (#1893); none on the card of every scorer. */
  looptrace?: LoopTraceScoresView
  /** Whether each agent gets a line of its own under the heading. */
  byRole?: boolean
  /** Whether the owner turned the scorer off. */
  off?: boolean
  current: boolean
  onPick: () => void
  due: number
  passing: number
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const total = totalsOf(rates)
  const share = percent(total.passed, total.judged)
  const tone: Tone = total.judged === 0 ? 'neutral' : total.failed > 0 ? 'warning' : 'success'
  return (
    <div
      className={`rounded-lg border ${current ? 'border-primary/60 bg-muted/40' : 'border-border bg-background'}`}
    >
      <button
        type="button"
        aria-pressed={current}
        onClick={onPick}
        className="flex w-full items-start gap-3 rounded-lg px-4 pt-3 pb-2 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="mt-1.5">
          <Dot tone={tone} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
            {title}
            {off ? (
              <span className="rounded border border-border px-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                {c.scorerOff}
              </span>
            ) : null}
          </span>
          <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">{about}</span>
        </span>
        <span className="shrink-0 text-right">
          <span className="block font-mono text-lg font-semibold leading-tight tabular-nums text-foreground">
            {share ?? '–'}
          </span>
          <span className="block font-mono text-[11px] text-muted-foreground">
            {total.judged === 0 ? c.noneJudged : c.judgedCount(total.judged)}
          </span>
        </span>
      </button>
      {byRole && rates.length > 0 ? (
        <div className="space-y-3 border-t border-border px-4 py-3">
          {rates.map((rate) => (
            <RoleLine key={`${rate.scorer}:${rate.role}`} rate={rate} due={due} passing={passing} />
          ))}
        </div>
      ) : null}
      {looptrace ? (
        <div className="border-t border-border px-4 py-3">
          <LoopTraceScores view={looptrace} />
        </div>
      ) : null}
    </div>
  )
}

/** The cycle as five steps in a row: how many passes got how far. */
export function Cycle({ board }: { board: SelfImprovementBoard }) {
  const { t } = useCopy()
  const c = t.selfImprovement.cycle
  const total = totalsOf(board.rates)
  const { funnel, limits } = board
  const steps: { name: string; value: number; about: string; tone: Tone }[] = [
    { name: c.passes, value: funnel.passes, about: c.passesAbout, tone: 'neutral' },
    {
      name: c.sampled,
      value: funnel.sampled,
      about: c.sampledAbout(funnel.pairs),
      tone: 'neutral',
    },
    {
      name: c.judged,
      value: funnel.judged,
      about: c.judgedAbout(funnel.pending, limits.perHour),
      tone: funnel.pending > 0 ? 'info' : 'success',
    },
    {
      name: c.failed,
      value: total.failed,
      about: c.failedAbout,
      tone: total.failed > 0 ? 'destructive' : 'success',
    },
    {
      name: c.proposed,
      value: total.failed - total.waiting,
      about: c.proposedAbout,
      tone: 'neutral',
    },
  ]
  return (
    <ol
      aria-label={c.title(limits.windowDays)}
      className="grid grid-cols-2 overflow-hidden rounded-lg border border-border bg-background sm:grid-cols-5"
    >
      {steps.map((step, at) => (
        <li
          key={step.name}
          className="relative border-b border-border px-4 py-3 last:border-b-0 sm:border-r sm:border-b-0 sm:last:border-r-0"
        >
          <span className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
            <span className="tabular-nums">{at + 1}</span>
            <Dot tone={step.tone} />
            <span className="truncate">{step.name}</span>
          </span>
          <span className="mt-1 block font-mono text-2xl font-semibold tabular-nums text-foreground">
            {step.value}
          </span>
          <span className="block text-xs leading-snug text-muted-foreground">{step.about}</span>
        </li>
      ))}
    </ol>
  )
}

export const VERDICT_FILTERS = ['all', 'failed', 'passed', 'unclear'] as const
export type VerdictFilter = (typeof VERDICT_FILTERS)[number]

export const matches = (verdict: ScorerVerdictView, filter: VerdictFilter): boolean =>
  filter === 'all' ||
  verdict.result === filter ||
  (filter === 'unclear' && verdict.result === 'error')

/** The verdicts as a table; a row opens what the judge saw. */
export function Verdicts({
  verdicts,
  repository,
  filtered,
}: {
  verdicts: readonly ScorerVerdictView[]
  repository: string
  /** Whether a filter or a scorer narrowed the list, which changes what an empty one says. */
  filtered: boolean
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const [open, setOpen] = useState<number>()
  if (verdicts.length === 0) return <Quiet>{filtered ? c.noVerdictsFiltered : c.noVerdicts}</Quiet>
  return (
    <div className="overflow-x-auto">
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.HeaderCell className="w-8" />
            <Table.HeaderCell>{c.columns.when}</Table.HeaderCell>
            <Table.HeaderCell>{c.columns.pass}</Table.HeaderCell>
            <Table.HeaderCell>{c.columns.result}</Table.HeaderCell>
            <Table.HeaderCell>{c.columns.label}</Table.HeaderCell>
            <Table.HeaderCell align="right">{c.columns.score}</Table.HeaderCell>
            <Table.HeaderCell align="right">{c.columns.time}</Table.HeaderCell>
            <Table.HeaderCell align="right">{c.columns.cost}</Table.HeaderCell>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {verdicts.map((v) => {
            const shown = open === v.id
            const Chevron = shown ? ChevronDown : ChevronRight
            return (
              <Fragment key={v.id}>
                <Table.Row className={shown ? 'bg-muted/40' : ''}>
                  <Table.Cell>
                    <button
                      type="button"
                      aria-expanded={shown}
                      aria-label={c.showDetails}
                      onClick={() => setOpen(shown ? undefined : v.id)}
                      className="grid size-6 place-items-center rounded hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <Chevron aria-hidden className="size-4 stroke-muted-foreground" />
                    </button>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap text-muted-foreground">
                    {ago(v.createdAt, Date.now(), t.time)}
                  </Table.Cell>
                  <Table.Cell>
                    <span className="block whitespace-nowrap font-medium text-foreground">
                      <MetaLine items={[`#${v.issueNumber}`, c.roles[v.role] ?? v.role]} />
                    </span>
                    <span className="block font-mono text-[11px] text-muted-foreground">
                      {c.scorers[v.scorer] ?? v.title}
                    </span>
                  </Table.Cell>
                  <Table.Cell>
                    <span className="flex items-center gap-2 whitespace-nowrap">
                      <Dot tone={RESULT_TONE[v.result]} />
                      {c.results[v.result]}
                    </span>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap">
                    {v.label ? (c.labels[v.label] ?? v.label) : '–'}
                  </Table.Cell>
                  <Table.Cell align="right" numeric>
                    {v.score === null ? '–' : v.score.toFixed(2)}
                  </Table.Cell>
                  <Table.Cell align="right" numeric className="whitespace-nowrap">
                    {passTime(v.durationMs)}
                  </Table.Cell>
                  <Table.Cell align="right" numeric>
                    {v.costUsd === null ? '–' : smallMoney(v.costUsd)}
                  </Table.Cell>
                </Table.Row>
                {shown ? (
                  <Table.Row className="border-b border-border bg-muted/40">
                    <Table.Cell />
                    <Table.Cell colSpan={7} className="max-w-3xl space-y-2 pt-1 pb-4">
                      <p>
                        <span className="block font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                          {c.saw}
                        </span>
                        {v.reason || '–'}
                      </p>
                      {v.cause ? (
                        <p>
                          <span className="block font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                            {c.cause}
                          </span>
                          {v.cause}
                        </p>
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        {c.passOf({
                          agent: agentName(v.harness),
                          model: v.model ?? '–',
                          cost: v.passCostUsd === null ? '–' : smallMoney(v.passCostUsd),
                        })}
                      </p>
                      <p className="flex flex-wrap gap-x-4 gap-y-1">
                        <Link to={`/tasks/${v.taskId}`} className={LINK}>
                          {c.openTask}
                        </Link>
                        {v.proposalIssue ? (
                          <a
                            href={issueUrl(repository, v.proposalIssue)}
                            target="_blank"
                            rel="noreferrer"
                            className={LINK}
                          >
                            {c.covered(v.proposalIssue)}
                          </a>
                        ) : null}
                      </p>
                    </Table.Cell>
                  </Table.Row>
                ) : null}
              </Fragment>
            )
          })}
        </Table.Body>
      </Table>
    </div>
  )
}

const OUTCOME_TONE: Record<SelfImprovementBoard['proposals'][number]['outcome'], Tone> = {
  proposed: 'success',
  skipped: 'neutral',
  error: 'destructive',
}

/** What the factory proposed, newest first. */
export function Proposals({
  proposals,
  repository,
}: {
  proposals: SelfImprovementBoard['proposals']
  repository: string
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  if (proposals.length === 0) return <Quiet>{c.noProposals}</Quiet>
  return (
    <Rows label={c.proposals}>
      {proposals.map((p) => (
        <Row
          key={p.id}
          lead={<Dot tone={OUTCOME_TONE[p.outcome]} />}
          title={
            p.mode === 'trial' && p.outcome === 'proposed' ? c.trialOnly : c.outcomes[p.outcome]
          }
          meta={c.proposalLine({
            scorer: c.scorers[p.scorer] ?? p.title,
            role: c.roles[p.role] ?? p.role,
            verdicts: p.verdicts,
            when: ago(p.createdAt, Date.now(), t.time),
          })}
          detail={p.reason}
          trail={
            p.issueNumber ? (
              <a
                href={issueUrl(repository, p.issueNumber)}
                target="_blank"
                rel="noreferrer"
                className={LINK}
              >
                {c.issue(p.issueNumber)}
              </a>
            ) : undefined
          }
        />
      ))}
    </Rows>
  )
}

const HEAD = 'font-mono text-[11px] uppercase tracking-wider text-muted-foreground'

/** How one scorer judges: what it looks for, each label and what it is worth, and when a proposal opens. */
export function Rules({
  rule,
  board,
}: {
  rule: ScorerRuleView | undefined
  board: SelfImprovementBoard
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const r = c.rules
  const { limits } = board
  if (!rule) return <Quiet>{r.pick}</Quiet>
  return (
    <div className="max-w-3xl space-y-5 px-4 py-4 text-sm">
      <section className="space-y-2">
        <h3 className="text-base font-semibold text-foreground">
          {c.scorers[rule.scorer] ?? rule.title}
        </h3>
        <p className="text-muted-foreground">{c.assesses[rule.scorer]}</p>
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1">
          <dt className={HEAD}>{r.judges}</dt>
          <dd>{rule.roles.map((role) => c.roles[role] ?? role).join(', ')}</dd>
          <dt className={HEAD}>{r.reads}</dt>
          <dd>{rule.computed ? r.readsHistory : rule.needsIssue ? r.readsIssue : r.readsPass}</dd>
          <dt className={HEAD}>{r.sampleLine}</dt>
          <dd>{rule.enabled ? r.sampleText(rule.sample) : c.scorerOff}</dd>
          <dt className={HEAD}>{r.modelLine}</dt>
          {rule.computed ? (
            <dd>{r.computed}</dd>
          ) : (
            <dd className="font-mono text-xs">{rule.model}</dd>
          )}
        </dl>
      </section>
      <section>
        <h4 className={`mb-1 ${HEAD}`}>{r.labelsTitle}</h4>
        <Table className="rounded-md border border-border">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{r.label}</Table.HeaderCell>
              <Table.HeaderCell align="right">{r.score}</Table.HeaderCell>
              <Table.HeaderCell>{r.counts}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rule.labels.map((label) => (
              <Table.Row key={label.label}>
                <Table.Cell>
                  <span className="flex items-center gap-2">
                    <Dot tone={labelTone(label, limits.passingScore)} />
                    {c.labels[label.label] ?? label.label}
                  </span>
                </Table.Cell>
                <Table.Cell align="right" numeric>
                  {label.judged ? label.score.toFixed(2) : '–'}
                </Table.Cell>
                <Table.Cell className="text-muted-foreground">
                  {!label.judged ? r.nothing : label.passes ? r.pass : r.fail}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </section>
      <section className="space-y-1">
        <h4 className={HEAD}>{r.thresholds}</h4>
        <p>
          {r.thresholdsText({
            due: limits.due,
            min: limits.min,
            ageDays: limits.ageDays,
            passing: limits.passingScore,
          })}
        </p>
        <p className="text-muted-foreground">
          {r.windowText({ settle: limits.settleMinutes, days: limits.windowDays })}
        </p>
      </section>
      <section className="space-y-1">
        <h4 className={HEAD}>{r.afterwards}</h4>
        <p>{r.afterwardsText}</p>
      </section>
    </div>
  )
}
