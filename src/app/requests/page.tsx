import { Button, Input, Textarea } from '@getloopscale/ui'
import { useEffect, useState } from 'react'

import {
  BUSINESS_COLUMNS,
  PRIORITIES,
  REQUEST_KINDS,
  type BusinessBoardView,
  type BusinessCard,
  type BusinessColumn,
  type BusinessRoundView,
  type RequestKind,
} from '../../shared/business-board'
import { Assist } from '../components/Assist'
import type { AssistKind } from '../lib/assist'
import { PageHeader, Quiet, Rows, STACK, Surface, type Tone } from '../components/ui/Surface'
import { get, post } from '../lib/api'
import { useCopy } from '../lib/copy'
import { ago } from '../lib/format'
import { useResource } from '../lib/live'

const COLUMN_TONE: Record<BusinessColumn, Tone> = {
  needs_answer: 'warning',
  queued: 'neutral',
  being_built: 'primary',
  with_engineering: 'destructive',
  ready: 'info',
  live: 'success',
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
 * never reads a pull request understands. A requester sees their own requests, a PM every one. It reads only
 * `/api/requests`, never the owner's panel API.
 */
export default function Page() {
  const { t } = useCopy()
  const board = useResource<BusinessBoardView>('/api/requests', { stream: false, everyMs: 20_000 })
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState<string>()
  const view = board.data
  return (
    <div className={STACK}>
      <PageHeader
        title={t.requests.title}
        lede={t.requests.lede}
        actions={
          <Button size="sm" onClick={() => setCreating((open) => !open)}>
            {t.requests.newRequest}
          </Button>
        }
      />
      {notice ? (
        <p role="status" className="text-sm text-foreground">
          {notice}
        </p>
      ) : null}
      {board.error ? <p className="text-sm text-destructive">{board.error}</p> : null}
      {creating && view ? (
        <NewRequest
          repositories={view.repositories}
          onCreated={(n) => {
            setCreating(false)
            setNotice(t.requests.form.created(n))
            void board.reload()
          }}
        />
      ) : null}
      {view ? (
        view.cards.length === 0 ? (
          <Surface padded>
            <Quiet>{t.requests.noRequests}</Quiet>
          </Surface>
        ) : (
          BUSINESS_COLUMNS.map((column) => {
            const cards = view.cards.filter((card) => card.column === column)
            return (
              <Surface
                key={column}
                title={t.requests.columns[column]}
                tone={COLUMN_TONE[column]}
                count={cards.length}
              >
                {cards.length === 0 ? (
                  <div className="px-4 py-3">
                    <Quiet>{t.requests.empty}</Quiet>
                  </div>
                ) : (
                  <Rows label={t.requests.columns[column]}>
                    {cards.map((card) => (
                      <RequestCard
                        key={`${card.repository}#${card.issueNumber ?? card.title}`}
                        card={card}
                        role={view.role}
                        onChange={() => void board.reload()}
                      />
                    ))}
                  </Rows>
                )}
              </Surface>
            )
          })
        )
      ) : null}
    </div>
  )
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
  return (
    <li className="space-y-1.5 px-4 py-3 text-sm" data-stalled={card.stalled || undefined}>
      <div className="flex flex-wrap items-center gap-2">
        {card.url ? (
          <a
            href={card.url}
            target="_blank"
            rel="noreferrer"
            className="font-medium hover:underline"
          >
            {card.title}
          </a>
        ) : (
          <span className="font-medium">{card.title}</span>
        )}
        <span className="font-mono text-xs text-muted-foreground">
          {card.issueNumber === null
            ? `${card.repository} · ${card.opening === 'unconfirmed' ? t.requests.unconfirmed : t.requests.beingOpened}`
            : `${card.repository}#${card.issueNumber}`}
        </span>
      </div>
      {card.claim && card.opening === 'unconfirmed' ? (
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
      <p className="text-xs text-muted-foreground">
        {t.requests.inColumn(time.days, time.hours)}
        {card.queuePosition !== null ? ` · ${t.requests.queuePlace(card.queuePosition)}` : ''}
      </p>
      {card.stalled ? (
        <p className="flex items-center gap-1.5 text-xs text-foreground">
          <span aria-hidden className="size-2 rounded-full bg-warning" />
          {t.requests.stalled}
        </p>
      ) : null}
      {card.column === 'with_engineering' ? <p>{t.requests.withEngineering}</p> : null}
      {card.mayTakeMoreRounds && card.column !== 'live' ? (
        <p className="text-xs text-muted-foreground">{t.requests.mayTakeMoreRounds}</p>
      ) : null}
      {card.column === 'live' ? <Live card={card} role={role} now={now} /> : null}
      {card.column === 'live' && card.taskId !== null ? (
        <Review card={card} taskId={card.taskId} role={role} now={now} onChange={onChange} />
      ) : null}
      {card.unpostedAnswer && card.taskId !== null ? (
        <div className="space-y-1">
          <p className="text-xs">{t.requests.answerNotPosted}</p>
          <Retry
            label={t.requests.postAgain}
            send={() =>
              post(`/api/requests/${card.taskId}/answer`, {
                questionId: card.unpostedAnswer!.questionId,
                text: '',
              }).then(() => undefined)
            }
            onDone={onChange}
          />
        </div>
      ) : null}
      {card.question && card.taskId !== null ? (
        <Answer taskId={card.taskId} question={card.question} onAnswered={onChange} />
      ) : null}
      {(role === 'pm' || role === 'owner') && card.taskId !== null ? (
        <Priority taskId={card.taskId} priority={card.priority} onChanged={onChange} />
      ) : null}
    </li>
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
      <p>{t.requests.version(card.versions.join(', '))}</p>
      {check ? (
        <p className="flex flex-wrap items-center gap-2 text-xs">
          <span aria-hidden className="size-2 rounded-full bg-success" />
          {t.requests.releaseCheckPassed(check.tag, ago(check.passedAt, now, t.time))}
          {role === 'pm' || role === 'owner' ? (
            <Button
              size="sm"
              variant="secondary"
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

/**
 * What the person who asked makes of a live request (#1194): accept it, or say what is missing in a follow-up request.
 * Its requester acts on their own request, a PM and the owner on any.
 */
export function Review({
  card,
  taskId,
  role,
  now,
  onChange,
}: {
  card: BusinessCard
  taskId: number
  role: BusinessBoardView['role']
  now: number
  onChange: () => void
}) {
  const { t } = useCopy()
  const [writing, setWriting] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const mayAct = role !== 'requester' || card.mine
  // The server files a follow-up only for a GitHub issue of an enabled repository: no note is written for nothing.
  const mayAsk = mayAct && card.mayAskForChanges
  const fail = (e: unknown) => setMessage(e instanceof Error ? e.message : String(e))
  return (
    <div className="space-y-1.5">
      {card.acceptance ? (
        <p className="flex items-center gap-1.5 text-xs">
          <span aria-hidden className="size-2 rounded-full bg-success" />
          {t.requests.acceptedBy(card.acceptance.by, ago(card.acceptance.at, now, t.time))}
        </p>
      ) : card.review === 'not_reviewed' ? (
        <p className="flex items-center gap-1.5 text-xs">
          <span aria-hidden className="size-2 rounded-full bg-warning" />
          {t.requests.notReviewed}
        </p>
      ) : card.review === 'awaiting' && mayAct ? (
        <p className="text-xs text-muted-foreground">{t.requests.awaitingReview}</p>
      ) : null}
      {[...card.followUps].reverse().map((f, i) =>
        f.url ? (
          <a
            key={f.issueNumber ?? `opening-${i}`}
            href={f.url}
            target="_blank"
            rel="noreferrer"
            className="block text-xs hover:underline"
          >
            {t.requests.followUp(f.issueNumber)}
          </a>
        ) : (
          <p key={f.issueNumber ?? `opening-${i}`} className="text-xs">
            {t.requests.followUp(f.issueNumber)}
          </p>
        ),
      )}
      {mayAct && (!card.acceptance || mayAsk) ? (
        <div className="flex flex-wrap items-center gap-2">
          {card.acceptance ? null : (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setBusy(true)
                setMessage(undefined)
                post(`/api/requests/${taskId}/accept`)
                  .then(onChange, fail)
                  .finally(() => setBusy(false))
              }}
            >
              {t.requests.accept}
            </Button>
          )}
          {mayAsk ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => setWriting((open) => !open)}
            >
              {writing ? t.requests.cancelChanges : t.requests.askForChanges}
            </Button>
          ) : null}
        </div>
      ) : null}
      {mayAsk && writing ? (
        <div className="space-y-2 rounded-lg bg-muted/40 p-3">
          <label className="block">
            <span className="text-xs text-foreground">{t.requests.changesLabel}</span>
            <Textarea
              aria-label={t.requests.changesLabel}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              className="mt-1 w-full"
            />
          </label>
          <Assist
            kind="request_other"
            text={note}
            repository={card.repository}
            context={`what is missing from the live request: ${card.title}`}
            onUse={(p) => setNote(p.text)}
          />
          <Button
            size="sm"
            disabled={busy || note.trim() === ''}
            onClick={() => {
              setBusy(true)
              setMessage(undefined)
              post<{ followUp: { number: number }; existing: boolean }>(
                `/api/requests/${taskId}/changes`,
                { note },
              )
                .then((answer) => {
                  setWriting(false)
                  setNote('')
                  setMessage(
                    answer.existing
                      ? t.requests.changesOpen(answer.followUp.number)
                      : t.requests.changesFiled(answer.followUp.number),
                  )
                  onChange()
                }, fail)
                .finally(() => setBusy(false))
            }}
          >
            {t.requests.sendChanges}
          </Button>
        </div>
      ) : null}
      {message ? (
        <p role="status" className="text-xs">
          {message}
        </p>
      ) : null}
    </div>
  )
}

function Answer({
  taskId,
  question,
  onAnswered,
}: {
  taskId: number
  question: NonNullable<BusinessCard['question']>
  onAnswered: () => void
}) {
  const { t } = useCopy()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const sent = message === t.requests.answered
  return (
    <div className="space-y-2 rounded-lg bg-muted/40 p-3">
      <p className="text-xs text-muted-foreground">{t.requests.question}</p>
      <p className="whitespace-pre-wrap">{question.text}</p>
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
          <Button
            size="sm"
            disabled={busy || text.trim() === ''}
            onClick={() => {
              setBusy(true)
              post(`/api/requests/${taskId}/answer`, { questionId: question.id, text })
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
      <span className="text-muted-foreground">{t.requests.priority}</span>
      <select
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
        className="h-7 rounded-md border border-border bg-card px-1 text-xs text-foreground"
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
      </select>
      {error ? (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      ) : null}
    </label>
  )
}

export function NewRequest({
  repositories,
  onCreated,
}: {
  repositories: string[]
  onCreated: (issueNumber: number) => void
}) {
  const { t } = useCopy()
  const [repository, setRepository] = useState(repositories[0] ?? '')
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
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const f = t.requests.form
  const hint = kind === 'bug' ? f.hintBug : kind === 'feature' ? f.hintFeature : f.hintOther

  if (repositories.length === 0) {
    return (
      <Surface title={f.title} padded>
        <Quiet>{f.noRepositories}</Quiet>
      </Surface>
    )
  }
  return (
    <Surface title={f.title} padded>
      <label className="block text-sm">
        <span className="text-foreground">{f.repository}</span>
        <select
          aria-label={f.repository}
          value={repository}
          onChange={(e) => edit(setRepository)(e.target.value)}
          className="mt-1 h-9 w-full rounded-lg border border-border bg-card px-2 text-sm text-foreground"
        >
          {repositories.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </label>
      <label className="block text-sm">
        <span className="text-foreground">{f.kind}</span>
        <select
          aria-label={f.kind}
          value={kind}
          onChange={(e) => edit(setKind)(e.target.value as RequestKind)}
          className="mt-1 h-9 w-full rounded-lg border border-border bg-card px-2 text-sm text-foreground"
        >
          {REQUEST_KINDS.map((k) => (
            <option key={k} value={k}>
              {f.kinds[k]}
            </option>
          ))}
        </select>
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
          onChange={(e) => edit(setDescription)(e.target.value)}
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
          edit(setDescription)(p.text)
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
          post<{ number: number }>('/api/requests', {
            submissionId: submission.id,
            repository,
            kind,
            title,
            description,
          })
            .then(
              (created) => onCreated(created.number),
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
