import { Button, Input, Textarea } from '@getloopscale/ui'
import { useState, type ReactNode } from 'react'
import {
  allSelectedFiled,
  type BusinessCard,
  type RequestPlan as Proposal,
} from '../../shared/business-board'
import { Assist } from '../components/Assist'
import { post } from '../lib/api'
import { useCopy } from '../lib/copy'

export function RequestPlan({
  plan,
  repository,
  editable,
  onChange,
  actions,
}: {
  plan: Proposal
  repository: string
  editable: boolean
  onChange: () => void | Promise<void>
  actions: (card: BusinessCard) => ReactNode
}) {
  const { t } = useCopy()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [draft, setDraft] = useState<Proposal['steps']>()
  const pending = plan.steps.filter((s) => s.issueNumber === null)
  // A partial GitHub failure leaves selected steps waiting for an issue.
  const filed = plan.steps.length - pending.length
  const total = filed + (plan.hiddenPending ?? pending.filter((s) => s.selected).length)
  const edits = (draft ?? pending).filter((s) => pending.some((p) => p.id === s.id))
  const change = (id: number, patch: Partial<Proposal['steps'][number]>) =>
    setDraft(edits.map((s) => (s.id === id ? { ...s, ...patch } : s)))
  const move = (index: number, by: number) => {
    const next = [...edits]
    const [item] = next.splice(index, 1)
    next.splice(index + by, 0, item)
    setDraft(next)
  }
  async function send(body: unknown) {
    setBusy(true)
    setError(undefined)
    try {
      await post(`/api/requests/plans/${plan.id}/action`, body)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      await onChange()
      setBusy(false)
    }
  }
  if (plan.status === 'planning') return <p role="status">{t.plans.reading}</p>
  if (plan.status === 'failed')
    return (
      <>
        <p>{t.plans.failedTitle}</p>
        {plan.error && <p>{plan.error}</p>}
      </>
    )
  const canManageSteps = editable && plan.canConfirm !== false
  const reviewing = canManageSteps && (plan.status === 'ready' || pending.length > 0)
  const partiallyFiled =
    plan.steps.some((s) => s.issueNumber !== null && s.selected) && pending.some((s) => s.selected)
  const finishing = plan.status === 'ready' && allSelectedFiled(plan.steps)
  return (
    <div className="space-y-3">
      {plan.summary && <p>{plan.summary}</p>}
      {filed > 0 && <p className="font-medium">{t.requests.progress(plan.live, total)}</p>}
      {plan.canConfirm === false &&
        (filed === 0 && plan.status === 'ready' ? (
          <p>{t.requests.ownerReview}</p>
        ) : (
          (plan.status === 'ready' || filed < total) && (
            <p>{t.requests.ownerConfirmation(filed, total)}</p>
          )
        ))}
      <ol className="space-y-3">
        {plan.steps
          .filter((s) => !reviewing || finishing || s.issueNumber !== null)
          .map((step) => (
            <li key={step.id} className="space-y-1 border-l-2 border-border pl-2">
              <details>
                <summary className="cursor-pointer">{step.title}</summary>
                <p className="whitespace-pre-wrap break-words">{step.body}</p>
              </details>
              {step.issueNumber === null && !step.selected && (
                <p className="text-xs">{t.requests.excludedDraft}</p>
              )}
              {step.url && (
                <a className="underline" href={step.url}>
                  #{step.issueNumber}
                </a>
              )}
              {step.issueNumber !== null && (
                <p className="text-xs">{t.requests.columns[step.card?.column ?? 'queued']}</p>
              )}
              {step.card && actions(step.card)}
              {canManageSteps && !step.started && step.issueNumber !== null && !step.card && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void send({ kind: 'start', itemId: step.id })}
                >
                  {t.plans.startThis}
                </Button>
              )}
            </li>
          ))}
      </ol>
      {reviewing && (
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          {!finishing &&
            edits.map((step, index) => (
              <div key={step.id} className="space-y-2 border-t border-border pt-2">
                <label>
                  <input
                    type="checkbox"
                    checked={step.selected}
                    onChange={(e) => change(step.id, { selected: e.target.checked })}
                  />{' '}
                  {t.plans.include(index + 1)}
                </label>
                <Input
                  className="w-full"
                  aria-label={t.plans.titleOf(index + 1)}
                  value={step.title}
                  onChange={(e) => change(step.id, { title: e.target.value })}
                />
                <Textarea
                  rows={5}
                  className="w-full"
                  aria-label={t.plans.descriptionOf(index + 1)}
                  value={step.body}
                  onChange={(e) => change(step.id, { body: e.target.value })}
                />
                <Assist
                  kind="request_other"
                  repository={repository}
                  context={step.title}
                  text={step.body}
                  onUse={(p) => change(step.id, { title: p.title ?? step.title, body: p.text })}
                />
                {edits.length > 1 && (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={t.plans.moveUp(index + 1)}
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                    >
                      ↑
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={t.plans.moveDown(index + 1)}
                      disabled={index === edits.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      ↓
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={t.plans.removeLabel(index + 1)}
                  onClick={() => setDraft(edits.filter((s) => s.id !== step.id))}
                >
                  {t.plans.remove}
                </Button>
              </div>
            ))}
          <Button
            size="sm"
            disabled={
              busy ||
              (!finishing &&
                ((!partiallyFiled && !edits.some((s) => s.selected)) ||
                  edits.some((s) => !s.title.trim() || !s.body.trim())))
            }
            onClick={() =>
              void send({
                kind: 'confirm',
                items: finishing
                  ? []
                  : edits.map(({ id, title, body, selected }) => ({
                      id,
                      title,
                      body,
                      selected,
                    })),
              })
            }
          >
            {t.requests.confirmSteps}
          </Button>
          {!finishing && draft && (
            <Button size="sm" variant="secondary" onClick={() => setDraft(undefined)}>
              {t.requests.resetSteps}
            </Button>
          )}
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
