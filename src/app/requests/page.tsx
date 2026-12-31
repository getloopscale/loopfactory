import { NativeSelect } from 'loopzero-ui/native-select'
import { Checkbox } from 'loopzero-ui/checkbox'
import { Link, useSearchParams, useNavigate } from 'react-router'
import RequestPlan from './RequestPlan'
import { Button, Input, Textarea } from '@getloopscale/ui'
import { Activity, Check } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  BUSINESS_COLUMNS,
  DEFAULT_METRIC_PERIOD,
  METRIC_PERIODS,
  PRIORITIES,
  REQUEST_KINDS,
  REVIEW_NOTE_LIMIT,
  type BusinessBoardView,
  type BusinessCard,
  type BusinessColumn,
  type BusinessMetrics,
  type BusinessRoundView,
  type LiveReviewResult,
  type MetricPeriod,
  type RequestKind,
} from '../../shared/business-board'
import { PushNotifications } from '../components/PushNotifications'
import { Assist } from '../components/Assist'
import type { AssistKind } from '../lib/assist'
import { CARD_BUTTON, CARD_SELECT, CardFact } from '../components/ui/CardParts'
import { ItemId } from '../components/ui/ItemId'
import { LaneSheet } from '../components/ui/Lane'
import { LaneBoard } from '../components/ui/LaneBoard'
import { MetricStrip } from '../components/ui/MetricStrip'
import { FILTER_BAR, SearchField } from '../components/ui/SearchField'
import { PageHeader, Quiet, Stats, Surface, type Tone } from '../components/ui/Surface'
import { get, post } from '../lib/api'
import { useCopy } from '../lib/copy'
import { ago, duration, money } from '../lib/format'
import { useResource } from '../lib/live'

const COLUMN_TONE: Record<BusinessColumn, Tone> = {
  needs_answer: 'warning',
  queued: 'neutral',
  being_built: 'primary',
  with_engineering: 'destructive',
  ready: 'info',
  to_accept: 'warning',
  accepted: 'success',
  cancelled: 'neutral',
}

const HOUR_MS = 3_600_000

/** The kind of text the business assistant writes for each kind of request: its instructions size it. */
const ASSIST_KIND: Record<RequestKind, AssistKind> = {
  bug: 'request_bug',
  feature: 'request_feature',
  performance: 'request_other',
  documentation: 'request_other',
  configuration: 'request_other',
}

/**
 * The business board (#1193): each request from the moment it is asked until it is live, in columns a person who
 * never reads a pull request understands. A requester sees their own requests, a PM and a viewer every one; a viewer
 * changes nothing, so it gets no control that writes. It reads only
 * `/api/requests`, never the owner's panel API.
 */
export default function Page() {
  const [params] = useSearchParams()
  const id = Number(params.get('plan'))
  if (Number.isSafeInteger(id) && id > 0)
    return (
      <div data-request-plan="" className="h-full min-h-0 flex-1 overflow-y-auto">
        <RequestPlan id={id} key={id} />
      </div>
    )
  return <Board />
}
function Board() {
  const navigate = useNavigate()
  const { t } = useCopy()
  const [period, setPeriod] = useState<MetricPeriod>(DEFAULT_METRIC_PERIOD)
  // Accepted holds what shipped in the last two weeks; the older ones only when asked for (#1237). Nothing waiting for
  // its acceptance is folded (#1858).
  const [older, setOlder] = useState(false)
  const board = useResource<BusinessBoardView>(boardPath(period, older), {
    stream: false,
    everyMs: 20_000,
  })
  // A new period, or the other view of Accepted, is a new path, which `useResource` reads from nothing: the board read
  // last stays until it answers, so the cards and the form, and what is typed in them, stay mounted.
  const last = useRef<BusinessBoardView>(undefined)
  if (board.data) last.current = board.data
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState<string>()
  const view = board.data ?? last.current
  const [text, setText] = useState('')
  const [repository, setRepository] = useState<string | null>(null)
  const repositories = useMemo(
    () => [...new Set((view?.cards ?? []).map((card) => card.repository))].sort(),
    [view],
  )
  const shown = useMemo(
    () => filterCards(view?.cards ?? [], text, repository),
    [view, text, repository],
  )
  // What waits for the viewer: an answer, or the acceptance of what went live.
  const needYou = shown.filter(
    (card) => card.column === 'needs_answer' || card.column === 'to_accept',
  ).length
  const open = shown.filter((card) => !delivered(card.column) && card.column !== 'cancelled').length
  return (
    // The board takes the height its frame leaves, however short, and each column scrolls by itself: the page never
    // does. Both frames (the owner's and a person's) give it a bounded height (`layout.tsx`).
    <div data-layout="board" className="flex h-full min-h-0 flex-col">
      {/* The title, the notices and the form take at most two fifths of the height and scroll there, so the columns
          always keep the rest, an open form and its draft included. */}
      <div data-top="" className="max-h-[40%] shrink-0 space-y-4 overflow-y-auto">
        <PageHeader
          title={t.requests.title}
          lede={view ? t.requests.summary(open, needYou) : t.requests.lede}
          actions={
            view && view.role !== 'viewer' ? (
              <Button size="sm" onClick={() => setCreating((open) => !open)}>
                {t.requests.newRequest}
              </Button>
            ) : undefined
          }
        />
        {view?.role === 'pm' || view?.role === 'requester' ? (
          <PushNotifications role={view.role} />
        ) : null}
        {notice ? (
          <p role="status" className="text-sm text-foreground">
            {notice}
          </p>
        ) : null}
        {board.error ? <p className="text-sm text-destructive">{board.error}</p> : null}
        {creating && view && view.role !== 'viewer' ? (
          <NewRequest
            owner={view.role === 'owner'}
            repositories={view.repositories}
            onPlanned={(id) => navigate('/requests?plan=' + id)}
            onCreated={(n) => {
              setCreating(false)
              setNotice(t.requests.form.created(n))
              void board.reload()
            }}
          />
        ) : null}
      </div>
      {/* The measures sit outside the capped part and never scroll, so every figure shows in full (#1585). */}
      {view?.metrics ? (
        <div data-measures="" className="mt-2 shrink-0">
          <Measures metrics={view.metrics} period={period} onPeriod={setPeriod} />
        </div>
      ) : null}
      {view ? (
        view.cards.length === 0 && !view.olderLive ? (
          <Surface padded className="mt-2">
            <Quiet>{t.requests.noRequests}</Quiet>
          </Surface>
        ) : (
          <>
            <div className={FILTER_BAR}>
              <SearchField label={t.requests.search} value={text} onChange={setText} />
              {repositories.length > 1 ? (
                <NativeSelect
                  aria-label={t.board.repositoryFilter}
                  value={repository ?? ''}
                  onChange={(event) => setRepository(event.target.value || null)}
                  className="max-w-48 w-auto"
                >
                  <option value="">{t.board.allRepositories}</option>
                  {repositories.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </NativeSelect>
              ) : null}
            </div>
            <div data-testid="request-columns" className="flex min-h-0 flex-1 flex-col">
              <LaneBoard
                label={t.requests.title}
                fill
                lanes={BUSINESS_COLUMNS.map((column) => {
                  const cards = shown.filter((card) => card.column === column)
                  const more = column === 'accepted' && (older || view.olderLive > 0)
                  return {
                    id: column,
                    title: t.requests.columns[column],
                    count: cards.length,
                    render: (full: boolean) => (
                      <LaneSheet
                        title={t.requests.columns[column]}
                        about={t.requests.columnAbout[column]}
                        tone={COLUMN_TONE[column]}
                        count={cards.length}
                        empty={t.requests.empty}
                        fill={full}
                        more={
                          more ? (
                            <Button
                              size="sm"
                              className={CARD_BUTTON}
                              variant="ghost"
                              aria-pressed={older}
                              onClick={() => setOlder((was) => !was)}
                            >
                              {older ? t.requests.recentLive : t.requests.olderLive(view.olderLive)}
                            </Button>
                          ) : undefined
                        }
                      >
                        {cards.map((card) => (
                          <RequestCard
                            key={
                              card.plan
                                ? 'plan:' + card.plan.id
                                : `${card.repository}#${card.issueNumber ?? card.title}`
                            }
                            card={card}
                            role={view.role}
                            onChange={() => void board.reload()}
                          />
                        ))}
                      </LaneSheet>
                    ),
                  }
                })}
              />
            </div>
          </>
        )
      ) : null}
    </div>
  )
}

/**
 * The board's path for a period of the measures and the view of Accepted; the default ones are the board's own path.
 */
export const boardPath = (period: MetricPeriod, older = false) => {
  const query = [
    ...(period === DEFAULT_METRIC_PERIOD ? [] : [`period=${period}`]),
    ...(older ? ['older=1'] : []),
  ]
  return query.length ? `/api/requests?${query.join('&')}` : '/api/requests'
}

const MINUTE_MS = 60_000
const percent = (share: number) => `${Math.round(share * 100)}%`

/**
 * The measures of the requests the viewer sees over the period they pick (#1195). A measure with no data says so
 * instead of showing zero; cost shows only when the server gave it, which it never does to a requester.
 */
export function Measures({
  metrics,
  period,
  onPeriod,
}: {
  metrics: BusinessMetrics
  period: MetricPeriod
  onPeriod: (period: MetricPeriod) => void
}) {
  const { t } = useCopy()
  const m = t.requests.metrics
  const none = m.noData
  // The board of the period picked before stays shown while this one loads; its measures are not this period's.
  const current = metrics.periodDays === period
  const items = [
    {
      label: m.requestToLive,
      value: metrics.requestToLive ? duration(metrics.requestToLive.medianMs / MINUTE_MS) : none,
      note: metrics.requestToLive ? m.p90(duration(metrics.requestToLive.p90Ms / MINUTE_MS)) : null,
    },
    {
      label: m.waiting,
      value: metrics.waitingOnBusiness
        ? duration(metrics.waitingOnBusiness.medianMs / MINUTE_MS)
        : none,
      note: metrics.waitingOnBusiness
        ? m.ofTheTime(percent(metrics.waitingOnBusiness.share))
        : null,
    },
    {
      label: m.withoutPerson,
      value: metrics.liveWithoutPerson === null ? none : percent(metrics.liveWithoutPerson),
    },
    {
      label: m.sentBack,
      value: metrics.sentBack === null ? none : percent(metrics.sentBack),
    },
    { label: m.accepted, value: metrics.reviews.accepted },
    { label: m.changes, value: metrics.reviews.changes },
    { label: m.unreviewed, value: metrics.reviews.unreviewed },
    ...(metrics.costPerRequest === undefined
      ? []
      : [
          {
            label: m.cost,
            value: metrics.costPerRequest ? money(metrics.costPerRequest.meanUsd) : none,
            note: metrics.costPerRequest?.incomplete ? m.incomplete : null,
          },
        ]),
  ]
  const periodPicker = (
    <NativeSelect
      aria-label={m.period}
      value={period}
      onChange={(e) => onPeriod(Number(e.target.value) as MetricPeriod)}
      className="h-8 w-auto"
    >
      {METRIC_PERIODS.map((days) => (
        <option key={days} value={days}>
          {m.lastDays(days)}
        </option>
      ))}
    </NativeSelect>
  )
  // Closed: the four that say whether requests go live fast and stay live; open, every measure.
  const lead = [items[0], items[2], items[3], items[6]].filter((item) => item !== undefined)
  return (
    <MetricStrip
      label={m.title}
      caption={current ? m.counts(metrics.live, metrics.open) : undefined}
      icon={Activity}
      storageKey="loopfactory.requests.metrics.open"
      show={t.pulse.show}
      hide={t.pulse.hide}
      action={periodPicker}
      pending={current ? undefined : <Quiet role="status">{t.layout.loading}</Quiet>}
      groups={
        current
          ? [
              {
                key: 'requests',
                figures: lead.map((item) => ({
                  key: item.label,
                  value: item.value,
                  label: item.label,
                })),
              },
            ]
          : []
      }
      details={<Stats label={m.title} items={items} />}
    />
  )
}

/** The cards a search and a repository leave: the search reads the title, the repository and the issue's number. */
export function filterCards(
  cards: BusinessCard[],
  text: string,
  repository: string | null,
): BusinessCard[] {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return cards.filter((card) => {
    if (repository && card.repository !== repository) return false
    if (!words.length) return true
    const said = `${card.title} ${card.repository} #${card.issueNumber ?? ''}`.toLowerCase()
    return words.every((word) => said.includes(word))
  })
}

/** How long a card is in its column, in days and hours. */
function inColumn(since: string, now: number) {
  const hours = Math.max(0, Math.floor((now - Date.parse(since)) / HOUR_MS))
  return { days: Math.floor(hours / 24), hours: hours % 24 }
}

export function RequestCard({
  card,
  role,
  onChange,
  now = Date.now(),
}: {
  card: BusinessCard
  role: BusinessBoardView['role']
  onChange: () => void
  now?: number
}) {
  const { t } = useCopy()
  const time = inColumn(card.since, now)
  const retry = card.unpostedAnswer
  return (
    <li data-stalled={card.stalled || undefined}>
      <div
        className={`space-y-1.5 rounded-lg border bg-background px-3 py-2.5 text-sm ${card.stalled || card.notReviewedDays ? 'border-l-2 border-l-warning border-y-border border-r-border' : 'border-border'}`}
      >
        <div className="flex items-baseline gap-2 font-mono text-[11px] text-muted-foreground">
          {!card.plan && card.issueNumber !== null ? (
            <ItemId
              item={{ issueNumber: card.issueNumber, repository: card.repository }}
              title={`${card.repository}#${card.issueNumber}`}
              link
            />
          ) : null}
          <span className="min-w-0 flex-1 truncate" title={card.repository}>
            {card.plan || card.issueNumber !== null
              ? card.repository.split('/').pop()
              : `${card.repository.split('/').pop()}: ${card.opening === 'unconfirmed' ? t.requests.unconfirmed : t.requests.beingOpened}`}
          </span>
          <span
            className="shrink-0 tabular-nums"
            title={t.requests.inColumn(time.days, time.hours)}
          >
            {t.requests.inColumnShort(time.days, time.hours)}
          </span>
        </div>
        <div title={card.title} className="line-clamp-3 font-medium leading-snug text-foreground">
          {card.url ? (
            <a href={card.url} target="_blank" rel="noreferrer" className="hover:underline">
              {card.title}
            </a>
          ) : (
            card.title
          )}
        </div>
        {card.plan ? (
          <div className="space-y-1">
            {card.plan.confirmed ? (
              <>
                {card.plan.filed < card.plan.total ? (
                  <p>{t.requests.filed(card.plan.filed, card.plan.total)}</p>
                ) : null}
                <p>{t.requests.progress(card.plan.live, card.plan.total)}</p>
              </>
            ) : (
              <p>{t.plans.status[card.plan.status]}</p>
            )}
            <ol className="list-decimal space-y-1 pl-5 text-xs">
              {card.plan.steps.map((step, i) => (
                <li key={i}>
                  {step.title}:{' '}
                  {step.issueNumber === null
                    ? card.plan!.confirmed
                      ? t.requests.pending
                      : t.requests.proposed
                    : t.requests.columns[step.column]}
                </li>
              ))}
            </ol>
            {card.plan.canOpen ? (
              <Link className="underline" to={'/requests?plan=' + card.plan.id}>
                {t.requests.steps}
              </Link>
            ) : null}
          </div>
        ) : null}
        {role !== 'viewer' && card.claim && card.opening === 'unconfirmed' ? (
          <Retry
            label={t.requests.checkAgain}
            send={() =>
              post<{ released?: true }>(`/api/requests/claims/${card.claim}`).then((answer) =>
                answer.released ? t.requests.notOpened : undefined,
              )
            }
            onDone={onChange}
          />
        ) : null}
        {card.queuePosition !== null ? (
          <CardFact tone="neutral">{t.requests.queuePlace(card.queuePosition)}</CardFact>
        ) : null}
        {card.stalled ? (
          <CardFact tone="warning" strong>
            {t.requests.stalled}
          </CardFact>
        ) : null}
        {card.notReviewedDays ? (
          <div data-not-reviewed="">
            <CardFact tone="warning" strong>
              {t.requests.notReviewed(card.notReviewedDays)}
            </CardFact>
          </div>
        ) : null}
        {card.followUpOf ? <FollowUpOf original={card.followUpOf} /> : null}
        {card.column === 'with_engineering' ? (
          <CardFact tone="destructive" strong>
            {t.requests.withEngineering}
          </CardFact>
        ) : null}
        {card.mayTakeMoreRounds && !delivered(card.column) && card.column !== 'cancelled' ? (
          <CardFact>{t.requests.mayTakeMoreRounds}</CardFact>
        ) : null}
        {delivered(card.column) ? (
          <>
            <Live card={card} role={role} now={now} />
            <LiveActions card={card} role={role} onChange={onChange} />
          </>
        ) : null}
        {role !== 'viewer' && retry ? (
          <div className="space-y-1">
            <p className="text-xs">{t.requests.answerNotPosted}</p>
            <Retry
              key={`retry:${retry.taskId}:${retry.questionId}`}
              label={t.requests.postAgain}
              send={() =>
                post(`/api/requests/${retry.taskId}/answer`, {
                  questionId: retry.questionId,
                  text: '',
                }).then(() => undefined)
              }
              onDone={onChange}
            />
          </div>
        ) : null}
        {card.question && card.taskId !== null ? (
          role === 'viewer' ? (
            <div className="space-y-2 rounded-lg bg-muted/40 p-3">
              <QuestionText question={card.question} />
            </div>
          ) : (
            <Answer
              key={`answer:${card.taskId}:${card.question.id}`}
              taskId={card.taskId}
              question={card.question}
              owner={role === 'owner'}
              onAnswered={onChange}
            />
          )
        ) : null}
        {!card.plan && (role === 'pm' || role === 'owner') && card.taskId !== null ? (
          <Priority taskId={card.taskId} priority={card.priority} onChanged={onChange} />
        ) : null}
      </div>
    </li>
  )
}

/** Whether a card shipped: it waits for its acceptance or was accepted. */
const delivered = (column: BusinessColumn) => column === 'to_accept' || column === 'accepted'

/** The request a follow-up was opened for, sent back for changes, shown inside the follow-up's card (#1858). */
function FollowUpOf({ original }: { original: NonNullable<BusinessCard['followUpOf']> }) {
  const { t } = useCopy()
  const versions = original.versions.join(', ')
  const name = original.issueNumber === null ? original.title : '#' + original.issueNumber
  const text = original.inProduction
    ? t.requests.followUpOfInProduction(name, versions)
    : t.requests.followUpOf(name, versions)
  return (
    <p className="text-xs text-muted-foreground" data-follow-up-of="">
      {original.url ? (
        <a className="underline" href={original.url} target="_blank" rel="noreferrer">
          {text}
        </a>
      ) : (
        text
      )}
    </p>
  )
}

/** A button that tries a step again, and says what came of it. */
function Retry({
  label,
  send,
  onDone,
}: {
  label: string
  /** Resolves with what to say, or nothing. */
  send: () => Promise<string | undefined>
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Button
        size="sm"
        className={CARD_BUTTON}
        variant="secondary"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          setMessage(undefined)
          send()
            .then(
              (said) => {
                setMessage(said)
                onDone()
              },
              (e: unknown) => setMessage(e instanceof Error ? e.message : String(e)),
            )
            .finally(() => setBusy(false))
        }}
      >
        {label}
      </Button>
      {message ? <span role="status">{message}</span> : null}
    </div>
  )
}

function Live({
  card,
  role,
  now,
}: {
  card: BusinessCard
  role: BusinessBoardView['role']
  now: number
}) {
  const { t } = useCopy()
  const [round, setRound] = useState<BusinessRoundView | null>(null)
  const [error, setError] = useState<string>()
  const check = card.releaseCheck
  return (
    <div className="space-y-1">
      <CardFact tone={card.inProduction ? 'success' : 'info'}>
        {card.inProduction
          ? t.requests.inProductionSince(card.versions.join(', '))
          : t.requests.publishedIn(card.versions.join(', '))}
      </CardFact>
      {check ? (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span aria-hidden className="size-1.5 rounded-full bg-success" />
          {t.requests.releaseCheckPassed(check.tag, ago(check.passedAt, now, t.time))}
          {role === 'pm' || role === 'owner' ? (
            <Button
              size="sm"
              variant="ghost"
              className={CARD_BUTTON}
              onClick={() => {
                if (round) return setRound(null)
                get<BusinessRoundView>(`/api/requests/rounds/${check.roundId}`).then(
                  setRound,
                  (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
                )
              }}
            >
              {round ? t.requests.closeJourneys : t.requests.openJourneys}
            </Button>
          ) : null}
        </p>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      {round ? (
        <ul className="space-y-2 border-l border-border pl-3 text-xs">
          {round.journeys.map((j) => (
            <li key={j.title}>
              <p className="font-medium">{j.title}</p>
              <ol className="list-decimal pl-4 text-muted-foreground">
                {j.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              <p>{j.observed ?? j.oracle}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function LiveActions({
  card,
  role,
  onChange,
}: {
  card: BusinessCard
  role: BusinessBoardView['role']
  onChange: () => void
}) {
  const { t } = useCopy()
  const copy = t.requests
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [reused, setReused] = useState<number>()
  const review = card.review
  if (card.unrequested)
    return (
      <p data-unrequested="" className="text-xs text-muted-foreground">
        {copy.shippedUnrequested}
      </p>
    )
  if (review?.kind === 'accepted')
    return (
      <p className="text-xs text-muted-foreground">
        {copy.acceptedLive(review.actor, new Date(review.at).toLocaleString())}
      </p>
    )
  const allowed =
    card.taskId !== null &&
    (role === 'pm' || role === 'owner' || (role === 'requester' && card.mine))
  async function send(kind: 'accept' | 'changes') {
    setBusy(true)
    setError(undefined)
    try {
      const result = await post<LiveReviewResult>(
        `/api/requests/${card.taskId}/review`,
        kind === 'accept' ? { kind } : { kind, note },
      )
      setReused(result.kind === 'changes' && result.reused ? result.number : undefined)
      setEditing(false)
      setNote('')
      onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2">
      {review ? (
        <a className="underline" href={review.url}>
          {copy.followUp(review.number)}
        </a>
      ) : null}
      {reused !== undefined ? <p role="status">{copy.alreadyOpen(reused)}</p> : null}
      {allowed ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {!review && !editing ? (
            <Button
              size="sm"
              variant="secondary"
              className={CARD_BUTTON}
              disabled={busy}
              onClick={() => void send('accept')}
            >
              <Check aria-hidden className="size-3.5" />
              {copy.acceptLive}
            </Button>
          ) : null}
          {card.canAskForChanges ? (
            <Button
              size="sm"
              variant="ghost"
              className={CARD_BUTTON}
              disabled={busy}
              aria-expanded={editing}
              onClick={() => setEditing(!editing)}
            >
              {copy.askChanges}
            </Button>
          ) : null}
        </div>
      ) : null}
      {allowed && card.canAskForChanges && editing ? (
        <>
          <label className="block">
            {copy.changeNote}
            <Textarea
              rows={3}
              maxLength={REVIEW_NOTE_LIMIT}
              disabled={busy}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <Assist
            kind="answer"
            text={note}
            context={`${copy.changeNote} ${card.title} (${card.versions.join(', ')})`}
            onUse={(p) => setNote(p.text)}
          />
          <Button
            size="sm"
            className={CARD_BUTTON}
            disabled={busy || !note.trim() || note.length > REVIEW_NOTE_LIMIT}
            onClick={() => void send('changes')}
          >
            {copy.submitChanges}
          </Button>
        </>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  )
}

function QuestionText({ question }: { question: NonNullable<BusinessCard['question']> }) {
  const { t } = useCopy()
  return (
    <>
      <p className="text-xs text-muted-foreground">{t.requests.question}</p>
      <p className="whitespace-pre-wrap">{question.text}</p>
      {question.automaticAnswerAt ? (
        <p className="text-xs text-muted-foreground">
          {t.requests.automaticAnswer(new Date(question.automaticAnswerAt).toLocaleString())}
        </p>
      ) : null}
    </>
  )
}

function Answer({
  taskId,
  question,
  owner,
  onAnswered,
}: {
  taskId: number
  question: NonNullable<BusinessCard['question']>
  /** Only the owner may mark an answer as a change of scope or acceptance (#1649). */
  owner: boolean
  onAnswered: () => void
}) {
  const { t } = useCopy()
  const [text, setText] = useState('')
  const [waived, setWaived] = useState<string[]>([])
  const [changesAcceptance, setChangesAcceptance] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const sent = message === t.requests.answered
  return (
    <div className="space-y-2 rounded-lg bg-muted/40 p-3">
      <QuestionText question={question} />
      {sent ? (
        <p role="status">{t.requests.answered}</p>
      ) : (
        <>
          <label className="block">
            <span className="text-xs text-foreground">{t.requests.answerLabel}</span>
            <Textarea
              aria-label={t.requests.answerLabel}
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={3}
              className="mt-1 w-full"
            />
          </label>
          <Assist
            kind="answer"
            text={text}
            context={`the question: ${question.text}`}
            onUse={(p) => setText(p.text)}
          />
          {(question.waivable ?? []).map((path) => (
            <label key={path} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={waived.includes(path)}
                onCheckedChange={(on) =>
                  setWaived((now) => (on === true ? [...now, path] : now.filter((p) => p !== path)))
                }
              />
              {t.requests.waiveDeletedTest(path)}
            </label>
          ))}
          {owner ? (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={changesAcceptance}
                onCheckedChange={(on) => setChangesAcceptance(on === true)}
              />
              {t.requests.changesAcceptance}
            </label>
          ) : null}
          <Button
            size="sm"
            className={CARD_BUTTON}
            disabled={busy || text.trim() === ''}
            onClick={() => {
              setBusy(true)
              post(`/api/requests/${taskId}/answer`, {
                questionId: question.id,
                text,
                ...(waived.length > 0 ? { waiveDeletedTests: waived } : {}),
                ...(changesAcceptance ? { changesAcceptance: true } : {}),
              })
                .then(
                  () => {
                    setMessage(t.requests.answered)
                    onAnswered()
                  },
                  (e: unknown) => setMessage(e instanceof Error ? e.message : String(e)),
                )
                .finally(() => setBusy(false))
            }}
          >
            {t.requests.send}
          </Button>
          {message ? <p role="alert">{message}</p> : null}
        </>
      )}
    </div>
  )
}

/**
 * The PM's priority of a request. It shows the priority the server confirmed: a choice is shown while it is sent, the
 * confirmed one once it answers, and the last confirmed one again when it refuses.
 */
function Priority({
  taskId,
  priority,
  onChanged,
}: {
  taskId: number
  priority: number | null
  onChanged: () => void
}) {
  const { t } = useCopy()
  const [confirmed, setConfirmed] = useState(priority)
  const [pending, setPending] = useState<number>()
  const [error, setError] = useState<string>()
  // A reload brings what the server holds now.
  useEffect(() => setConfirmed(priority), [priority])
  const shown = pending ?? confirmed
  return (
    <label className="flex items-center gap-2 text-xs">
      <span className="text-[11px] text-muted-foreground">{t.requests.priority}</span>
      <NativeSelect
        aria-label={t.requests.priority}
        value={shown ?? ''}
        disabled={pending !== undefined}
        onChange={(e) => {
          const next = Number(e.target.value)
          setPending(next)
          setError(undefined)
          post<{ priority: number | null }>(`/api/requests/${taskId}/priority`, { priority: next })
            .then(
              (answer) => {
                setConfirmed(answer.priority)
                onChanged()
              },
              (err: unknown) => {
                setError(err instanceof Error ? err.message : String(err))
                // A change that failed halfway may have moved the labels: the board says what they give now.
                onChanged()
              },
            )
            .finally(() => setPending(undefined))
        }}
        size="sm"
        className={CARD_SELECT}
      >
        {shown === null ? <option value="">{t.requests.noPriority}</option> : null}
        {/* A priority a label gives outside the ones a PM picks from (priority:0, priority:7) is shown as it is. */}
        {shown !== null && !(PRIORITIES as readonly number[]).includes(shown) ? (
          <option value={shown}>{shown}</option>
        ) : null}
        {PRIORITIES.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </NativeSelect>
      {error ? (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      ) : null}
    </label>
  )
}

const GOAL_KEY = 'loopfactory.plans.goal'
// A failed write can leave an older objective in storage. Prefer the latest edit until a write succeeds.
let unsavedGoal: string | undefined

function savedGoal() {
  if (unsavedGoal !== undefined) return unsavedGoal
  try {
    return window.sessionStorage.getItem(GOAL_KEY) ?? ''
  } catch {
    return ''
  }
}

function saveGoal(goal: string) {
  try {
    if (goal === '') window.sessionStorage.removeItem(GOAL_KEY)
    else window.sessionStorage.setItem(GOAL_KEY, goal)
    unsavedGoal = undefined
  } catch {
    unsavedGoal = goal
  }
}

export function NewRequest({
  owner,
  repositories,
  onCreated,
  onPlanned,
}: {
  owner: boolean
  onPlanned: (id: number) => void
  repositories: string[]
  onCreated: (issueNumber: number) => void
}) {
  const { t } = useCopy()
  const [selected, setRepository] = useState(repositories[0] ?? '')
  const repository = repositories.includes(selected) ? selected : (repositories[0] ?? '')
  const [large, setLarge] = useState(false)
  const [kind, setKind] = useState<RequestKind>('bug')
  // One id for what this form asks, sent with every try: a retry or a second click never opens a second issue. Once it
  // was sent, a change to what it asks is a new request with an id of its own; the server refuses the old id for it.
  const [submission, setSubmission] = useState(() => ({ id: crypto.randomUUID(), sent: false }))
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      if (submission.sent) setSubmission({ id: crypto.randomUUID(), sent: false })
      set(value)
    }
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  // Only the owner's previous Plans form used this session key.
  function describe(text: string) {
    edit(setDescription)(text)
    if (owner && large) saveGoal(text)
  }
  function chooseLargeRequest(checked: boolean) {
    edit(setLarge)(checked)
    if (owner && checked) {
      if (description === '') setDescription(savedGoal())
      else saveGoal(description)
    }
  }
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const f = t.requests.form
  const hint = kind === 'bug' ? f.hintBug : kind === 'feature' ? f.hintFeature : f.hintOther

  if (repositories.length === 0) {
    return (
      <Surface title={f.title} padded>
        {owner ? (
          <>
            <Quiet>{t.plans.enableFirst}</Quiet>
            <Link className="underline" to="/repositories">
              {t.plans.openRepositories}
            </Link>
          </>
        ) : (
          <Quiet>{f.noRepositories}</Quiet>
        )}
      </Surface>
    )
  }
  return (
    <Surface title={f.title} padded>
      <p className="text-sm text-foreground">{f.scrollHint}</p>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={large} onCheckedChange={(on) => chooseLargeRequest(on === true)} />
        {t.requests.large}
      </label>
      <label className="block text-sm">
        <span className="text-foreground">{f.repository}</span>
        <NativeSelect
          aria-label={f.repository}
          value={repository}
          onChange={(e) => edit(setRepository)(e.target.value)}
          className="mt-1"
        >
          {repositories.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </NativeSelect>
      </label>
      <label className="block text-sm">
        <span className="text-foreground">{f.kind}</span>
        <NativeSelect
          aria-label={f.kind}
          value={kind}
          onChange={(e) => edit(setKind)(e.target.value as RequestKind)}
          className="mt-1"
        >
          {REQUEST_KINDS.map((k) => (
            <option key={k} value={k}>
              {f.kinds[k]}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="block text-sm">
        <span className="text-foreground">{f.titleField}</span>
        <Input
          value={title}
          onChange={(e) => edit(setTitle)(e.target.value)}
          className="mt-1 w-full"
        />
      </label>
      <label className="block text-sm">
        <span className="text-foreground">{f.description}</span>
        <Textarea
          aria-label={f.description}
          aria-describedby="request-hint"
          value={description}
          onChange={(e) => describe(e.target.value)}
          rows={kind === 'feature' ? 8 : 3}
          className="mt-1 w-full"
        />
        <span id="request-hint" className="text-xs text-muted-foreground">
          {hint}
        </span>
      </label>
      <Assist
        kind={ASSIST_KIND[kind]}
        text={description.trim() === '' ? title : description}
        repository={repository}
        context={`a request of kind ${kind}`}
        onUse={(p) => {
          if (p.title) edit(setTitle)(p.title)
          describe(p.text)
        }}
      />
      {message ? (
        <p role="alert" className="text-sm text-destructive">
          {message}
        </p>
      ) : null}
      <Button
        size="sm"
        disabled={busy || title.trim() === '' || description.trim() === ''}
        onClick={() => {
          setBusy(true)
          setMessage(undefined)
          setSubmission({ ...submission, sent: true })
          post<{ number: number } | { planId: number }>('/api/requests', {
            ...(large ? { large } : {}),
            submissionId: submission.id,
            repository,
            kind,
            title,
            description,
          })
            .then(
              (created) => {
                if (owner && large && savedGoal() === description) saveGoal('')
                if ('planId' in created) onPlanned(created.planId)
                else onCreated(created.number)
              },
              (e: unknown) => setMessage(e instanceof Error ? e.message : String(e)),
            )
            .finally(() => setBusy(false))
        }}
      >
        {f.create}
      </Button>
    </Surface>
  )
}
