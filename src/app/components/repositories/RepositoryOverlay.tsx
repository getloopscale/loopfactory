import { Button } from '@getloopscale/ui'
import { useState } from 'react'
import { skillNames, type Measures, type OverlayView, type Skill } from '../../../shared/overlay'
import { roles } from '../../../shared/repository-configuration'
import { post } from '../../lib/api'
import { useCopy } from '../../lib/copy'
import { money } from '../../lib/format'
import { Assist } from '../Assist'
import { Surface } from '../ui/Surface'

function Change({ change }: { change: Record<string, unknown> }) {
  const c = useCopy().t.overlay
  function describe(value: unknown): string {
    if (value === null) return c.default
    if (Array.isArray(value)) return value.map(describe).join(' · ') || c.none
    if (typeof value === 'object')
      return (
        Object.entries(value)
          .map(([key, v]) => {
            if (key === 'manual') return describe(v)
            const label =
              key === 'manualInstructions'
                ? c.instructions
                : Object.hasOwn(c, key)
                  ? c[key as keyof typeof c]
                  : key
            return label + ' · ' + describe(v)
          })
          .join('\n') || c.none
      )
    return String(value)
  }
  return <p className="whitespace-pre-wrap">{describe(change)}</p>
}

function Comparison({ before, after }: { before: Measures; after: Measures | null }) {
  const c = useCopy().t.overlay
  const percent = (n: number) => Math.round(n * 100) + '%'
  return (
    <table className="w-full text-right text-sm">
      <thead>
        <tr>
          <th />
          <th>{c.before}</th>
          <th>{c.after}</th>
        </tr>
      </thead>
      <tbody>
        {(['tasks', 'released', 'sentBack', 'red', 'cost'] as const).map((key) => (
          <tr key={key}>
            <th className="text-left font-normal">{c[key]}</th>
            {[before, after].map((m, i) => (
              <td key={i}>
                {!m
                  ? '—'
                  : key === 'tasks'
                    ? m.tasks.length
                    : !m.tasks.length
                      ? '—'
                      : key === 'cost'
                        ? m.cost === null
                          ? '—'
                          : money(m.cost)
                        : percent(m[key])}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

type Props = { repository: string; view: OverlayView; reload: () => Promise<void> }
export function RepositoryOverlay({ repository, view, reload }: Props) {
  const c = useCopy().t.overlay
  const { current, history } = view
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  async function send(body: unknown) {
    setBusy(true)
    setError('')
    try {
      await post('/api/panel/repositories/' + repository + '/overlay', body)
      setEditing(false)
      await reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const measuring = history.some((h) => h.state === 'applied')
  return (
    <Surface title={c.title} padded>
      <div className="space-y-3 break-words text-sm">
        <dl className="space-y-1">
          <dt className="font-medium">{c.checks}</dt>
          {view.recipeUnavailable ? (
            <dd>{c.unavailable}</dd>
          ) : (
            view.inheritedChecks && <dd>{c.inherited}</dd>
          )}
          {current.checks?.map((check) => (
            <dd key={check.name}>
              {check.name} · <code>{check.command}</code>
            </dd>
          ))}
          <dt className="font-medium">{c.instructions}</dt>
          {Object.entries(current.instructions ?? {}).map(([role, text]) => (
            <dd className="whitespace-pre-wrap" key={role}>
              {role} · {text}
            </dd>
          ))}
          {!Object.keys(current.instructions ?? {}).length && <dd>{c.none}</dd>}
          {(['fixes', 'skills', 'egress', 'runLimitMinutes', 'costLimitUsd'] as const).map(
            (key) => {
              const value = current[key]
              return (
                <div key={key}>
                  <dt className="inline font-medium">{c[key]} · </dt>
                  <dd className="inline">
                    {Array.isArray(value) ? value.join(', ') || c.none : (value ?? c.default)}
                  </dd>
                </div>
              )
            },
          )}
        </dl>
        <Button onClick={() => setEditing(!editing)}>{c.propose}</Button>
        {editing && <Proposal repository={repository} view={view} send={send} busy={busy} />}
        {error && <p role="alert">{error}</p>}
        <h3 className="font-medium">{c.history}</h3>
        {!history.length && <p>{c.empty}</p>}
        {history.map((h) => (
          <article key={h.id} className="space-y-2 border-t border-border py-3">
            <p className="font-medium">
              #{h.id} · {c[h.state]} · {c[h.proposer]} · {c[h.mode]}
            </p>
            <time dateTime={h.at}>{new Date(h.at).toLocaleString()}</time>
            <p>{h.reason}</p>
            <Change change={h.change} />
            {h.evidence.tasks.length > 0 && (
              <p>
                {c.tasks} · {h.evidence.tasks.join(', ')}
              </p>
            )}
            {h.evidence.findings.length > 0 && (
              <p>
                {c.findings} · {h.evidence.findings.join(', ')}
              </p>
            )}
            {h.before && <Comparison before={h.before} after={h.after} />}
            {h.outcome && <p>{h.outcome}</p>}
            {h.evaluation && <p>{c[h.evaluation]}</p>}
            {h.state === 'proposed' && (
              <Button
                disabled={busy || measuring || h.evaluation === 'pending'}
                onClick={() => send({ action: 'apply', id: h.id })}
              >
                {c.apply}
              </Button>
            )}
            {h.canKeep && (
              <Button disabled={busy} onClick={() => send({ action: 'keep', id: h.id })}>
                {c.keep}
              </Button>
            )}
            {(h.state === 'applied' || h.state === 'kept') && (
              <Button disabled={busy} onClick={() => send({ action: 'undo', id: h.id })}>
                {c.undo}
              </Button>
            )}
          </article>
        ))}
      </div>
    </Surface>
  )
}

function Proposal({
  repository,
  view,
  send,
  busy,
}: Omit<Props, 'reload'> & { send: (body: unknown) => Promise<void>; busy: boolean }) {
  const c = useCopy().t.overlay
  const kinds = [
    'instructions',
    'skills',
    'addChecks',
    'addFix',
    'runLimitMinutes',
    'costLimitUsd',
  ] as const
  const [kind, setKind] = useState<(typeof kinds)[number]>('instructions')
  const [role, setRole] = useState('builder')
  const [skills, setSkills] = useState<Skill[]>(view.current.skills ?? [])
  const [value, setValue] = useState('')
  const [name, setName] = useState('')
  const [reason, setReason] = useState('')
  function field(label: string, text: string, update: (v: string) => void) {
    return (
      <div>
        <label>
          {label}
          <textarea
            required
            className="block w-full rounded border border-border bg-card p-2"
            value={text}
            onChange={(e) => update(e.target.value)}
          />
        </label>
        <Assist
          kind="changes"
          context={label}
          repository={repository}
          text={text}
          onUse={(p) => update(p.text)}
        />
      </div>
    )
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        const change =
          kind === 'instructions'
            ? { instructions: { [role]: value } }
            : kind === 'skills'
              ? { skills }
              : kind === 'addChecks'
                ? { addChecks: [{ name, command: value }] }
                : kind === 'addFix'
                  ? { fixes: [...(view.current.fixes ?? []), value] }
                  : { [kind]: Number(value) }
        void send({
          action: 'propose',
          mode: 'trial',
          reason,
          change,
          evidence: { tasks: [], findings: [] },
        })
      }}
    >
      <select
        aria-label={c.propose}
        value={kind}
        onChange={(e) => {
          setKind(e.target.value as typeof kind)
          setValue('')
        }}
      >
        {kinds.map((k) => (
          <option key={k} value={k}>
            {c[k]}
          </option>
        ))}
      </select>
      {kind === 'instructions' && (
        <select aria-label={c.instructions} value={role} onChange={(e) => setRole(e.target.value)}>
          {roles.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      )}
      {kind === 'addChecks' && field(c.name, name, setName)}
      {kind === 'skills'
        ? skillNames.map((s) => (
            <label key={s} className="block">
              <input
                type="checkbox"
                checked={skills.includes(s)}
                onChange={(e) =>
                  setSkills(e.target.checked ? [...skills, s] : skills.filter((v) => v !== s))
                }
              />{' '}
              {s}
            </label>
          ))
        : field(kind === 'addChecks' || kind === 'addFix' ? c.command : c[kind], value, setValue)}
      {field(c.reason, reason, setReason)}
      <Button type="submit" disabled={busy}>
        {c.submit}
      </Button>
    </form>
  )
}
