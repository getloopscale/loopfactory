import { RadioGroup } from 'loopzero-ui/radio-group'
import { Checkbox } from 'loopzero-ui/checkbox'
import { Button, Input, Textarea } from '@getloopscale/ui'
import { useState } from 'react'

import type { PendingScorer, ScorerDraftOpened } from '../../shared/panel'
import { Assist } from '../components/Assist'
import { Row, Rows } from '../components/ui/Surface'
import { ApiError, post } from '../lib/api'
import { useCopy } from '../lib/copy'

const ROLES = ['builder', 'reviewer', 'merger'] as const
type Role = (typeof ROLES)[number]
type Field = 'name' | 'question' | 'roles' | 'assess' | 'outOfScope' | 'labels'

type LabelDraft = { name: string; score: string; meaning: string; cannotTell: boolean }

/** What the assistant is told of each box: English, whatever the language of the page. */
const CONTEXT = {
  question:
    'The question a new scorer asks about one finished pass of a coding agent, shown on the Self-improvement page.',
  assess: 'What the judge of a new scorer assesses in one finished pass of a coding agent.',
  outOfScope:
    'What the judge of a new scorer leaves alone, because another scorer or a check already judges it.',
}

const FIELD = 'mt-1 w-full'
const HEAD = 'font-mono text-[11px] uppercase tracking-wider text-muted-foreground'

const startingLabels = (): LabelDraft[] => [
  { name: '', score: '1', meaning: '', cannotTell: false },
  { name: '', score: '0', meaning: '', cannotTell: false },
  { name: '', score: '0', meaning: '', cannotTell: true },
]

/** The field and reason of a refusal the route answered (`labels.none_failing`), when it was one. */
function refusalOf(error: unknown): { field: Field; reason: string } | undefined {
  if (!(error instanceof ApiError) || error.status !== 400 || !error.code?.includes('.')) return
  const [field, reason] = error.code.split('.') as [Field, string]
  return { field, reason }
}

/**
 * The scorers whose draft pull request is open: they judge nothing until it is merged and deployed. Their list is
 * read on GitHub apart from the board, so a read that fails says so here, with a way to read it again (#1594).
 */
export function PendingScorers({
  pending,
  error,
  onRetry,
}: {
  pending: PendingScorer[]
  error?: string
  onRetry?: () => Promise<void> | void
}) {
  const { t } = useCopy()
  const c = t.selfImprovement.create
  const [retrying, setRetrying] = useState(false)
  const retry = async () => {
    if (!onRetry) return
    setRetrying(true)
    try {
      await onRetry()
    } finally {
      setRetrying(false)
    }
  }
  if (pending.length === 0 && !error) return null
  return (
    <section aria-label={c.pendingTitle} className="mt-3">
      <h3 className={HEAD}>{c.pendingTitle}</h3>
      {pending.length > 0 ? (
        <Rows>
          {pending.map((scorer) => (
            <Row
              key={scorer.key}
              href={scorer.url}
              title={scorer.name}
              meta={c.pullRequest(scorer.number)}
            />
          ))}
        </Rows>
      ) : null}
      {error ? (
        <div role="alert" className="mt-2 space-y-2 rounded-md border border-border p-3 text-sm">
          <p className="flex items-center gap-2 font-medium text-foreground">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-destructive" />
            {c.pendingFailed.title}
          </p>
          <p className="text-muted-foreground">{c.pendingFailed.body}</p>
          <p className="text-xs text-muted-foreground">{c.pendingFailed.detail(error)}</p>
          {onRetry ? (
            <Button size="sm" variant="secondary" disabled={retrying} onClick={() => void retry()}>
              {retrying ? c.pendingFailed.retrying : c.pendingFailed.retry}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

/**
 * The form that writes a new scorer (#1102). Submitting saves nothing: it opens a draft pull request on the factory's
 * repository, which the owner checks with `pnpm evals:check` and merges like any change to an agent.
 */
export function ScorerForm({
  repository,
  passing,
  onOpened,
}: {
  repository: string
  passing: number
  onOpened: () => Promise<void> | void
}) {
  const { t } = useCopy()
  const c = t.selfImprovement.create
  const [name, setName] = useState('')
  const [question, setQuestion] = useState('')
  const [roles, setRoles] = useState<Role[]>(['builder'])
  const [needsIssue, setNeedsIssue] = useState(false)
  const [assess, setAssess] = useState('')
  const [outOfScope, setOutOfScope] = useState('')
  const [labels, setLabels] = useState<LabelDraft[]>(startingLabels)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<{ field: Field; reason: string }>()
  const [error, setError] = useState<string>()
  const [opened, setOpened] = useState<ScorerDraftOpened>()

  const invalid = (field: Field) => refused?.field === field || undefined
  const setLabel = (index: number, change: Partial<LabelDraft>) =>
    setLabels((all) =>
      all.map((label, i) => {
        if (change.cannotTell) return { ...label, cannotTell: i === index }
        return i === index ? { ...label, ...change } : label
      }),
    )
  const toggleRole = (role: Role) =>
    setRoles((all) => (all.includes(role) ? all.filter((r) => r !== role) : [...all, role]))

  async function submit() {
    setBusy(true)
    setRefused(undefined)
    setError(undefined)
    setOpened(undefined)
    try {
      const answer = await post<ScorerDraftOpened>('/api/panel/self-improvement/scorers', {
        name,
        question,
        roles,
        needsIssue,
        assess,
        outOfScope,
        labels: labels.map((label) => ({
          name: label.name,
          score: Number(label.score),
          meaning: label.meaning,
          cannotTell: label.cannotTell,
        })),
      })
      setOpened(answer)
      await onOpened()
    } catch (caught) {
      const refusal = refusalOf(caught)
      if (refusal) setRefused(refusal)
      else setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  const refusalText = refused
    ? (c.refusals[refused.reason]?.(passing) ?? c.refusals.invalid!(passing))
    : undefined

  return (
    <div className="space-y-4 p-3 text-sm">
      <p className="text-muted-foreground">{c.about}</p>
      <label className="block">
        <span>{c.name}</span>
        <Input
          aria-label={c.name}
          aria-invalid={invalid('name')}
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          className={FIELD}
        />
      </label>
      <label className="block">
        <span>{c.question}</span>
        <Textarea
          aria-label={c.question}
          aria-invalid={invalid('question')}
          value={question}
          rows={2}
          maxLength={300}
          onChange={(e) => setQuestion(e.target.value)}
          className={FIELD}
        />
      </label>
      <Assist
        kind="scorer"
        text={question}
        repository={repository}
        context={CONTEXT.question}
        onUse={(p) => setQuestion(p.text)}
      />
      <fieldset aria-invalid={invalid('roles')}>
        <legend>{c.roles}</legend>
        <div className="mt-1 flex flex-wrap gap-4">
          {ROLES.map((role) => (
            <label key={role} className="flex items-center gap-2">
              <Checkbox checked={roles.includes(role)} onCheckedChange={() => toggleRole(role)} />
              {t.selfImprovement.roles[role]}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-center gap-2">
        <Checkbox checked={needsIssue} onCheckedChange={(on) => setNeedsIssue(on === true)} />
        {c.needsIssue}
      </label>
      <label className="block">
        <span>{c.assess}</span>
        <Textarea
          aria-label={c.assess}
          aria-invalid={invalid('assess')}
          value={assess}
          rows={4}
          maxLength={2000}
          onChange={(e) => setAssess(e.target.value)}
          className={FIELD}
        />
      </label>
      <Assist
        kind="scorer"
        text={assess}
        repository={repository}
        context={CONTEXT.assess}
        onUse={(p) => setAssess(p.text)}
      />
      <label className="block">
        <span>{c.outOfScope}</span>
        <Textarea
          aria-label={c.outOfScope}
          aria-invalid={invalid('outOfScope')}
          value={outOfScope}
          rows={3}
          maxLength={2000}
          onChange={(e) => setOutOfScope(e.target.value)}
          className={FIELD}
        />
      </label>
      <Assist
        kind="scorer"
        text={outOfScope}
        repository={repository}
        context={CONTEXT.outOfScope}
        onUse={(p) => setOutOfScope(p.text)}
      />
      <fieldset aria-invalid={invalid('labels')} className="space-y-2">
        <legend>{c.labels}</legend>
        <p className="text-xs text-muted-foreground">{c.labelsAbout(passing)}</p>
        {/* One answer at most stands for "cannot tell", so its radios are one group across the rows. */}
        <RadioGroup
          aria-label={c.cannotTell}
          value={String(labels.findIndex((label) => label.cannotTell))}
          onValueChange={(index) => setLabel(Number(index), { cannotTell: true })}
        >
          {labels.map((label, index) => (
            <div key={index} className="flex flex-wrap items-end gap-2">
              <label className="block">
                <span className="text-xs">{c.labelName}</span>
                <Input
                  aria-label={c.labelNameOf(index + 1)}
                  value={label.name}
                  maxLength={40}
                  onChange={(e) => setLabel(index, { name: e.target.value })}
                  className="mt-1 w-40"
                />
              </label>
              <label className="block">
                <span className="text-xs">{c.score}</span>
                <Input
                  aria-label={c.scoreOf(index + 1)}
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  disabled={label.cannotTell}
                  value={label.cannotTell ? '' : label.score}
                  onChange={(e) => setLabel(index, { score: e.target.value })}
                  className="mt-1 w-20"
                />
              </label>
              <label className="block min-w-48 flex-1">
                <span className="text-xs">{c.meaning}</span>
                <Input
                  aria-label={c.meaningOf(index + 1)}
                  value={label.meaning}
                  maxLength={500}
                  onChange={(e) => setLabel(index, { meaning: e.target.value })}
                  className="mt-1 w-full"
                />
              </label>
              <label className="flex items-center gap-1 pb-2 text-xs">
                <RadioGroup.Item value={String(index)} aria-label={c.cannotTellOf(index + 1)} />
                {c.cannotTell}
              </label>
              {labels.length > 3 ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setLabels((all) => all.filter((_, i) => i !== index))}
                >
                  {c.removeLabel}
                </Button>
              ) : null}
            </div>
          ))}
        </RadioGroup>
        {labels.length < 8 ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              setLabels((all) => [...all, { name: '', score: '', meaning: '', cannotTell: false }])
            }
          >
            {c.addLabel}
          </Button>
        ) : null}
      </fieldset>
      <p className="text-xs text-muted-foreground">{c.draftNote}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={busy} onClick={() => void submit()}>
          {busy ? c.submitting : c.submit}
        </Button>
        {refusalText ? (
          <span role="alert" className="text-destructive">
            {refusalText}
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="text-destructive">
            {error}
          </span>
        ) : null}
        {opened ? (
          <span role="status">
            {opened.existing ? c.existing(opened.number) : c.opened(opened.number)}{' '}
            <a href={opened.url} target="_blank" rel="noreferrer" className="underline">
              {c.pullRequest(opened.number)}
            </a>
          </span>
        ) : null}
      </div>
    </div>
  )
}
