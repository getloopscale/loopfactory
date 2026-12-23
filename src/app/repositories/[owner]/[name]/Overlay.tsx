import { Button, Textarea } from '@getloopscale/ui'
import { useState } from 'react'
import {
  OVERLAY_ROLES,
  PROJECT_SKILLS,
  type Measures,
  type OverlayDetail,
} from '../../../../shared/overlay'
import { Assist } from '../../../components/Assist'
import { Surface } from '../../../components/ui/Surface'
import { post } from '../../../lib/api'
import { useCopy } from '../../../lib/copy'
import { money } from '../../../lib/format'

function Results({ label, value }: { label: string; value: Measures }) {
  const c = useCopy().t.overlay
  const percent = (n: number) => Math.round(n * 100) + '%'
  return (
    <div className="text-xs">
      <strong>
        {label} · {value.tasks.length} {c.tasks}
      </strong>
      {value.tasks.length > 0 ? (
        <p>
          {c.autonomous} {percent(value.autonomous)} · {c.sentBack} {percent(value.sentBack)} ·{' '}
          {c.red} {percent(value.red)} · {c.average}{' '}
          {value.costUsd === null ? '—' : money(value.costUsd)} · {c.unknown} {value.unknownCosts}
        </p>
      ) : null}
    </div>
  )
}

export function Overlay({
  data,
  repository,
  reload,
}: {
  data: OverlayDetail
  repository: string
  reload: () => Promise<void>
}) {
  const c = useCopy().t.overlay
  const { current: o, history } = data
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [field, setField] = useState('builder')
  const [value, setValue] = useState('')
  const [reason, setReason] = useState('')
  const skill = PROJECT_SKILLS.find((s) => 'skill-' + s === field)
  const skills = PROJECT_SKILLS.filter((s) => o.skills.includes(s))
  const roles = OVERLAY_ROLES.filter((role) => o.instructions[role])
  const enabled = skill && skills.includes(skill)
  async function send(body: unknown) {
    setBusy(true)
    setError('')
    try {
      await post('/api/panel/repositories/' + repository + '/overlay', body)
      await reload()
      setEditing(false)
      setValue('')
      setReason('')
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const checks = data.effectiveChecks ?? o.extraChecks
  return (
    <Surface title={c.title} padded>
      <div className="space-y-3 break-words text-sm">
        <div>
          <strong>{c.checks}</strong>
          {data.effectiveChecks === null ? <p>{c.inherited}</p> : null}
          {checks.map((check) => (
            <p key={check.name}>
              {check.name} · <code>{check.command}</code>
            </p>
          ))}
        </div>
        <p>
          {c.fixes} · {o.fixes.join(', ') || c.none}
        </p>
        <p>
          {c.skills} · {skills.join(', ') || c.none}
        </p>
        <p>
          {c.time} · {o.runLimitMinutes ?? c.default}
        </p>
        <p>
          {c.cost} · {o.costLimitUsd === null ? c.default : money(o.costLimitUsd)}
        </p>
        <strong>{c.instructions}</strong>
        {roles.map((role) => (
          <p key={role} className="whitespace-pre-wrap">
            {role} · {o.instructions[role]}
          </p>
        ))}
        {!roles.length ? <p>{c.none}</p> : null}
        <Button onClick={() => setEditing(!editing)}>{c.propose}</Button>
        {editing ? (
          <div className="space-y-2">
            <select
              aria-label={c.propose}
              value={field}
              onChange={(e) => {
                setField(e.target.value)
                setValue('')
              }}
            >
              {OVERLAY_ROLES.map((r) => (
                <option key={r} value={r}>
                  {c.instruction} · {r}
                </option>
              ))}
              <option value="cost">{c.limit}</option>
              {PROJECT_SKILLS.map((r) => (
                <option key={r} value={'skill-' + r}>
                  {skills.includes(r) ? c.disable : c.enable} · {r}
                </option>
              ))}
            </select>
            {!skill ? (
              <>
                <Assist
                  kind="setup"
                  repository={repository}
                  context={field === 'cost' ? c.cost : c.instructions}
                  text={value}
                  onUse={(p) => setValue(p.text)}
                />
                <Textarea
                  aria-label={field === 'cost' ? c.cost : c.instructions}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
              </>
            ) : null}
            <Assist
              kind="setup"
              repository={repository}
              context={c.reason}
              text={reason}
              onUse={(p) => setReason(p.text)}
            />
            <Textarea
              aria-label={c.reason}
              placeholder={c.reason}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <Button
              disabled={busy || !reason.trim() || (!skill && !value.trim())}
              onClick={() =>
                void send({
                  action: 'propose',
                  mode: 'trial',
                  reason,
                  evidence: { tasks: [], findings: [] },
                  change: skill
                    ? {
                        skills: enabled ? skills.filter((s) => s !== skill) : [...skills, skill],
                      }
                    : field === 'cost'
                      ? { costLimitUsd: Number(value) }
                      : { instructions: { [field]: value } },
                })
              }
            >
              {c.trial}
            </Button>
          </div>
        ) : null}
        {error ? <p role="alert">{error}</p> : null}
        <h3 className="font-medium">{c.history}</h3>
        {!history.length ? <p>{c.empty}</p> : null}
        {history.map((a) => (
          <div key={a.id} className="space-y-2 border-t border-border pt-2">
            <strong>
              #{a.id} · {c[a.state]} · {c[a.proposer]} {a.specialist} · {c[a.mode]}
            </strong>
            <p>
              {new Date(a.createdAt).toLocaleString()} · {a.reason}
            </p>
            <pre className="whitespace-pre-wrap break-all text-xs">
              {JSON.stringify(a.change, null, 2)}
            </pre>
            {a.evidence.tasks.length ? (
              <p>
                {c.tasks} · {a.evidence.tasks.join(', ')}
              </p>
            ) : null}
            {a.evidence.findings.length ? (
              <p>
                {c.findings} · {a.evidence.findings.join(', ')}
              </p>
            ) : null}
            {a.baseline ? <Results label={c.before} value={a.baseline} /> : null}
            {a.measured ? <Results label={c.after} value={a.measured} /> : null}
            {a.measured?.settlement && a.measured.settlement.state !== a.state ? (
              <p>
                <time dateTime={a.measured.settlement.at}>
                  {new Date(a.measured.settlement.at).toLocaleString()}
                </time>{' '}
                · {c[a.measured.settlement.state]} · {a.measured.settlement.reason}
              </p>
            ) : null}
            {a.decision ? (
              <p>
                {a.endedAt ? (
                  <>
                    <time dateTime={a.endedAt}>{new Date(a.endedAt).toLocaleString()}</time> ·{' '}
                  </>
                ) : null}
                {a.decision}
              </p>
            ) : null}
            {a.state === 'proposed' ? (
              a.needsEval && !a.evaluated ? (
                <p>
                  {c.evaluate} <code>EVALS_OVERLAY_ID={a.id} pnpm evals:check</code>
                </p>
              ) : (
                <Button disabled={busy} onClick={() => void send({ action: 'apply', id: a.id })}>
                  {c.apply}
                </Button>
              )
            ) : null}
            {a.state === 'applied' || a.state === 'kept' ? (
              <Button disabled={busy} onClick={() => void send({ action: 'undo', id: a.id })}>
                {c.undo}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
    </Surface>
  )
}
