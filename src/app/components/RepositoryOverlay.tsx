import { Button } from '@getloopscale/ui'
import { useState } from 'react'
import type { AdjustmentChange, Measures, OverlayView } from '../../shared/repository-overlay'
import { post } from '../lib/api'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'
import { useResource } from '../lib/live'
import { Surface } from './ui/Surface'

// Keep cents for ordinary amounts and show the full value when cents would hide a difference.
function money(usd: number) {
  const cents = usd.toFixed(2)
  return (
    '$' +
    (Number(cents) === usd
      ? cents
      : usd.toLocaleString('en-US', {
          maximumSignificantDigits: 17,
          useGrouping: false,
        }))
  )
}

function describe(change: AdjustmentChange, c: Copy['overlay']) {
  const label = c[change.kind]
  switch (change.kind) {
    case 'instruction':
      return [label, change.role, change.text]
    case 'skill':
      return [label, change.role, change.enabled ? c.on : c.off]
    case 'addCheck':
      return [label, change.name, change.command]
    case 'runLimit':
      return [label, change.minutes + ' min']
    case 'costLimit':
      return [label, money(change.usd)]
    case 'removeCheck':
    case 'replaceCheck':
      return [label, change.name]
    case 'egress':
      return [label, ...change.domains]
    default:
      return [label]
  }
}

function MeasuresTable({ before, after }: { before: Measures; after: Measures | null }) {
  const c = useCopy().t.overlay
  const percent = (v: number) => Math.round(v * 100) + '%'
  return (
    <table className="w-full text-left text-xs">
      <thead>
        <tr>
          <th>{c.tasks}</th>
          <th>{c.released}</th>
          <th>{c.sentBack}</th>
          <th>{c.red}</th>
          <th>{c.cost}</th>
        </tr>
      </thead>
      <tbody>
        {[before, after].map((v, i) =>
          v && v.tasks.length > 0 ? (
            <tr key={i}>
              <th>
                {i ? c.after : c.before} ({v.tasks.length})
              </th>
              <td>{percent(v.released)}</td>
              <td>{percent(v.sentBack)}</td>
              <td>{percent(v.red)}</td>
              <td>{v.cost === null ? '—' : money(v.cost)}</td>
            </tr>
          ) : null,
        )}
      </tbody>
    </table>
  )
}

export function RepositoryOverlay({ repository }: { repository: string }) {
  const c = useCopy().t.overlay
  const endpoint = '/api/panel/repositories/' + repository + '/overlay'
  const { data, error, reload } = useResource<OverlayView>(endpoint, {
    everyMs: 30000,
    stream: false,
  })
  const [busy, setBusy] = useState(false)
  const [message, report] = useState('')
  async function decide(id: number, action: 'apply' | 'undo') {
    setBusy(true)
    report('')
    try {
      await post(endpoint, { id, action })
      await reload()
    } catch (e) {
      report(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const measuring = data?.history.some((row) => row.state === 'applied')
  return (
    <Surface title={c.title} padded>
      {(message || error) && <p role="alert">{message || error}</p>}
      {data && (
        <div className="space-y-3 text-sm break-words">
          <dl className="space-y-1">
            {[
              [
                c.checks,
                [
                  ...(data.checksUnavailable
                    ? [c.unavailable]
                    : data.inheritedChecks
                      ? [c.inherited]
                      : []),
                  ...data.checks.map((check) => check.name + ' · ' + check.command),
                ],
              ],
              [c.fixes, data.fixes],
              [c.skills, data.skills],
              [
                c.instructions,
                Object.entries(data.instructions).map(([role, text]) => role + ' · ' + text),
              ],
              [c.time, [data.runLimitMinutes === null ? c.default : data.runLimitMinutes + ' min']],
              [c.cost, [data.costLimitUsd === null ? c.default : money(data.costLimitUsd)]],
            ].map(([title, values]) => (
              <div key={String(title)}>
                <dt className="font-medium">{title}</dt>
                <dd className="whitespace-pre-wrap">
                  {Array.isArray(values) && values.length ? values.join('\n') : '—'}
                </dd>
              </div>
            ))}
          </dl>
          <h3 className="font-medium">{c.history}</h3>
          {!data.history.length && <p>{c.empty}</p>}
          {data.history.map((row) => (
            <article key={row.id} className="space-y-2 border-t border-border pt-3">
              <p className="font-medium">
                #{row.id} · {c[row.state]} · {c[row.mode]} · {row.specialist ?? c[row.proposer]}
              </p>
              <time dateTime={row.at}>{new Date(row.at).toLocaleString()}</time>
              <p className="whitespace-pre-wrap">{describe(row.change, c).join(' · ')}</p>
              <p>{row.reason}</p>
              <p>
                {c.tasks} {row.evidence.tasks.join(', ') || '—'} · {c.findings}{' '}
                {row.evidence.findings.join(', ') || '—'}
              </p>
              {row.evaluation && <p>pnpm evals:check · {c[row.evaluation]}</p>}
              {row.before && <MeasuresTable before={row.before} after={row.after} />}
              {row.decision
                ?.split(',')
                .map(
                  (code) =>
                    Object.hasOwn(c.decisions, code) && (
                      <p key={code}>{c.decisions[code as keyof typeof c.decisions]}</p>
                    ),
                )}
              {row.state === 'applied' && !row.decision && <p>{c.waiting}</p>}
              {row.state === 'proposed' && (
                <Button
                  disabled={
                    busy || measuring || (row.evaluation !== null && row.evaluation !== 'passed')
                  }
                  onClick={() => void decide(row.id, 'apply')}
                >
                  {c.apply}
                </Button>
              )}
              {(row.state === 'applied' || row.state === 'kept') && (
                <Button disabled={busy} onClick={() => void decide(row.id, 'undo')}>
                  {c.undo}
                </Button>
              )}
            </article>
          ))}
        </div>
      )}
    </Surface>
  )
}
