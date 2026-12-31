import { Badge, Progress, Table } from '@getloopscale/ui'
import { Bot, Coins, FolderGit2 } from 'lucide-react'
import { useMemo } from 'react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type {
  HealthReport,
  InboxItem,
  MetricRow,
  MetricsReport,
  TaskCard,
} from '../../../shared/panel'
import { AgentIcon } from '../../components/cockpit/AgentIcon'
import { CockpitHeading } from '../../components/cockpit/CockpitNav'
import { ROLE_ICON } from '../../components/cockpit/icons'
import { StatePill } from '../../components/cockpit/StageTape'
import { Pane, Quiet, Row, RowIcon, Rows, Surface, Workbench } from '../../components/ui/Surface'
import { useCopy } from '../../lib/copy'
import { ownerTasks, stateOf, type CockpitState } from '../../lib/cockpit'
import { duration, metricValue, money } from '../../lib/format'
import { useResource } from '../../lib/live'

/** The indicators a project row shows, in this order, when the repository has a point for them. */
const SHOWN = [
  'first_review_approval',
  'rework_rounds',
  'minutes_to_delivery',
  'handoff_share',
  'cost_per_delivery',
]
const OPEN: CockpitState[] = ['moving', 'owner', 'factory', 'queued']

type Project = { repository: string; open: Record<CockpitState, number>; metrics: MetricRow[] }

const active = (project: Project) => OPEN.reduce((sum, state) => sum + project.open[state], 0)
/** An average pass, in seconds under a minute: a review is often shorter than one. */
const passTime = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : duration(ms / 60_000))

/** Each repository by itself: what is open, what was delivered today and how its indicators stand. */
export default function FloorProjectsPage() {
  const { t } = useCopy()
  const tasks = useResource<{ tasks: TaskCard[] }>('/api/panel/tasks')
  const inbox = useResource<{ items: InboxItem[] }>('/api/panel/inbox')
  const metrics = useResource<MetricsReport>('/api/panel/metrics', {
    everyMs: 60_000,
    stream: false,
  })
  const health = useResource<HealthReport>('/api/panel/health', { everyMs: 60_000, stream: false })

  const waits = useMemo(() => ownerTasks(inbox.data?.items ?? []), [inbox.data])
  const projects = useMemo(() => {
    const byRepository = new Map<string, Project>()
    const of = (repository: string) => {
      let project = byRepository.get(repository)
      if (!project) {
        project = {
          repository,
          open: { moving: 0, owner: 0, factory: 0, queued: 0, delivered: 0 },
          metrics: [],
        }
        byRepository.set(repository, project)
      }
      return project
    }
    for (const task of tasks.data?.tasks ?? []) {
      const state = stateOf(task, waits)
      const project = of(task.repository)
      project.open[state] += 1
    }
    for (const row of metrics.data?.rows ?? []) {
      if (row.repository !== '*' && SHOWN.includes(row.metric)) of(row.repository).metrics.push(row)
    }
    return [...byRepository.values()].sort(
      (a, b) => active(b) - active(a) || a.repository.localeCompare(b.repository),
    )
  }, [tasks.data, metrics.data, waits])

  /** The indicators that have a point somewhere, each with its name: the columns of the table. */
  const columns = useMemo(() => {
    const labels = new Map<string, string>()
    for (const row of metrics.data?.rows ?? []) labels.set(row.metric, row.label)
    return SHOWN.filter((name) => labels.has(name)).map((name) => ({
      name,
      label: labels.get(name),
    }))
  }, [metrics.data])

  const roles = useMemo(() => {
    const byRole = new Map<
      string,
      { costUsd: number; runs: number; unpriced: number; ms: number; tools: Set<string> }
    >()
    for (const group of health.data?.cost.groups ?? []) {
      const role = byRole.get(group.role) ?? {
        costUsd: 0,
        runs: 0,
        unpriced: 0,
        ms: 0,
        tools: new Set<string>(),
      }
      role.tools.add(group.harness)
      role.costUsd += group.costUsd
      role.runs += group.runs
      role.unpriced += group.runs - group.reportedRuns
      role.ms += group.avgDurationMs * group.runs
      byRole.set(group.role, role)
    }
    return [...byRole.entries()].sort((a, b) => b[1].costUsd - a[1].costUsd)
  }, [health.data])
  const topCost = Math.max(0.01, ...roles.map(([, role]) => role.costUsd))
  const error = tasks.error ?? metrics.error ?? health.error

  return (
    <Workbench
      columns="grid-cols-[minmax(0,2fr)_minmax(340px,1fr)]"
      header={
        <>
          <CockpitHeading
            title={t.cockpit.projects.heading}
            lede={t.cockpit.projects.lede}
            waiting={ownerTasks(inbox.data?.items ?? []).size}
          />
          {error ? <p className="mb-4 text-sm text-destructive">{error}</p> : null}
        </>
      }
    >
      <Pane label={t.cockpit.projects.heading}>
        <Surface
          title={t.cockpit.projects.heading}
          icon={FolderGit2}
          count={tasks.data ? projects.length : undefined}
        >
          {tasks.data ? (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.HeaderCell>{t.cockpit.projects.heading}</Table.HeaderCell>
                    {columns.map((column) => (
                      <Table.HeaderCell key={column.name} align="right" aria-label={column.label}>
                        {/* A short name keeps the header to one line; the indicator's own name is its tooltip. */}
                        <abbr title={column.label} className="whitespace-nowrap no-underline">
                          {t.cockpit.projects.columns[column.name] ?? column.label}
                        </abbr>
                      </Table.HeaderCell>
                    ))}
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {projects.map((project) => (
                    <Table.Row key={project.repository}>
                      <Table.HeaderCell scope="row">
                        <span className="block whitespace-nowrap font-medium">
                          {project.repository}
                        </span>
                        <span className="mt-1 flex flex-wrap gap-1.5">
                          {OPEN.filter((state) => project.open[state] > 0).map((state) => (
                            <StatePill
                              key={state}
                              state={state}
                              label={`${project.open[state]} ${t.cockpit.states[state]}`}
                            />
                          ))}
                          {active(project) === 0 ? (
                            <span className="text-xs text-muted-foreground">
                              {t.cockpit.projects.nothingOpen}
                            </span>
                          ) : null}
                        </span>
                      </Table.HeaderCell>
                      {project.metrics.length === 0 && columns.length > 0 ? (
                        <Table.Cell
                          colSpan={columns.length}
                          align="right"
                          className="text-xs text-muted-foreground"
                        >
                          {t.cockpit.projects.noMetrics}
                        </Table.Cell>
                      ) : (
                        columns.map((column) => {
                          const row = project.metrics.find((each) => each.metric === column.name)
                          return (
                            <Table.Cell
                              key={column.name}
                              align="right"
                              numeric
                              className="align-top"
                            >
                              {row ? (
                                <>
                                  <span className="block whitespace-nowrap">
                                    {metricValue(row.value, row.unit)}
                                  </span>
                                  {row.mean !== null ? (
                                    <span className="block whitespace-nowrap text-[11px] text-muted-foreground">
                                      {t.cockpit.projects.usual(metricValue(row.mean, row.unit))}
                                    </span>
                                  ) : null}
                                  {row.band === 'show' || row.band === 'act' ? (
                                    <Badge variant="warning">{t.cockpit.projects.outOfBand}</Badge>
                                  ) : null}
                                </>
                              ) : null}
                            </Table.Cell>
                          )
                        })
                      )}
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
              {columns.length === 0 && projects.length > 0 ? (
                <Quiet>{t.cockpit.projects.noMetrics}</Quiet>
              ) : null}
            </div>
          ) : (
            <Quiet>{t.layout.loading}</Quiet>
          )}
        </Surface>
      </Pane>
      <Pane label={t.cockpit.projects.costByRole}>
        <Surface
          title={t.cockpit.projects.costByRole}
          icon={Coins}
          lede={t.cockpit.projects.costByRoleLede}
        >
          <Rows>
            {roles.map(([name, role]) => (
              <Row
                key={name}
                lead={<RowIcon icon={ROLE_ICON[name as keyof typeof ROLE_ICON] ?? Bot} />}
                trail={
                  <span className="font-mono text-[11px] tabular-nums">
                    <MetaLine
                      items={[
                        money(role.costUsd),
                        t.cockpit.projects.runs(role.runs),
                        passTime(role.runs ? role.ms / role.runs : 0),
                        role.unpriced > 0 && t.cockpit.projects.unpriced(role.unpriced),
                      ]}
                    />
                  </span>
                }
              >
                <span className="mb-1.5 flex items-center gap-2 text-sm font-medium">
                  {name}
                  {[...role.tools].sort().map((tool) => (
                    <AgentIcon key={tool} agent={tool} size="sm" />
                  ))}
                </span>
                <Progress
                  value={role.costUsd}
                  max={topCost}
                  height="h-2"
                  aria-label={`${name} ${money(role.costUsd)}`}
                />
              </Row>
            ))}
          </Rows>
        </Surface>
      </Pane>
    </Workbench>
  )
}
