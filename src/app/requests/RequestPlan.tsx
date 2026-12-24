import { Alert, Badge, Button, Input, Textarea } from '@getloopscale/ui'
import { ArrowDown, ArrowUp, ListTree, Target } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'

import type { PlanItemView, PlanView } from '../../shared/panel'
import { post, put } from '../lib/api'
import { Assist } from '../components/Assist'
import { PageHeader, Pane, READABLE, Surface, Workbench } from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import { money } from '../lib/format'
import { useResource } from '../lib/live'

type Edit = {
  key: number
  id?: number
  title: string
  body: string
  selected: boolean
  locked: boolean
}

const fromServer = (items: PlanItemView[]): Edit[] =>
  items.map((i) => ({
    key: i.id,
    id: i.id,
    title: i.title,
    body: i.body,
    selected: i.selected,
    locked: i.issueNumber !== null,
  }))

export default function RequestPlan({ id }: { id: number }) {
  const { t } = useCopy()
  const resource = useResource<
    Omit<PlanView, 'costUsd'> & { costUsd?: number; confirmed: boolean }
  >(`/api/requests/plans/${id}`, { stream: false, everyMs: 3_000 })
  const plan = resource.data
  const [draft, setEdits] = useState<Edit[]>()
  const [dirty, setDirty] = useState(false)
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)
  // Counts the owner's edits, so a save that ends after another edit does not call that edit saved.
  const revision = useRef(0)

  // A confirmed selection comes from the same read as its filing progress.
  const edits = plan?.confirmed
    ? fromServer(plan.items.filter((i) => i.selected || i.issueNumber !== null))
    : draft
  // The draft is loaded once the agent is done, and again after a save or a creation, but never over
  // what the owner is typing.
  useEffect(() => {
    if (plan && !dirty && !plan.confirmed) setEdits(fromServer(plan.items))
  }, [plan, dirty])

  if (resource.error)
    return (
      <>
        <Link to="/requests">{t.requests.title}</Link>
        <p className="text-sm text-destructive">{resource.error}</p>
      </>
    )
  if (!plan) return <p className="text-sm text-muted-foreground">{t.plans.loading}</p>

  const edited = () => {
    revision.current += 1
    setDirty(true)
  }
  const change = (key: number, patch: Partial<Edit>) => {
    edited()
    setEdits((all) => all?.map((e) => (e.key === key ? { ...e, ...patch } : e)))
  }
  const move = (index: number, by: number) => {
    edited()
    setEdits((all) => {
      if (!all) return all
      const next = [...all]
      const [taken] = next.splice(index, 1)
      next.splice(index + by, 0, taken)
      return next
    })
  }

  // The draft stays the owner's until a read that started after the save answers: lowering `dirty` at
  // once would load the plan from before the save over the text boxes.
  async function save() {
    const at = revision.current
    await put(`/api/requests/plans/${id}/items`, {
      items: (edits ?? []).map(({ id: itemId, title, body, selected }) => ({
        id: itemId,
        title,
        body,
        selected,
      })),
    })
    if ((await resource.refresh()) && revision.current === at) setDirty(false)
  }

  async function act(work: () => Promise<string | undefined>) {
    setBusy(true)
    setMessage(undefined)
    try {
      setMessage(await work())
      resource.reload()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const createIssues = (start: boolean) =>
    act(async () => {
      const at = revision.current
      if (dirty && !plan?.confirmed) await save()
      if (at !== revision.current) return
      const approved = (edits ?? [])
        .filter((e) => e.selected && !e.locked)
        .map(({ id, title, body }) => ({ id, title: title.trim(), body: body.trim() }))
      const result = await post<{ created: number[]; failure: string | null }>(
        `/api/requests/plans/${id}/issues`,
        { start, approved },
      )
      return result.failure
        ? t.plans.refused(result.created.length, result.failure)
        : t.plans.created(result.created.length, start)
    })

  const waiting = (edits ?? []).filter((e) => e.selected && !e.locked).length
  const hasItems = edits !== undefined && edits.length > 0
  const filed = plan.items.filter((i) => i.issueNumber !== null).length
  const canAct = plan.confirmed ? waiting > 0 : plan.status === 'ready'

  return (
    <Workbench
      columns="grid-cols-[minmax(320px,4fr)_minmax(0,8fr)]"
      header={
        <PageHeader
          title={<span className="line-clamp-2">{plan.goal.split('\n', 1)[0]}</span>}
          above={
            <Link to="/requests" className="hover:text-foreground">
              {t.requests.title}
            </Link>
          }
          actions={
            <>
              <span className="font-mono text-xs text-muted-foreground">{plan.repository}</span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {plan.costUsd === undefined ? null : money(plan.costUsd)}
              </span>
              <Badge
                variant={
                  plan.status === 'failed'
                    ? 'destructive'
                    : plan.status === 'planning'
                      ? 'primary'
                      : 'success'
                }
              >
                {plan.confirmed
                  ? t.requests.filed(filed, filed + waiting)
                  : t.plans.status[plan.status]}
              </Badge>
            </>
          }
        />
      }
      footer={
        canAct || message ? (
          <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card px-4 py-3">
            {canAct ? (
              <>
                {!plan.confirmed ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || waiting === 0}
                    onClick={() => void act(async () => (await save(), t.plans.saved))}
                  >
                    {t.plans.saveChanges}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || waiting === 0}
                  onClick={() => void createIssues(false)}
                >
                  {t.plans.createIssues}
                </Button>
                <Button
                  size="sm"
                  disabled={busy || waiting === 0}
                  onClick={() => void createIssues(true)}
                >
                  {plan.confirmed ? t.requests.retrySteps : t.requests.confirmSteps}
                </Button>
                <span className="text-xs text-muted-foreground">{t.plans.toCreate(waiting)}</span>
              </>
            ) : null}
            {message ? (
              <p role="status" className="text-sm text-foreground">
                {message}
              </p>
            ) : null}
          </div>
        ) : null
      }
    >
      <Pane label={t.plans.goal}>
        <Surface title={t.plans.goal} icon={Target} padded>
          <p className="whitespace-pre-wrap break-words text-sm text-foreground">{plan.goal}</p>
        </Surface>
      </Pane>
      <Pane label={t.plans.issues}>
        {plan.status === 'planning' ? (
          <Alert intent="info" title={t.plans.reading} description={t.plans.readingText} />
        ) : null}
        {plan.status === 'failed' ? (
          <Alert
            intent="destructive"
            title={t.plans.failedTitle}
            description={plan.error ?? t.plans.noReason}
            action={
              <Link to="/requests" className="text-sm underline underline-offset-2">
                {t.plans.tryAgain}
              </Link>
            }
          />
        ) : null}

        {plan.summary || hasItems || canAct ? (
          <Surface title={t.plans.issues} icon={ListTree} count={edits?.length}>
            {plan.summary ? (
              <p className={`px-4 py-3 text-sm text-foreground ${READABLE}`}>{plan.summary}</p>
            ) : null}
            {edits && edits.length > 0 ? (
              <ol aria-label={t.plans.issues} className="divide-y divide-border">
                {edits.map((e, index) => {
                  const item = plan.items.find((i) => i.id === e.id)
                  return (
                    <li key={e.key} className="px-4 py-3 text-sm">
                      <div className={`space-y-2 ${READABLE}`}>
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            aria-label={t.plans.include(index + 1)}
                            checked={e.selected}
                            disabled={e.locked || plan.confirmed}
                            onChange={(ev) => change(e.key, { selected: ev.target.checked })}
                          />
                          <Input
                            aria-label={t.plans.titleOf(index + 1)}
                            value={e.title}
                            disabled={e.locked || plan.confirmed}
                            onChange={(ev) => change(e.key, { title: ev.target.value })}
                            className="flex-1"
                          />
                          {!e.locked && !plan.confirmed ? (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={t.plans.moveUp(index + 1)}
                                disabled={index === 0}
                                onClick={() => move(index, -1)}
                              >
                                <ArrowUp aria-hidden className="size-4" />
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={t.plans.moveDown(index + 1)}
                                disabled={index === edits.length - 1}
                                onClick={() => move(index, 1)}
                              >
                                <ArrowDown aria-hidden className="size-4" />
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={t.plans.removeLabel(index + 1)}
                                onClick={() => {
                                  edited()
                                  setEdits((all) => all?.filter((x) => x.key !== e.key))
                                }}
                              >
                                {t.plans.remove}
                              </Button>
                            </>
                          ) : null}
                        </div>
                        <Textarea
                          aria-label={t.plans.descriptionOf(index + 1)}
                          value={e.body}
                          disabled={e.locked || plan.confirmed}
                          rows={5}
                          onChange={(ev) => change(e.key, { body: ev.target.value })}
                          className="w-full"
                        />
                        {!e.locked && !plan.confirmed ? (
                          <Assist
                            kind="request_other"
                            text={e.body}
                            repository={plan.repository}
                            context={`Title: ${e.title}`}
                            onUse={(p) =>
                              change(e.key, {
                                body: p.text,
                                ...(p.title ? { title: p.title } : {}),
                              })
                            }
                          />
                        ) : null}
                        {item?.issueNumber ? (
                          <div className="flex items-center gap-3">
                            <a
                              href={item.issueUrl ?? '#'}
                              target="_blank"
                              rel="noreferrer"
                              className="text-foreground underline underline-offset-2"
                            >
                              {t.plans.issueLink(item.issueNumber)}
                            </a>
                            {item.started ? (
                              <Badge variant="success">{t.plans.started}</Badge>
                            ) : (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() =>
                                  void act(async () => {
                                    await post(`/api/requests/plans/${id}/items/${item.id}/start`)
                                    return t.plans.startedIssue(item.issueNumber ?? 0)
                                  })
                                }
                              >
                                {t.plans.startThis}
                              </Button>
                            )}
                          </div>
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ol>
            ) : null}
          </Surface>
        ) : null}
      </Pane>
    </Workbench>
  )
}
