import { Button, Input } from '@getloopscale/ui'
import { useEffect, useState } from 'react'
import type { Measures, OverlayChange, OverlayView } from '../../shared/overlay'
import { roles } from '../../shared/repository-configuration'
import { skillRoles } from '../../shared/skills'
import { get, post } from '../lib/api'
import { useCopy } from '../lib/copy'
import { useResource } from '../lib/live'
import { Assist } from './Assist'
import { Surface } from './ui/Surface'

const path = '/api/panel/overlay'
const kinds = ['instruction', 'runLimitMinutes', 'costLimitUsd', 'addCheck', 'enableSkill'] as const
const blank = { name: '', command: '', instruction: '', why: '', evidence: '', value: '' }
function describe(c: OverlayChange) {
  if ('text' in c) return [c.role, c.text].join(' · ')
  if ('command' in c) return [c.name, c.command].join(' · ')
  if ('value' in c) return c.value
  if ('target' in c) return c.target
  return [c.role, c.id].join(' · ')
}

export function RepositoryOverlay({ repository }: { repository: string }) {
  const { t } = useCopy()
  const c = t.overlay
  const { data, error, reload } = useResource<OverlayView>(
    path + '?repository=' + encodeURIComponent(repository),
    { stream: false, everyMs: 0 },
  )
  const [kind, choose] = useState<(typeof kinds)[number]>('instruction')
  const [role, setRole] = useState('builder')
  const [fields, edit] = useState(blank)
  const [busy, setBusy] = useState(false)
  const [message, report] = useState('')
  const proofPath = '/api/panel/repositories/' + repository + '/checks/prove'
  const proving = data?.proofStatus === 'proving'
  useEffect(() => {
    if (!proving) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const { proof } = await get<{ proof: { status: string } | null }>(proofPath)
        if (stopped) return
        if (proof?.status !== 'proving') {
          await reload()
          return
        }
      } catch (e) {
        if (stopped) return
        report(e instanceof Error ? e.message : String(e))
      }
      timer = setTimeout(poll, 3000)
    }
    timer = setTimeout(poll, 3000)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [proofPath, proving, reload])
  async function prove() {
    setBusy(true)
    report('')
    try {
      await post(proofPath, {
        checks: { overlay: [{ name: fields.name.trim(), command: fields.command.trim() }] },
      })
      edit((prev) => ({ ...prev, value: '' }))
      await reload()
    } catch (e) {
      report(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const input = (key: keyof typeof blank, label: string) => {
    const update = (value: string) => edit((prev) => ({ ...prev, [key]: value }))
    return (
      <div>
        <label>
          {label}
          <Input value={fields[key]} onChange={(e) => update(e.target.value)} />
        </label>
        <Assist
          kind="changes"
          repository={repository}
          context={label}
          text={fields[key]}
          onUse={(p) => update(p.text)}
        />
      </div>
    )
  }
  async function send(body: object) {
    setBusy(true)
    report('')
    try {
      await post(path, { repository, ...body })
      await reload()
      edit(blank)
    } catch (e) {
      report(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const options =
    kind === 'addCheck'
      ? data?.proven.map((check) => ({
          value: check.name,
          label: check.name + ' · ' + check.command,
        }))
      : kind === 'enableSkill'
        ? data?.skills
            .filter((s) => s.eligible && !s.roles.includes(role as (typeof skillRoles)[number]))
            .map((s) => ({ value: s.id, label: s.id }))
        : undefined
  function propose() {
    const value = fields.value
    const change =
      kind === 'instruction'
        ? { kind, role, text: fields.instruction }
        : kind === 'enableSkill'
          ? { kind, id: value, role }
          : kind === 'addCheck'
            ? { kind, ...data?.proven.find((check) => check.name === value) }
            : { kind, value: Number(value) }
    void send({
      action: 'propose',
      change,
      why: fields.why,
      evidence: fields.evidence
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      mode: 'trial',
    })
  }
  function measures(m: Measures) {
    const percent = (n: number) => Math.round(n * 100) + '%'
    if (!m.tasks.length) return c.empty
    return [
      m.tasks.length + ' ' + c.tasks,
      c.autonomous + ' ' + percent(m.autonomous),
      c.sentBack + ' ' + percent(m.sentBack),
      c.red + ' ' + percent(m.red),
      c.costLimitUsd + ' ' + (m.costUsd?.toFixed(2) ?? '—'),
    ].join(' · ')
  }
  return (
    <Surface title={c.title} padded>
      <div className="space-y-3 break-words text-sm">
        <Button
          aria-label={t.skills.refresh + ' · ' + c.title}
          disabled={busy}
          onClick={() => void reload()}
        >
          {t.skills.refresh}
        </Button>
        {error && <p>{error}</p>}
        {message && <p role="alert">{message}</p>}
        {data && (
          <>
            {data.incomplete && <p>{c.incomplete}</p>}
            <p>
              {c.runLimitMinutes} {data.runLimitMinutes} · {c.costLimitUsd}{' '}
              {data.costLimitUsd ?? '—'}
            </p>
            <p>
              {c.checks} · {data.checks.map((x) => x.command).join(', ') || '—'}
            </p>
            <p>
              {c.fixes} · {data.fixes.join(', ') || '—'}
            </p>
            <p>
              {t.skills.title} ·{' '}
              {data.skills
                .filter((s) => s.roles.length)
                .map((s) => s.id + ' (' + s.roles.map((r) => t.engine.roleName[r]).join(', ') + ')')
                .join(' · ') || '—'}
            </p>
            {roles.map(
              (r) =>
                data.instructions[r] && (
                  <p className="whitespace-pre-wrap" key={r}>
                    {t.engine.roleName[r]} · {data.instructions[r]}
                  </p>
                ),
            )}
            <details>
              <summary className="cursor-pointer">{c.propose}</summary>
              <div className="space-y-2 py-2">
                <p>{c.note}</p>
                <select
                  aria-label={c.propose}
                  value={kind}
                  onChange={(e) => {
                    choose(e.target.value as typeof kind)
                    setRole('builder')
                    edit({ ...fields, value: '' })
                  }}
                >
                  {kinds.map((k) => (
                    <option key={k} value={k}>
                      {c[k]}
                    </option>
                  ))}
                </select>
                {(kind === 'instruction' || kind === 'enableSkill') && (
                  <select
                    aria-label={c.role}
                    value={role}
                    onChange={(e) => {
                      setRole(e.target.value)
                      edit({ ...fields, value: '' })
                    }}
                  >
                    {(kind === 'instruction' ? roles : skillRoles).map((r) => (
                      <option key={r} value={r}>
                        {t.engine.roleName[r]}
                      </option>
                    ))}
                  </select>
                )}
                {kind === 'addCheck' && (
                  <>
                    {input('name', c.checkName)}
                    {input('command', c.checkCommand)}
                    <Button
                      disabled={busy || proving || !fields.name.trim() || !fields.command.trim()}
                      onClick={() => void prove()}
                    >
                      {c.prove}
                    </Button>
                    {proving && <p>{c.proving}</p>}
                    {data.proofStatus === 'failed' && <p>{c.proofFailed}</p>}
                    {data.proofStatus === 'done' && !data.proven.length && <p>{c.noAvailable}</p>}
                  </>
                )}
                {options ? (
                  <select
                    aria-label={c[kind]}
                    value={fields.value}
                    onChange={(e) => edit({ ...fields, value: e.target.value })}
                  >
                    <option value="">{c[kind]}</option>
                    {options.map(({ value, label }) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                ) : (
                  input(kind === 'instruction' ? 'instruction' : 'value', c[kind])
                )}
                {input('why', c.why)}
                {input('evidence', c.evidence)}
                <Button
                  disabled={
                    busy ||
                    !fields.why.trim() ||
                    (options !== undefined &&
                      !options.some((option) => option.value === fields.value)) ||
                    !(kind === 'instruction' ? fields.instruction : fields.value).trim()
                  }
                  onClick={propose}
                >
                  {c.propose}
                </Button>
              </div>
            </details>
            <h3 className="font-medium">{c.history}</h3>
            <p>{c.window}</p>
            {!data.history.length && <p>{c.empty}</p>}
            {data.history.map((row) => (
              <div key={row.id} className="space-y-1 border-t border-border pt-3">
                <p className="font-medium">
                  {c[row.state]} · {c[row.change.kind]} · {describe(row.change)}
                </p>
                <p>
                  {new Date(row.at).toLocaleString()} · {c[row.proposer]} · {row.identity} ·{' '}
                  {c[row.mode]}
                </p>
                <p>{row.why}</p>
                {!!row.evidence.length && (
                  <p>
                    {c.evidence} · {row.evidence.join(', ')}
                  </p>
                )}
                {row.reason && <p>{row.reason}</p>}
                {row.before && (
                  <p>
                    {c.before} · {measures(row.before)}
                  </p>
                )}
                {row.after && (
                  <p>
                    {c.after} · {measures(row.after)}
                  </p>
                )}
                {row.evaluation && <p>{c[row.evaluation]}</p>}
                {row.state === 'proposed' && (
                  <Button
                    disabled={
                      busy ||
                      (!!row.evaluation && row.evaluation !== 'passed') ||
                      data.history.some((r) => r.state === 'applied')
                    }
                    onClick={() => void send({ action: 'apply', id: row.id })}
                  >
                    {c.apply}
                  </Button>
                )}
                {(row.state === 'applied' || row.state === 'kept') && (
                  <Button disabled={busy} onClick={() => void send({ action: 'undo', id: row.id })}>
                    {c.undo}
                  </Button>
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </Surface>
  )
}
