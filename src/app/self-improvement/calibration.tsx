import { Button } from '@getloopscale/ui'
import { useState } from 'react'

import type {
  CalibrationCandidate,
  CalibrationCandidates,
  CalibrationEvidence,
  CalibrationStatus,
  ScorerCalibrationView,
  ScorerRuleView,
  SelfImprovementBoard,
} from '../../shared/panel'
import { Quiet, TABLE, type Tone } from '../components/ui/Surface'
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

/** One scorer's last calibration: its agreement and false-pass rate, or that it was never calibrated. */
function ScorerCalibration({
  view,
  onQueued,
}: {
  view: ScorerCalibrationView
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
    <tr className={TABLE.row}>
      <td className={`${TABLE.td} whitespace-nowrap font-medium text-foreground`}>{name}</td>
      <td className={TABLE.td}>
        <span className="flex items-center gap-2">
          <Dot tone={STATUS_TONE[view.status]} />
          {k.statuses[view.status] ?? view.status}
        </span>
      </td>
      <td className={`${TABLE.td} font-mono tabular-nums`}>{view.labelled}</td>
      <td className={`${TABLE.td} font-mono tabular-nums`}>
        {last ? rate(last.exact, last.entries) : k.none}
      </td>
      <td className={`${TABLE.td} font-mono tabular-nums`}>
        {last ? rate(last.passFail, last.entries) : k.none}
      </td>
      <td className={`${TABLE.td} font-mono tabular-nums`}>
        {last ? rate(last.falsePasses, last.humanFailed) : k.none}
      </td>
      <td className={`${TABLE.td} whitespace-nowrap text-muted-foreground`}>
        {last ? ago(last.doneAt, Date.now(), t.time) : k.statuses.never}
      </td>
      <td className={`${TABLE.td} whitespace-nowrap text-right`}>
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
      </td>
    </tr>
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
        <select
          aria-label={k.labelOf(name, candidate.runId)}
          value={own?.label ?? ''}
          disabled={saving}
          onChange={(e) => void save(e.target.value)}
          className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
        >
          <option value="">{k.unlabelled}</option>
          {rule.labels
            .filter((label) => label.judged)
            .map((label) => (
              <option key={label.label} value={label.label}>
                {label.label}
              </option>
            ))}
        </select>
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
                    {k.signals[signal] ?? signal}
                  </span>
                ))}
              </div>
              {rules
                .filter((rule) => rule.roles.includes(candidate.role))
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
        </div>
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className={TABLE.table} aria-label={k.title}>
            <thead className={TABLE.head}>
              <tr>
                <th className={TABLE.th}>{k.scorer}</th>
                <th className={TABLE.th}>{k.status}</th>
                <th className={TABLE.th}>{k.labelled}</th>
                <th className={TABLE.th}>{k.exact}</th>
                <th className={TABLE.th}>{k.passFail}</th>
                <th className={TABLE.th}>{k.falsePass}</th>
                <th className={TABLE.th}>{k.lastRun}</th>
                <th className={TABLE.th} />
              </tr>
            </thead>
            <tbody>
              {board.calibration.scorers.map((view) => (
                <ScorerCalibration key={view.scorer} view={view} onQueued={reload} />
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <Candidates rules={board.rules} onSaved={reload} />
    </div>
  )
}
