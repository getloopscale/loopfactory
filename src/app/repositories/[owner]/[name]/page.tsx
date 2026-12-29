import { Button, Table } from '@getloopscale/ui'
import { useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router'

import {
  ADJUSTMENT_INDICATORS,
  type AdjustmentState,
  type Overlay,
  type OverlayChange,
} from '../../../../shared/overlay'
import type { RepositoryDetail } from '../../../../shared/panel'
import { post } from '../../../lib/api'
import {
  PageHeader,
  Pane,
  Row,
  Rows,
  Surface,
  TONE_DOT,
  Workbench,
  type Tone,
} from '../../../components/ui/Surface'
import { useCopy } from '../../../lib/copy'
import type { Copy } from '../../../lib/copy/en'
import { ago, money } from '../../../lib/format'
import { useResource } from '../../../lib/live'

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Surface title={title} padded>
      <div className="overflow-x-auto">{children}</div>
    </Surface>
  )
}

const Empty = ({ text }: { text: string }) => (
  <p className="text-sm text-muted-foreground">{text}</p>
)
const percent = (share: number) => `${Math.round(share * 100)}%`

type Detail = Copy['repositoryDetail']
type Adjustment = RepositoryDetail['adjustments'][number]

/** A state colours a dot, never a word. */
const STATE_TONE: Record<AdjustmentState, Tone> = {
  proposed: 'info',
  applied: 'primary',
  kept: 'success',
  undone: 'warning',
  refused: 'destructive',
}

/** Only an applied or kept adjustment can be undone; the server asks `transitions.ts` again. */
const UNDOABLE: readonly AdjustmentState[] = ['applied', 'kept']

/** The overlay as lines a person reads: each role's instruction, each skill turned on, the limits. */
function overlayLines(
  overlay: Overlay,
  c: Detail,
): { key: string; label: string; text?: string }[] {
  const lines: { key: string; label: string; text?: string }[] = []
  for (const [role, text] of Object.entries(overlay.instructions ?? {}))
    if (text) lines.push({ key: `i:${role}`, label: c.overlayInstruction(role), text })
  for (const [skill, roles] of Object.entries(overlay.skills ?? {}))
    lines.push({ key: `s:${skill}`, label: c.overlaySkill(skill, roles.join(', ')) })
  if (overlay.limits?.runLimitMinutes !== undefined)
    lines.push({ key: 'run', label: c.overlayRunLimit(overlay.limits.runLimitMinutes) })
  if (overlay.limits?.costLimitUsd !== undefined)
    lines.push({ key: 'cost', label: c.overlayCostLimit(money(overlay.limits.costLimitUsd)) })
  return lines
}

function limitsText(change: { runLimitMinutes?: number; costLimitUsd?: number }, c: Detail) {
  return [
    change.runLimitMinutes === undefined ? '' : c.overlayRunLimit(change.runLimitMinutes),
    change.costLimitUsd === undefined ? '' : c.overlayCostLimit(money(change.costLimitUsd)),
  ]
    .filter(Boolean)
    .join(', ')
}

/** What one adjustment changes, in a sentence. */
function changeText(change: OverlayChange, c: Detail): string {
  switch (change.kind) {
    case 'add_instruction':
      return c.changeOf.add_instruction(change.role, change.text)
    case 'turn_on_skill':
      return c.changeOf.turn_on_skill(change.skill, change.roles.join(', '))
    case 'set_limits':
      return c.changeOf.set_limits(limitsText(change, c))
    case 'remove_check':
    case 'replace_check':
      return c.changeOf.other(change.kind, change.check)
    case 'add_fix':
    case 'replace_fix':
    case 'remove_fix':
      return c.changeOf.other(change.kind, change.fix)
    case 'loosen_gate':
      return c.changeOf.other(change.kind, change.gate)
    case 'turn_off_review':
      return c.changeOf.other(change.kind, change.review)
    case 'widen_egress':
      return c.changeOf.other(change.kind, change.domains.join(', '))
  }
}

/** Each indicator of the measure, before and after, the ones that got worse marked. */
function measureLines(a: Adjustment, c: Detail): { key: string; text: string; worse: boolean }[] {
  const m = a.measure
  if (!m) return []
  const value = (indicator: (typeof ADJUSTMENT_INDICATORS)[number], v: number | undefined) =>
    v === undefined ? c.noValue : indicator === 'cost_per_task' ? money(v) : percent(v)
  return ADJUSTMENT_INDICATORS.map((indicator) => ({
    key: indicator,
    text: c.measureLine(
      c.indicatorNames[indicator],
      value(indicator, m.before.values[indicator]),
      value(indicator, m.after.values[indicator]),
    ),
    worse: m.worse.includes(indicator),
  }))
}

/** One adjustment: its state, what it changes, why, and its measure; an undo for an applied or kept one. */
function AdjustmentRow({
  a,
  c,
  busy,
  onUndo,
}: {
  a: Adjustment
  c: Detail
  busy: boolean
  onUndo: () => void
}) {
  const lines = measureLines(a, c)
  return (
    <Row
      lead={
        <span
          aria-hidden
          className={`size-2 shrink-0 rounded-full ${TONE_DOT[STATE_TONE[a.state]]}`}
        />
      }
      title={changeText(a.change, c)}
      meta={`${c.adjustmentStates[a.state]} · ${c.proposedBy(a.proposedBy.name, a.mode)}`}
      detail={
        <>
          <span className="block">{a.reason}</span>
          {a.refusal ? <span className="block">{a.refusal}</span> : null}
          <span className="mt-1 block font-medium">{c.measure}</span>
          {lines.length === 0 && !a.measureReason ? (
            <span className="block text-muted-foreground">{c.notMeasured}</span>
          ) : null}
          {lines.map((l) => (
            <span key={l.key} className="block">
              {l.text}
              {l.worse ? ` (${c.worse})` : ''}
            </span>
          ))}
          {a.measureReason ? <span className="block">{a.measureReason}</span> : null}
        </>
      }
      trail={
        UNDOABLE.includes(a.state) ? (
          <Button size="sm" variant="secondary" disabled={busy} onClick={onUndo}>
            {busy ? c.undoing : c.undo}
          </Button>
        ) : null
      }
    />
  )
}

/** One repository: its runs, findings, indicators, the cost by role and how its reviews went. */
export default function RepositoryPage() {
  const { owner, name } = useParams()
  const { t } = useCopy()
  const c = t.repositoryDetail
  const resource = useResource<RepositoryDetail>(`/api/panel/repositories/${owner}/${name}`, {
    everyMs: 30_000,
    stream: false,
  })
  const d = resource.data
  const [undoing, setUndoing] = useState<number>()
  const [undoError, setUndoError] = useState<string>()

  async function undo(id: number) {
    setUndoing(id)
    setUndoError(undefined)
    try {
      await post(`/api/panel/repositories/${owner}/${name}/adjustments/${id}/undo`)
      await resource.reload()
    } catch (e) {
      setUndoError(e instanceof Error ? e.message : String(e))
    } finally {
      setUndoing(undefined)
    }
  }

  return (
    <Workbench
      columns="grid-cols-[minmax(0,7fr)_minmax(360px,5fr)]"
      header={
        <>
          <PageHeader
            title={`${owner}/${name}`}
            above={
              <Link to="/repositories" className="hover:text-foreground">
                {c.back}
              </Link>
            }
          />
          {resource.error ? <p className="text-sm text-destructive">{c.notFound}</p> : null}
          {!d && !resource.error ? (
            <p className="text-sm text-muted-foreground">{c.loading}</p>
          ) : null}
        </>
      }
    >
      {d ? (
        <>
          <Pane label={c.runs}>
            <Section title={c.runs}>
              {d.tasks.length === 0 ? (
                <Empty text={c.noTasks} />
              ) : (
                <ul className="flex flex-wrap gap-3 text-sm">
                  {d.tasks.map((s) => (
                    <li key={s.stage}>
                      {t.stages[s.stage as keyof typeof t.stages] ?? s.stage}: {s.count}
                    </li>
                  ))}
                </ul>
              )}
              <h3 className="mb-1 mt-3 text-sm font-medium">{c.passes}</h3>
              {d.passes.length === 0 ? (
                <Empty text={c.noPasses} />
              ) : (
                <Table>
                  <Table.Header>
                    <Table.Row className="text-muted-foreground">
                      <Table.HeaderCell>{c.task}</Table.HeaderCell>
                      <Table.HeaderCell>{c.role}</Table.HeaderCell>
                      <Table.HeaderCell>{c.agent}</Table.HeaderCell>
                      <Table.HeaderCell>{c.model}</Table.HeaderCell>
                      <Table.HeaderCell>{c.time}</Table.HeaderCell>
                      <Table.HeaderCell>{c.cost}</Table.HeaderCell>
                      <Table.HeaderCell>{c.result}</Table.HeaderCell>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {d.passes.map((p) => (
                      <Table.Row key={p.id} className="border-t border-border">
                        <Table.Cell>
                          <Link to={`/tasks/${p.taskId}`} className="underline underline-offset-2">
                            #{p.issueNumber}
                          </Link>
                        </Table.Cell>
                        <Table.Cell>{p.role}</Table.Cell>
                        <Table.Cell>{p.harness}</Table.Cell>
                        <Table.Cell>{p.model ?? ''}</Table.Cell>
                        <Table.Cell>{c.seconds((p.durationMs / 1000).toFixed(1))}</Table.Cell>
                        <Table.Cell>
                          {p.costUsd === null ? (
                            <span className="text-muted-foreground">{c.unknownCost}</span>
                          ) : (
                            money(p.costUsd)
                          )}
                        </Table.Cell>
                        <Table.Cell>{p.ok ? c.ok : c.failed}</Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              )}
            </Section>
            <Section title={c.findings}>
              {d.findings.length === 0 ? (
                <Empty text={c.noFindings} />
              ) : (
                <ul className="space-y-1 text-sm">
                  {d.findings.map((f) => (
                    <li key={f.id}>
                      {f.detail}{' '}
                      <span className="text-muted-foreground">
                        {ago(f.firstSeenAt, Date.now(), t.time)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <h3 className="mb-1 mt-3 text-sm font-medium">{c.patterns}</h3>
              {d.patterns.length === 0 ? (
                <Empty text={c.noPatterns} />
              ) : (
                <ul className="space-y-1 text-sm">
                  {d.patterns.map((p) => (
                    <li key={p.id}>
                      <span className="font-medium">{p.className}</span>: {p.invariant}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </Pane>
          <Pane label={c.indicators}>
            <Section title={c.overlay}>
              {d.overlay ? (
                <ul aria-label={c.overlay} className="space-y-1 text-sm">
                  {overlayLines(d.overlay, c).map((l) => (
                    <li key={l.key}>
                      <span className="font-medium">{l.label}</span>
                      {l.text ? <span className="block whitespace-pre-wrap">{l.text}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty text={c.noOverlay} />
              )}
            </Section>
            <Surface title={c.adjustments}>
              {undoError ? (
                <p role="alert" className="px-4 pt-3 text-sm text-destructive">
                  {undoError}
                </p>
              ) : null}
              {d.adjustments.length === 0 ? (
                <div className="px-4 py-3">
                  <Empty text={c.noAdjustments} />
                </div>
              ) : (
                <Rows label={c.adjustments}>
                  {d.adjustments.map((a) => (
                    <AdjustmentRow
                      key={a.id}
                      a={a}
                      c={c}
                      busy={undoing === a.id}
                      onUndo={() => void undo(a.id)}
                    />
                  ))}
                </Rows>
              )}
            </Surface>
            <Section title={c.indicators}>
              {d.indicators.length === 0 ? (
                <Empty text={c.noIndicators} />
              ) : (
                <div className="space-y-3 text-sm">
                  {d.indicators.map((i) => (
                    <div key={i.metric}>
                      <div className="font-medium">{i.label}</div>
                      <ul className="flex flex-wrap gap-2">
                        {i.days.map((day) => (
                          <li key={day.day} title={day.day}>
                            <span className="text-muted-foreground">{day.day.slice(5)}</span>{' '}
                            {day.value === null ? (
                              <span className="text-muted-foreground">{c.gap}</span>
                            ) : (
                              <>
                                {Number(day.value.toFixed(2))}{' '}
                                <span className="text-muted-foreground">
                                  ({c.samples(day.samples ?? 0)})
                                </span>
                              </>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </Section>
            <Section title={c.costByRole}>
              {d.costByRole.length === 0 ? (
                <Empty text={c.noCost} />
              ) : (
                <Table>
                  <Table.Header>
                    <Table.Row className="text-muted-foreground">
                      <Table.HeaderCell>{c.role}</Table.HeaderCell>
                      <Table.HeaderCell>{c.passCount}</Table.HeaderCell>
                      <Table.HeaderCell>{c.cost}</Table.HeaderCell>
                      <Table.HeaderCell>{c.unknownShare}</Table.HeaderCell>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {d.costByRole.map((r) => (
                      <Table.Row key={r.role} className="border-t border-border">
                        <Table.Cell>{r.role}</Table.Cell>
                        <Table.Cell>{r.passes}</Table.Cell>
                        <Table.Cell>{money(r.costUsd)}</Table.Cell>
                        <Table.Cell>{percent(r.unknownShare)}</Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              )}
            </Section>
            <Section title={c.reviewRounds}>
              {d.reviewRounds.length === 0 ? (
                <Empty text={c.noReviews} />
              ) : (
                <Table>
                  <Table.Header>
                    <Table.Row className="text-muted-foreground">
                      <Table.HeaderCell>{c.reviewer}</Table.HeaderCell>
                      <Table.HeaderCell>{c.reviewedTasks}</Table.HeaderCell>
                      <Table.HeaderCell>{c.plateau}</Table.HeaderCell>
                      <Table.HeaderCell>{c.changesPerTask}</Table.HeaderCell>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {d.reviewRounds.map((r) => (
                      <Table.Row key={r.reviewer} className="border-t border-border">
                        <Table.Cell>{r.reviewer}</Table.Cell>
                        <Table.Cell>{r.tasks}</Table.Cell>
                        <Table.Cell>{percent(r.plateauShare)}</Table.Cell>
                        <Table.Cell>{r.changesPerTask.toFixed(1)}</Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              )}
            </Section>
          </Pane>
        </>
      ) : null}
    </Workbench>
  )
}
