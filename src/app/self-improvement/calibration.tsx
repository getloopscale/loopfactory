import { NativeSelect } from 'loopzero-ui/native-select'
import { Button, Table } from '@getloopscale/ui'
import { useState } from 'react'

import type {
  CalibrationCandidate,
  CalibrationCandidates,
  CalibrationEvidence,
  CalibrationStatus,
  LoopTraceCalibrationView,
  LoopTraceStatus,
  ScorerCalibrationView,
  ScorerRuleView,
  SelfImprovementBoard,
} from '../../shared/panel'
import { Quiet, type Tone } from '../components/ui/Surface'
import { get, post, put } from '../lib/api'
import { useCopy } from '../lib/copy'
import { ago } from '../lib/format'
import { useResource } from '../lib/live'
import { percent } from '../lib/self-improvement'

import { Dot } from './parts'

const HEAD = 'font-mono text-[11px] uppercase tracking-wider text-muted-foreground'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const STATUS_TONE: Record<CalibrationStatus, Tone> = {
  never: 'neutral',
  stale: 'warning',
  insufficient: 'warning',
  above_threshold: 'destructive',
  calibrated: 'success',
}

const LOOPTRACE_TONE: Record<LoopTraceStatus | 'never', Tone> = {
  never: 'neutral',
  unreached: 'warning',
  refused: 'destructive',
  other_judge: 'warning',
  insufficient: 'warning',
  abstains: 'destructive',
  above_threshold: 'destructive',
  low_agreement: 'destructive',
  calibrated: 'success',
}

/** A rate LoopTrace gave, as a whole percentage. */
const share = (rate: number | null) => (rate === null ? undefined : `${Math.round(rate * 100)}%`)

/**
 * One evaluator's calibration in LoopTrace against the outcome (#1670): the four figures and why it stands where it
 * does. A scorer's native evaluator (#1744) gets a row of its own under the exported one.
 */
function LoopTraceRow({ name, lt }: { name: string; lt: LoopTraceCalibrationView | null }) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const k = c.calibration.looptrace
  const none = c.calibration.none
  const status = lt?.status ?? 'never'
  return (
    <Table.Row>
      <Table.Cell className="whitespace-nowrap font-medium text-foreground">{name}</Table.Cell>
      <Table.Cell>
        <span className="flex items-center gap-2">
          <Dot tone={LOOPTRACE_TONE[status]} />
          {k.statuses[status]}
        </span>
        {lt?.status === 'unreached' || lt?.status === 'refused' ? (
          <p className="mt-1 text-xs text-muted-foreground">{lt.reason}</p>
        ) : null}
        {lt?.unreached ? (
          <p className="mt-1 text-xs text-muted-foreground">{k.unreached(lt.unreached.reason)}</p>
        ) : null}
      </Table.Cell>
      <Table.Cell numeric>{share(lt?.agreement ?? null) ?? none}</Table.Cell>
      <Table.Cell numeric>
        {lt && lt.kappa !== null ? k.kappa(lt.kappa, lt.kappaStandardError) : none}
      </Table.Cell>
      <Table.Cell numeric>{share(lt?.falsePassRate ?? null) ?? none}</Table.Cell>
      <Table.Cell numeric>{share(lt?.abstentionRate ?? null) ?? none}</Table.Cell>
      <Table.Cell numeric>{lt?.n ?? none}</Table.Cell>
      <Table.Cell className="whitespace-nowrap text-muted-foreground">
        {lt ? ago(lt.at, Date.now(), t.time) : none}
      </Table.Cell>
    </Table.Row>
  )
}

/** Each judge's calibration in LoopTrace, with no person labelling (#1670). */
function LoopTraceCalibration({ board }: { board: SelfImprovementBoard }) {
  const { t } = useCopy()
  const k = t.selfImprovement.calibration.looptrace
  const limits = board.calibration.looptrace
  return (
    <section className="space-y-2">
      <div>
        <h3 className={HEAD}>{k.title}</h3>
        <p className="mt-1 max-w-3xl text-muted-foreground">{k.about}</p>
        <p className="mt-1 max-w-3xl text-muted-foreground">
          {k.limits(String(limits.kappaMin), share(limits.abstentionMax) ?? '–', limits.minPairs)}
        </p>
        <p className="mt-1 max-w-3xl text-muted-foreground">{k.nativeAbout}</p>
      </div>
      <div className="overflow-x-auto rounded-lg border border-border">
        <Table aria-label={k.title}>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>{k.scorer}</Table.HeaderCell>
              <Table.HeaderCell>{k.status}</Table.HeaderCell>
              <Table.HeaderCell>{k.agreement}</Table.HeaderCell>
              <Table.HeaderCell>{k.kappaHead}</Table.HeaderCell>
              <Table.HeaderCell>{k.falsePass}</Table.HeaderCell>
              <Table.HeaderCell>{k.abstention}</Table.HeaderCell>
              <Table.HeaderCell>{k.pairs}</Table.HeaderCell>
              <Table.HeaderCell>{k.asked}</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {board.calibration.scorers.flatMap((view) => {
              const name = t.selfImprovement.scorers[view.scorer] ?? view.title
              const rows = [<LoopTraceRow key={view.scorer} name={name} lt={view.looptrace} />]
              if (view.looptraceNative) {
                rows.push(
                  <LoopTraceRow
                    key={`${view.scorer}-native`}
                    name={k.native(name)}
                    lt={view.looptraceNative}
                  />,
                )
              }
              return rows
            })}
          </Table.Body>
        </Table>
      </div>
    </section>
  )
}

/** One scorer's last calibration: its agreement and false-pass rate, or that it was never calibrated. */
function ScorerCalibration({
  view,
  aloneDays,
  onQueued,
}: {
  view: ScorerCalibrationView
  aloneDays: number
  onQueued: () => Promise<void>
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const k = c.calibration
  const name = c.scorers[view.scorer] ?? view.title
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  const [error, setError] = useState<string>()
  const last = view.last
  const rate = (part: number, whole: number) => {
    const shown = percent(part, whole)
    return shown === undefined ? k.none : k.rate(part, whole, shown)
  }

  async function run() {
    setBusy(true)
    setError(undefined)
    try {
      await post('/api/panel/self-improvement/calibration', { scorer: view.scorer })
      setQueued(true)
      await onQueued()
    } catch (caught) {
      setError(message(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Table.Row>
      <Table.Cell className="whitespace-nowrap font-medium text-foreground">{name}</Table.Cell>
      <Table.Cell>
        <span className="flex items-center gap-2">
          <Dot tone={STATUS_TONE[view.status]} />
          {k.statuses[view.status] ?? view.status}
        </span>
      </Table.Cell>
      <Table.Cell>
        {k.judgedBy[view.judgedBy]}
        {view.judgedBy === 'looptrace' ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {k.loopTraceDays(view.loopTraceDays, aloneDays)}
          </p>
        ) : null}
      </Table.Cell>
      <Table.Cell numeric>{view.labelled}</Table.Cell>
      <Table.Cell numeric>{last ? rate(last.exact, last.entries) : k.none}</Table.Cell>
      <Table.Cell numeric>{last ? rate(last.passFail, last.entries) : k.none}</Table.Cell>
      <Table.Cell numeric>{last ? rate(last.falsePasses, last.humanFailed) : k.none}</Table.Cell>
      <Table.Cell numeric>
        {last ? rate(last.humanFailed, last.entries) : k.none}
        {last && last.drawnFailing !== null && last.drawnPassing !== null ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {k.drawn(last.drawnFailing, last.drawnPassing)}
          </p>
        ) : null}
      </Table.Cell>
      <Table.Cell className="whitespace-nowrap text-muted-foreground">
        {last ? ago(last.doneAt, Date.now(), t.time) : k.statuses.never}
      </Table.Cell>
      <Table.Cell align="right" className="whitespace-nowrap">
        <Button
          size="sm"
          variant="secondary"
          aria-label={k.runOf(name)}
          disabled={busy || view.running || view.labelled === 0}
          onClick={() => void run()}
        >
          {view.running ? k.running : k.run}
        </Button>
        {queued ? <p className="mt-1 text-xs text-muted-foreground">{k.queued}</p> : null}
        {error ? <p className="mt-1 text-xs text-destructive">{error}</p> : null}
      </Table.Cell>
    </Table.Row>
  )
}

/** A person's label of one pass for one scorer, and what the judge would read of it. */
function LabelPicker({
  candidate,
  rule,
  onSaved,
}: {
  candidate: CalibrationCandidate
  rule: ScorerRuleView
  onSaved: () => Promise<void>
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const k = c.calibration
  const name = c.scorers[rule.scorer] ?? rule.title
  const own = candidate.labels.find((l) => l.scorer === rule.scorer)
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [evidence, setEvidence] = useState<string | 'loading'>()

  async function save(label: string) {
    setSaving(true)
    setError(undefined)
    try {
      await put('/api/panel/self-improvement/calibration/labels', {
        runId: candidate.runId,
        scorer: rule.scorer,
        label: label === '' ? null : label,
      })
      await onSaved()
    } catch (caught) {
      setError(message(caught))
    } finally {
      setSaving(false)
    }
  }

  async function show() {
    if (evidence !== undefined) return setEvidence(undefined)
    setEvidence('loading')
    try {
      const read = await get<CalibrationEvidence>(
        `/api/panel/self-improvement/calibration/evidence?runId=${candidate.runId}&scorer=${rule.scorer}`,
      )
      setEvidence(read.message)
    } catch (caught) {
      setEvidence(undefined)
      setError(message(caught))
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-32 text-xs text-muted-foreground">{name}</span>
        <NativeSelect
          aria-label={k.labelOf(name, candidate.runId)}
          value={own?.label ?? ''}
          disabled={saving}
          onChange={(e) => void save(e.target.value)}
          className="w-auto"
        >
          <option value="">{k.unlabelled}</option>
          {rule.labels
            .filter((label) => label.judged)
            .map((label) => (
              <option key={label.label} value={label.label}>
                {label.label}
              </option>
            ))}
        </NativeSelect>
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => void show()}
        >
          {evidence === undefined ? k.showEvidence : k.hideEvidence}
        </button>
        {own ? (
          <span className="text-xs text-muted-foreground">
            {k.labelledBy(own.by, ago(own.at, Date.now(), t.time))}
          </span>
        ) : null}
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      {evidence === 'loading' ? (
        <Quiet>{k.loadingEvidence}</Quiet>
      ) : evidence !== undefined ? (
        <div className="space-y-1">
          {rule.needsIssue ? (
            <p className="text-xs text-muted-foreground">
              {k.issueNote}{' '}
              <a
                className="underline-offset-2 hover:underline"
                href={`https://github.com/${candidate.repository}/issues/${candidate.issueNumber}`}
                target="_blank"
                rel="noreferrer"
              >
                {k.openIssue}
              </a>
            </p>
          ) : null}
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-2 font-mono text-xs">
            {evidence}
          </pre>
        </div>
      ) : null}
    </div>
  )
}

/** The passes a person may label, each with a label for every scorer of its role. */
function Candidates({ rules, onSaved }: { rules: ScorerRuleView[]; onSaved: () => Promise<void> }) {
  const { t } = useCopy()
  const k = t.selfImprovement.calibration
  const read = useResource<CalibrationCandidates>('/api/panel/self-improvement/calibration', {
    stream: false,
    everyMs: 60_000,
  })
  const list = read.data?.candidates
  const saved = async () => {
    await read.reload()
    await onSaved()
  }
  return (
    <section className="space-y-2">
      <div>
        <h3 className={HEAD}>{k.candidatesTitle}</h3>
        <p className="mt-1 max-w-3xl text-muted-foreground">{k.candidatesAbout}</p>
      </div>
      {read.error ? <p className="text-sm text-destructive">{read.error}</p> : null}
      {!list ? (
        read.error ? null : (
          <Quiet>{t.layout.loading}</Quiet>
        )
      ) : list.length === 0 ? (
        <Quiet>{k.noCandidates}</Quiet>
      ) : (
        <ul
          aria-label={k.candidatesTitle}
          className="divide-y divide-border rounded-lg border border-border"
        >
          {list.map((candidate) => (
            <li key={candidate.runId} className="space-y-2 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium text-foreground">
                  {k.passLine({
                    role: candidate.role,
                    repository: candidate.repository,
                    issue: candidate.issueNumber,
                    attempt: candidate.attempt,
                  })}
                </span>
                <span className="text-xs text-muted-foreground">
                  {ago(candidate.at, Date.now(), t.time)}
                </span>
                {candidate.signals.map((signal) => (
                  <span
                    key={signal}
                    className="flex items-center gap-1 rounded border border-border px-1.5 text-xs"
                  >
                    <Dot tone="warning" />
                    {k.signals[signal]}
                  </span>
                ))}
              </div>
              {rules
                // A scorer computed from history (#1947) has no judge to calibrate: it takes no label.
                .filter((rule) => !rule.computed && rule.roles.includes(candidate.role))
                .map((rule) => (
                  <LabelPicker
                    key={rule.scorer}
                    candidate={candidate}
                    rule={rule}
                    onSaved={saved}
                  />
                ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** The calibration of the judges against a person's labels (#1235). */
export function Calibration({
  board,
  reload,
}: {
  board: SelfImprovementBoard
  reload: () => Promise<void>
}) {
  const { t } = useCopy()
  const k = t.selfImprovement.calibration
  const max = percent(Math.round(board.calibration.falsePassMax * 100), 100) ?? '–'
  return (
    <div className="space-y-6 px-4 py-4 text-sm">
      <section className="space-y-2">
        <div>
          <h3 className={HEAD}>{k.title}</h3>
          <p className="mt-1 max-w-3xl text-muted-foreground">{k.about}</p>
          <p className="mt-1 max-w-3xl text-muted-foreground">{k.threshold(max)}</p>
          <p className="mt-1 max-w-3xl text-muted-foreground">{k.prevalenceAbout}</p>
        </div>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table aria-label={k.title}>
            <Table.Header>
              <Table.Row>
                <Table.HeaderCell>{k.scorer}</Table.HeaderCell>
                <Table.HeaderCell>{k.status}</Table.HeaderCell>
                <Table.HeaderCell>{k.judgedHead}</Table.HeaderCell>
                <Table.HeaderCell>{k.labelled}</Table.HeaderCell>
                <Table.HeaderCell>{k.exact}</Table.HeaderCell>
                <Table.HeaderCell>{k.passFail}</Table.HeaderCell>
                <Table.HeaderCell>{k.falsePass}</Table.HeaderCell>
                <Table.HeaderCell>{k.prevalence}</Table.HeaderCell>
                <Table.HeaderCell>{k.lastRun}</Table.HeaderCell>
                <Table.HeaderCell />
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {board.calibration.scorers.map((view) => (
                <ScorerCalibration
                  key={view.scorer}
                  view={view}
                  aloneDays={board.calibration.looptrace.aloneDays}
                  onQueued={reload}
                />
              ))}
            </Table.Body>
          </Table>
        </div>
      </section>
      <LoopTraceCalibration board={board} />
      <Candidates rules={board.rules} onSaved={reload} />
    </div>
  )
}
