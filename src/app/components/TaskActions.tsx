import { Checkbox } from 'loopzero-ui/checkbox'
import { NativeSelect } from 'loopzero-ui/native-select'
import { Hand } from 'lucide-react'
import { useState } from 'react'

import { Button, Textarea } from '@getloopscale/ui'

import type { TaskDetail } from '../../shared/panel'
import { post } from '../lib/api'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'

import { Assist } from './Assist'
import { READABLE, Surface } from './ui/Surface'
import { enterSends } from '../lib/enter-sends'

/** What the panel says once a release was asked for: made, or waiting for the release branch's checks. */
function released(t: Copy, answer: unknown): string {
  const checks = (answer as { awaitingChecks?: string[] } | undefined)?.awaitingChecks
  return checks ? t.taskActions.releaseWaits(checks.join(', ')) : t.taskActions.released
}

/** Which actions the task's state offers. The server checks each one again when it is asked. */
export function actionsOf(detail: TaskDetail) {
  const { task } = detail
  const hasPullRequest = (task.stage === 'done' || task.stage === 'handoff') && !!task.headSha
  const canResolve = task.stage === 'failed' || task.stage === 'handoff'
  const releaseWaiting = task.releaseWait?.status === 'waiting'
  return {
    hasPullRequest,
    canResolve,
    // A handed-over or failed task the owner decides will not be done ends cancelled (#1732).
    canCancel: canResolve,
    // Done but never merged (GitHub refused the pull request): the work is not delivered.
    canRetry: canResolve || (task.stage === 'done' && !task.integrated && !task.resolved),
    canWithdraw: task.stage === 'intake' && detail.sendBackPending === true,
    // A failed task can be sent back too, which is how a withdrawn note is corrected.
    canSendBack: (hasPullRequest || task.stage === 'failed') && !task.integrated,
    // The same cases the server allows: a handed-over task, or a done one never merged nor settled.
    canMergeBase:
      (task.stage === 'handoff' || (task.stage === 'done' && !task.integrated && !task.resolved)) &&
      !!task.headSha,
    releaseWaiting,
    releaseRefused: task.releaseWait?.status === 'refused' ? task.releaseWait.reason : null,
    canRelease: task.stage === 'done' && task.preRelease !== null && !releaseWaiting,
  }
}

/** A send-back that waits for its run: the owner can take it back to correct the note. */
function WithdrawSendBack({ busy, onWithdraw }: { busy: boolean; onWithdraw: () => void }) {
  const { t } = useCopy()
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-sm text-muted-foreground">{t.taskActions.sendBackWaiting}</p>
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        onClick={() => {
          if (window.confirm(t.taskActions.confirmWithdraw)) onWithdraw()
        }}
      >
        {t.taskActions.withdraw}
      </Button>
    </div>
  )
}

/**
 * What a person can do about a task right now. Each button asks the server, which checks the task's
 * stage again, so a stale page cannot do something the task no longer allows.
 */
export function TaskActions(props: { detail: TaskDetail; onDone: () => void }) {
  // A refresh that replaces the question must not carry a draft answer over to its successor.
  return <ActionForms key={props.detail.sendBackQuestionId} {...props} />
}

function ActionForms({ detail, onDone }: { detail: TaskDetail; onDone: () => void }) {
  const { task } = detail
  const { t } = useCopy()
  const [note, setNote] = useState('')
  const [waive, setWaive] = useState<string[]>([])
  const [resolution, setResolution] = useState('')
  const [cancelReason, setCancelReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const [bump, setBump] = useState<'patch' | 'minor' | 'major'>('patch')
  // One form at a time, and only once asked for: the buttons stay one row and the conversation keeps the height.
  const [form, setForm] = useState<'changes' | 'resolve' | 'cancel'>()

  const {
    hasPullRequest,
    canResolve,
    canCancel,
    canRetry,
    canWithdraw,
    canSendBack: canSendNotes,
    releaseWaiting,
    releaseRefused,
    canRelease,
    canMergeBase,
  } = actionsOf(detail)

  async function run(path: string, body?: unknown, done?: string | ((answer: unknown) => string)) {
    setBusy(true)
    setMessage(undefined)
    try {
      const answer = await post(`/api/panel/tasks/${task.id}/${path}`, body)
      setMessage(typeof done === 'function' ? done(answer) : done)
      setNote('')
      setWaive([])
      setResolution('')
      setCancelReason('')
      setForm(undefined)
      onDone()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // Only this form sends the question ID. Saved review notes require an ordinary send-back.
  const canSendBack =
    canSendNotes ||
    (task.stage === 'waiting' && !task.integrated && detail.sendBackQuestionId !== undefined)
  // The owner may accept the work without an acceptance entry of the latest plan; an answer to a question may not (#1684).
  const waivable =
    detail.sendBackQuestionId === undefined ? (detail.plans.at(-1)?.acceptance ?? []) : []
  const sendChanges = () =>
    run(
      'changes',
      {
        note,
        questionId: detail.sendBackQuestionId,
        ...(waive.length > 0 ? { waive } : {}),
      },
      t.taskActions.sentBack,
    )

  if (
    !hasPullRequest &&
    !canSendBack &&
    !canRetry &&
    !canRelease &&
    !releaseWaiting &&
    !canWithdraw
  )
    return null

  return (
    <Surface label={t.taskActions.title} padded>
      {task.waitingForChecks ? (
        <p className={`text-sm text-muted-foreground ${READABLE}`}>
          {t.taskActions.waitingForChecks}
        </p>
      ) : null}
      {task.waitingForMerge ? (
        <p className={`text-sm text-muted-foreground ${READABLE}`}>
          {t.taskActions.waitingForMerge}
        </p>
      ) : null}
      {task.waitingOnBase ? (
        <p className={`text-sm text-foreground ${READABLE}`}>
          {t.taskActions.waitingOnBase(
            task.waitingOnBase.checks.join(', '),
            task.waitingOnBase.branch,
          )}
        </p>
      ) : null}
      {releaseWaiting && task.releaseWait ? (
        <p className={`text-sm text-muted-foreground ${READABLE}`}>
          {t.taskActions.releaseWaitBefore}{' '}
          <a href={task.releaseWait.pullRequestUrl} className="underline">
            {task.releaseWait.pullRequestUrl}
          </a>{' '}
          {t.taskActions.releaseWaitAfter(task.releaseWait.checks.join(', '))}
        </p>
      ) : null}
      {releaseRefused ? (
        <p className={`text-sm text-foreground ${READABLE}`}>
          {t.taskActions.releaseRefused(releaseRefused)}
        </p>
      ) : null}
      {task.stage === 'handoff' && hasPullRequest && !task.integrated ? (
        <p className={`text-sm text-muted-foreground ${READABLE}`}>{t.taskActions.handoffHelp}</p>
      ) : null}
      {canWithdraw ? (
        <WithdrawSendBack
          busy={busy}
          onWithdraw={() => void run('withdraw', undefined, t.taskActions.withdrawn)}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {/* The question and its answers on one line: a heading of its own cost the conversation a row. */}
        <span className="mr-1 flex items-center gap-2 text-sm font-semibold">
          <Hand aria-hidden className="size-4 text-muted-foreground" />
          {t.taskActions.heading}
        </span>
        {hasPullRequest ? (
          <Button
            size="sm"
            disabled={busy || task.approved}
            onClick={() =>
              void run('approve', { sha: task.headSha ?? undefined }, t.taskActions.approvedMessage)
            }
          >
            {task.approved ? t.taskActions.approved : t.taskActions.approve}
          </Button>
        ) : null}
        {canRelease ? (
          <span className="flex items-center gap-1">
            <NativeSelect
              aria-label={t.taskActions.versionBump}
              value={bump}
              onChange={(e) => setBump(e.target.value as typeof bump)}
              className="w-auto"
            >
              <option value="patch">{t.taskActions.patch}</option>
              <option value="minor">{t.taskActions.minor}</option>
              <option value="major">{t.taskActions.major}</option>
            </NativeSelect>
            <Button
              size="sm"
              variant="accent"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t.taskActions.confirmRelease)) {
                  void run('release', { bump }, (answer) => released(t, answer))
                }
              }}
            >
              {t.taskActions.release}
            </Button>
          </span>
        ) : null}
        {canMergeBase ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            title={t.taskActions.mergeBaseHelp}
            onClick={() => {
              if (window.confirm(t.taskActions.confirmMergeBase)) {
                void run('merge-base', undefined, t.taskActions.mergeBaseQueued)
              }
            }}
          >
            {t.taskActions.mergeBase}
          </Button>
        ) : null}
        {canRetry ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t.taskActions.confirmRetry)) {
                void run('retry', undefined, t.taskActions.retried)
              }
            }}
          >
            {t.taskActions.retry}
          </Button>
        ) : null}
        {canSendBack ? (
          <Button
            size="sm"
            variant="secondary"
            aria-expanded={form === 'changes'}
            onClick={() => setForm(form === 'changes' ? undefined : 'changes')}
          >
            {t.taskActions.askChanges}
          </Button>
        ) : null}
        {canResolve ? (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={form === 'resolve'}
            onClick={() => setForm(form === 'resolve' ? undefined : 'resolve')}
          >
            {t.taskActions.resolvedAnotherWay}
          </Button>
        ) : null}
        {canCancel ? (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={form === 'cancel'}
            onClick={() => setForm(form === 'cancel' ? undefined : 'cancel')}
          >
            {t.taskActions.cancelTask}
          </Button>
        ) : null}
      </div>
      {canSendBack && form === 'changes' ? (
        <div className={`border-t border-border pt-3 ${READABLE}`}>
          <label className="block text-sm">
            <span className="sr-only">{t.taskActions.askChanges}</span>
            <Textarea
              autoFocus
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={enterSends(() => {
                if (!busy && note.trim() !== '') void sendChanges()
              })}
              rows={3}
              placeholder={t.taskActions.changesPlaceholder}
              className="mt-1 w-full"
            />
          </label>
          <Assist
            kind="changes"
            text={note}
            repository={task.repository}
            context={t.taskActions.changesContext(task.title, task.issueNumber, task.repository)}
            onUse={(p) => setNote(p.text)}
          />
          {waivable.map((a) => (
            <label key={a.id} className="mt-2 flex items-center gap-2 text-sm">
              <Checkbox
                checked={waive.includes(a.id)}
                onCheckedChange={(on) =>
                  setWaive((now) =>
                    on === true ? [...now, a.id] : now.filter((id) => id !== a.id),
                  )
                }
              />
              {t.taskActions.waiveAcceptance(a.id, a.statement)}
            </label>
          ))}
          <Button
            size="sm"
            className="mt-2"
            disabled={busy || note.trim() === ''}
            onClick={() => void sendChanges()}
          >
            {t.taskActions.sendBack}
          </Button>
        </div>
      ) : null}
      {canResolve && form === 'resolve' ? (
        <div className={`border-t border-border pt-3 ${READABLE}`}>
          <label className="block text-sm">
            <span className="sr-only">{t.taskActions.resolvedAnotherWay}</span>
            <Textarea
              autoFocus
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              onKeyDown={enterSends(() => {
                if (!busy && resolution.trim() !== '')
                  void run('resolve', { note: resolution }, t.taskActions.resolvedMessage)
              })}
              rows={2}
              placeholder={t.taskActions.resolvePlaceholder}
              className="mt-1 w-full"
            />
          </label>
          <Assist
            kind="resolution"
            text={resolution}
            repository={task.repository}
            context={t.taskActions.resolveContext(task.title, task.issueNumber, task.repository)}
            onUse={(p) => setResolution(p.text)}
          />
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            disabled={busy || resolution.trim() === ''}
            onClick={() => void run('resolve', { note: resolution }, t.taskActions.resolvedMessage)}
          >
            {t.taskActions.markResolved}
          </Button>
        </div>
      ) : null}
      {canCancel && form === 'cancel' ? (
        <div className={`border-t border-border pt-3 ${READABLE}`}>
          <label className="block text-sm">
            <span className="sr-only">{t.taskActions.cancelTask}</span>
            <Textarea
              autoFocus
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              onKeyDown={enterSends(() => {
                if (!busy && cancelReason.trim() !== '')
                  void run('cancel', { note: cancelReason }, t.taskActions.cancelledMessage)
              })}
              rows={2}
              placeholder={t.taskActions.cancelPlaceholder}
              className="mt-1 w-full"
            />
          </label>
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            disabled={busy || cancelReason.trim() === ''}
            onClick={() =>
              void run('cancel', { note: cancelReason }, t.taskActions.cancelledMessage)
            }
          >
            {t.taskActions.confirmCancel}
          </Button>
        </div>
      ) : null}
      {message ? (
        <p role="status" className="text-sm text-foreground">
          {message}
        </p>
      ) : null}
    </Surface>
  )
}
