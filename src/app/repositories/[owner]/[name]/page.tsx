import { Table } from '@getloopscale/ui'
import type { ReactNode } from 'react'
import { Link, useParams } from 'react-router'

import type { RepositoryDetail } from '../../../../shared/panel'
import { PageHeader, Pane, Surface, Workbench } from '../../../components/ui/Surface'
import { useCopy } from '../../../lib/copy'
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
