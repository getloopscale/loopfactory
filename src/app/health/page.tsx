import { useRef, useState } from 'react'
import { Button, Table } from '@getloopscale/ui'
import {
  CircleDollarSign,
  KeyRound,
  Rocket,
  Settings2,
  Stethoscope,
  TriangleAlert,
} from 'lucide-react'
import { Link } from 'react-router'
import { MetaLine } from 'loopzero-ui/meta-line'

import { openRouterFinding, OPENROUTER_CREDITS } from '../../shared/panel'
import type {
  AssistProviderRefusal,
  FindingView,
  HealthReport,
  SelfDeployOutcome,
  SelfDeployView,
  SetupReport,
} from '../../shared/panel'
import { AgentIcon } from '../components/cockpit/AgentIcon'
import { MetricsSection } from '../components/MetricsSection'
import { readiness } from '../components/shell/StatusBar'
import {
  PageHeader,
  Pane,
  Quiet,
  Row,
  RowIcon,
  Rows,
  Stats,
  Surface,
  type Tone,
  Workbench,
} from '../components/ui/Surface'
import { post } from '../lib/api'
import { providerName } from '../lib/assist'
import { useCopy } from '../lib/copy'
import { ago, money } from '../lib/format'
import { useResource } from '../lib/live'

type Action = 'retry' | 'resume' | 'delete_snapshot' | 'mark_revert_unknown' | 'accept_merge'

/** The kinds of finding that link to GitHub, and those a person resolves from the panel. */
type Linked = 'back_merge' | 'handoff_merge' | 'review_send_back'
type Actionable = Exclude<FindingView['subject'], 'back_merge' | 'review_send_back' | 'queue'>

/**
 * What a person does about each kind of finding; the words come from the dictionary. A stalled queue has
 * nothing to do from here: its detail says what holds it. A back-merge that
 * conflicts is resolved on GitHub, so its finding links there and has no button: the factory clears it once
 * the conflict is gone. Work held for a person that GitHub merged on someone else's account is read there too:
 * its finding links to the pull request, and its button accepts the merge, which integrates the task from it.
 * A review GitHub kept from being sent back links to its pull request as well: the send-back is made from the
 * task's page, and it ends the finding.
 */
const ACTION: Record<Actionable, Action> = {
  run: 'retry',
  queued_run: 'retry',
  answer_resume: 'resume',
  snapshot: 'delete_snapshot',
  revert: 'mark_revert_unknown',
  handoff_merge: 'accept_merge',
}

const linked = (subject: FindingView['subject']): subject is Linked =>
  subject === 'back_merge' || subject === 'handoff_merge' || subject === 'review_send_back'

const actionable = (subject: FindingView['subject']): subject is Actionable =>
  subject !== 'back_merge' && subject !== 'review_send_back' && subject !== 'queue'

function FindingRow({ finding, onDone }: { finding: FindingView; onDone: () => void }) {
  const { t } = useCopy()
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)
  // A second click can arrive before the render that disables the button.
  const sending = useRef(false)
  const subject = finding.subject
  const action: { label: string; confirm?: string } | undefined = actionable(subject)
    ? t.health.actions[subject]
    : undefined
  // A snapshot has no task to name it, so its row and its confirmation name the snapshot itself.
  const snapshotId = subject === 'snapshot' ? finding.ref : null
  const todo =
    action && snapshotId ? { ...action, confirm: t.health.confirmSnapshot(snapshotId) } : action

  async function resolve() {
    if (sending.current || !actionable(subject)) return
    if (todo?.confirm && !window.confirm(todo.confirm)) return
    sending.current = true
    setBusy(true)
    try {
      await post(`/api/panel/findings/${finding.id}/resolve`, { action: ACTION[subject] })
      onDone()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <Row
      wrap
      lead={<RowIcon icon={TriangleAlert} tone="warning" />}
      title={t.health.kind[finding.subject]}
      meta={
        <MetaLine
          items={[
            t.health.findingKind[finding.kind],
            snapshotId && (
              <span key="snapshot" className="font-mono">
                {t.health.snapshot(snapshotId)}
              </span>
            ),
            finding.taskId !== null && (
              <Link
                key="task"
                to={`/tasks/${finding.taskId}`}
                className="text-foreground underline underline-offset-2"
              >
                {finding.taskTitle ?? t.health.task(finding.taskId)}
              </Link>
            ),
            t.health.since(ago(finding.firstSeenAt, Date.now(), t.time)),
          ]}
        />
      }
      detail={t.health.findingDetail(finding.detail)}
      trail={
        (linked(subject) && finding.ref) || todo ? (
          <span className="flex items-center gap-3">
            {linked(subject) && finding.ref ? (
              <a
                href={finding.ref}
                target="_blank"
                rel="noreferrer"
                className="text-foreground underline underline-offset-2"
              >
                {t.health.openOnGithub}
              </a>
            ) : null}
            {todo ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void resolve()}>
                {todo.label}
              </Button>
            ) : null}
          </span>
        ) : undefined
      }
      below={
        message ? (
          <p role="status" className="text-sm text-destructive">
            {message}
          </p>
        ) : undefined
      }
    />
  )
}

/** The assistants' provider refusing their calls: one row, however often it refused. */
function AssistProviderRow({
  refusal,
  snapshot,
}: {
  refusal: AssistProviderRefusal
  snapshot?: HealthReport['openRouter']
}) {
  const { t } = useCopy()
  const h = t.health
  const diagnosis = snapshot?.status !== 'ok' ? snapshot?.say : undefined
  return (
    <Row
      wrap
      lead={<RowIcon icon={KeyRound} tone="destructive" />}
      title={h.assistProvider.title}
      meta={h.since(ago(refusal.since, Date.now(), t.time))}
      detail={
        <>
          {refusal.reason === 'auth' ? (
            h.assistProvider.authDetail(providerName(refusal.provider))
          ) : refusal.provider === 'openrouter' ? (
            <>
              {t.assistProblems.openRouterCredit}{' '}
              <a href={OPENROUTER_CREDITS} className="underline" target="_blank" rel="noreferrer">
                {t.assistProblems.addCredit}
              </a>
            </>
          ) : (
            h.assistProvider.detail(providerName(refusal.provider))
          )}
          {diagnosis ? (
            <span className="mt-0.5 block">
              {t.doctor.say[diagnosis.code].cause(diagnosis.values)}{' '}
              {t.doctor.say[diagnosis.code].repair(diagnosis.values)}
            </span>
          ) : null}
          {refusal.assistants.length ? (
            <span className="mt-0.5 block text-muted-foreground">
              {h.assistProvider.assistants(refusal.assistants.join(', '))}
            </span>
          ) : null}
        </>
      }
    />
  )
}

/** A factory whose setup is not ready takes no work, whatever else is fine: one row that leads to Setup. */
function SetupMissingRow() {
  const { t } = useCopy()
  const s = t.health.setupMissing
  return (
    <Row
      wrap
      lead={<RowIcon icon={Settings2} tone="destructive" />}
      title={s.title}
      detail={s.detail}
      trail={
        <Link to="/setup" className="text-foreground underline underline-offset-2">
          {s.open}
        </Link>
      }
    />
  )
}

const DEPLOY_TONE: Record<SelfDeployOutcome, Tone> = {
  gate_passed: 'success',
  gate_failed: 'destructive',
  read_failed: 'warning',
  blocked: 'neutral',
  waiting: 'info',
  trial: 'info',
  deploying: 'primary',
  deployed: 'success',
  rolled_back: 'warning',
  failed: 'destructive',
}

const shortSha = (sha: string | null, unknown: string) => (sha ? sha.slice(0, 12) : unknown)

/** One decision of the `self-deploy` cron: the release, the commits it moves between, what became of it and why. */
function SelfDeployRow({ attempt }: { attempt: SelfDeployView }) {
  const { t } = useCopy()
  const s = t.health.selfDeploy
  return (
    <Row
      lead={<RowIcon icon={Rocket} tone={DEPLOY_TONE[attempt.outcome]} />}
      title={`${attempt.tag || s.unknown}: ${s.outcome[attempt.outcome]}`}
      meta={
        <MetaLine
          items={[
            s.commits(
              shortSha(attempt.commitBefore, s.unknown),
              shortSha(attempt.commitTarget, s.unknown),
            ),
            attempt.commitAfter && s.after(shortSha(attempt.commitAfter, s.unknown)),
            ago(attempt.at, Date.now(), t.time),
          ]}
        />
      }
      detail={attempt.reason}
    />
  )
}

/** Some runs reported a cost and some did not. */
const partlyReported = (g: { reportedRuns: number; runs: number }) =>
  g.reportedRuns !== 0 && g.reportedRuns < g.runs

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

export default function HealthPage() {
  const { t } = useCopy()
  const h = t.health
  const report = useResource<HealthReport>('/api/panel/health')
  const setup = readiness(
    useResource<SetupReport>('/api/panel/setup', { everyMs: 30_000, stream: false }),
  )
  const data = report.data
  const notReady = setup === 'not_ready'
  const refusals = data?.assistProviders ?? []
  const provider = openRouterFinding(data)
  const diagnosis = provider?.say
  const rows =
    (provider ? 1 : 0) + (data?.findings.length ?? 0) + refusals.length + (notReady ? 1 : 0)
  return (
    <Workbench
      columns={data ? 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)]' : undefined}
      header={
        <>
          <PageHeader title={h.title} />
          {report.error ? <p className="mb-3 text-sm text-destructive">{report.error}</p> : null}
        </>
      }
    >
      {!data ? (
        <Surface label={h.title}>
          <Quiet>{h.loading}</Quiet>
        </Surface>
      ) : (
        <>
          <Pane>
            <Surface title={h.findings} icon={Stethoscope} count={rows}>
              {rows === 0 ? (
                <Quiet>{setup === 'ready' ? h.nothingWrong : h.setupUnknown}</Quiet>
              ) : (
                <Rows>
                  {notReady ? <SetupMissingRow /> : null}
                  {provider ? (
                    <Row
                      wrap
                      lead={
                        <RowIcon
                          icon={KeyRound}
                          tone={provider.status === 'unknown' ? 'warning' : 'destructive'}
                        />
                      }
                      title={
                        diagnosis
                          ? t.doctor.say[diagnosis.code].cause(diagnosis.values)
                          : provider.cause
                      }
                      detail={
                        <>
                          {diagnosis
                            ? t.doctor.say[diagnosis.code].repair(diagnosis.values)
                            : provider.repair}{' '}
                          {provider.link ? (
                            <a
                              className="underline"
                              href={provider.link}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {provider.link === OPENROUTER_CREDITS
                                ? t.assistProblems.addCredit
                                : t.doctor.open}
                            </a>
                          ) : null}
                        </>
                      }
                    />
                  ) : null}
                  {refusals.map((r) => (
                    <AssistProviderRow
                      key={r.provider}
                      refusal={r}
                      snapshot={r.provider === 'openrouter' ? data.openRouter : undefined}
                    />
                  ))}
                  {data.findings.map((f) => (
                    <FindingRow key={f.id} finding={f} onDone={report.reload} />
                  ))}
                </Rows>
              )}
            </Surface>
            <Surface title={h.cost.title} icon={CircleDollarSign}>
              <Stats
                items={[
                  { label: h.cost.last24, value: money(data.cost.last24HoursUsd) },
                  { label: h.cost.last7, value: money(data.cost.last7DaysUsd) },
                  { label: h.cost.allTime, value: money(data.cost.totalUsd) },
                  {
                    label: h.cost.perTask(data.cost.tasks),
                    value: money(data.cost.avgPerTaskUsd),
                  },
                ]}
              />
              {data.cost.groups.length > 0 ? (
                <div className="overflow-x-auto border-t border-border">
                  <Table>
                    <Table.Header>
                      <Table.Row>
                        <Table.HeaderCell>{h.cost.agent}</Table.HeaderCell>
                        <Table.HeaderCell>{h.cost.role}</Table.HeaderCell>
                        <Table.HeaderCell align="right">{h.cost.runs}</Table.HeaderCell>
                        <Table.HeaderCell align="right">{h.cost.cost}</Table.HeaderCell>
                        <Table.HeaderCell align="right">{h.cost.averageTime}</Table.HeaderCell>
                        <Table.HeaderCell align="right">{h.cost.failed}</Table.HeaderCell>
                        <Table.HeaderCell align="right">{h.cost.quota}</Table.HeaderCell>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {data.cost.groups.map((g) => (
                        <Table.Row key={`${g.harness}-${g.role}`}>
                          <Table.Cell>
                            <span className="flex items-center gap-2">
                              <AgentIcon agent={g.harness} size="sm" />
                              <span className="font-medium">{g.harness}</span>
                            </span>
                          </Table.Cell>
                          <Table.Cell>{g.role}</Table.Cell>
                          <Table.Cell align="right" numeric>
                            {g.runs}
                          </Table.Cell>
                          <Table.Cell align="right" numeric>
                            {g.reportedRuns === 0 ? (
                              <span className="text-muted-foreground">{h.cost.notReported}</span>
                            ) : (
                              money(g.costUsd)
                            )}
                            {partlyReported(g) ? (
                              <span className="text-xs text-muted-foreground">
                                {' '}
                                {h.cost.partlyReported(g.reportedRuns, g.runs)}
                              </span>
                            ) : null}
                          </Table.Cell>
                          <Table.Cell align="right" numeric>
                            {seconds(g.avgDurationMs)}
                          </Table.Cell>
                          <Table.Cell align="right" numeric>
                            {g.failed}
                          </Table.Cell>
                          <Table.Cell align="right" numeric>
                            {g.quota}
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table>
                </div>
              ) : (
                <div className="border-t border-border">
                  <Quiet>{h.cost.none}</Quiet>
                </div>
              )}
            </Surface>
          </Pane>

          <Pane>
            <Surface title={h.selfDeploy.title} icon={Rocket} count={data.selfDeploys.length}>
              <Quiet>
                {h.selfDeploy.serving(shortSha(data.servedCommit, h.selfDeploy.unknown))}
              </Quiet>
              {data.selfDeploys.length === 0 ? (
                <Quiet>{h.selfDeploy.none}</Quiet>
              ) : (
                <Rows>
                  {data.selfDeploys.map((a) => (
                    <SelfDeployRow key={a.id} attempt={a} />
                  ))}
                </Rows>
              )}
            </Surface>
            <MetricsSection />
          </Pane>
        </>
      )}
    </Workbench>
  )
}
