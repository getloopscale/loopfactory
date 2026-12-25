import type { SkillsView } from '../../shared/skills'
import type { RecipeView } from '../../shared/panel'
import { useResource } from '../lib/live'
import { Button } from '@getloopscale/ui'
import { useState } from 'react'
import type { Change, Measures, OverlayView } from '../../shared/overlay'
import { ApiError, post } from '../lib/api'
import { useCopy } from '../lib/copy'
import { money } from '../lib/format'
import { Surface } from './ui/Surface'

function description(change: Change) {
  switch (change.kind) {
    case 'instruction':
      return change.role + ' · ' + change.text
    case 'addCheck':
      return change.name + ' · ' + change.command
    case 'enableSkill':
      return change.id + ' · ' + change.role
    case 'costLimit':
      return money(change.usd)
    case 'runLimit':
      return change.minutes
    case 'removeCheck':
    case 'replaceCheck':
      return change.name
    default:
      return change.detail
  }
}

function Sample({ label, value }: { label: string; value: Measures }) {
  const c = useCopy().t.overlay
  const percent = (rate: number) => (value.tasks.length ? Math.round(100 * rate) + '%' : '—')
  return (
    <div className="rounded-lg border border-border p-2">
      <strong>
        {label} · {value.tasks.length}
      </strong>
      <p>
        {c.autonomous} · {percent(value.autonomous)}
      </p>
      <p>
        {c.sentBack} · {percent(value.sentBack)}
      </p>
      <p>
        {c.red} · {percent(value.red)}
      </p>
      <p>
        {c.mean} · {value.cost === null ? '—' : money(value.cost)}
      </p>
    </div>
  )
}

export function RepositoryOverlay({
  repository,
  view,
  reload,
}: {
  repository: string
  view: OverlayView
  reload: () => Promise<void>
}) {
  const { t } = useCopy()
  const c = t.overlay
  // Reading the checkout needs GitHub. Ask only when the owner opens this list.
  const [expanded, setExpanded] = useState(false)
  const checkout = useResource<SkillsView>(
    '/api/panel/skills?repository=' + encodeURIComponent(repository),
    { enabled: expanded, everyMs: 0, stream: false },
  )
  const checkoutSkills = checkout.data?.entries.filter(
    (s) => s.source.startsWith('checkout:') && s.active.length,
  )
  const recipe = useResource<RecipeView>('/api/panel/repositories/' + repository + '/recipe', {
    enabled: view.inherited,
    stream: false,
    everyMs: 120000,
  })
  const source = recipe.data?.recipe
  const inherited =
    source?.install || source?.checks
      ? [
          ...(source.install ? [{ name: 'install', command: source.install }] : []),
          ...(source.checks ?? []),
        ]
      : view.inherited && recipe.data && !recipe.data.problem
        ? (view.defaults ?? [])
        : []
  const conflicts = view.checks.filter((check) =>
    inherited.some((base) => base.name === check.name),
  )
  const checks = [...inherited, ...view.checks.filter((check) => !conflicts.includes(check))]
  function explain(code: string, change?: Change) {
    if (!Object.hasOwn(c.reasons, code)) return change ? c.reasons.unknown : c.reasons.actionFailed
    const message = c.reasons[code as keyof typeof c.reasons]
    return code === 'protectedCheck' && change && 'name' in change
      ? message + ' ' + change.name
      : message
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function act(id: number, action: 'apply' | 'undo') {
    setBusy(true)
    setError('')
    try {
      await post('/api/panel/overlay', { repository, id, action })
      await reload()
    } catch (e) {
      setError(e instanceof ApiError && e.code ? e.code : 'actionFailed')
    } finally {
      setBusy(false)
    }
  }
  const measuring = view.history.some((row) => row.state === 'applied')
  return (
    <Surface title={c.title} padded>
      <div className="space-y-3 break-words text-sm">
        <div>
          <strong>{c.checks}</strong>
          {view.inherited && !inherited.length && (
            <p>{recipe.data?.problem ? t.recipe.unusable : c.inherited}</p>
          )}
          {checks.map((check) => (
            <p key={check.name}>
              {check.name} · <code>{check.command}</code>
            </p>
          ))}
          {conflicts.map((check) => (
            <p key={'conflict-' + check.name}>
              {c.reasons.reserved} · {check.name} · <code>{check.command}</code>
            </p>
          ))}
        </div>
        <p>
          <strong>{c.fixes}</strong> · {view.fixes.join(' · ') || c.none}
        </p>
        <div>
          <strong>{c.instructions}</strong>
          {Object.entries(view.instructions).map(([role, text]) => (
            <p className="whitespace-pre-wrap" key={role}>
              {role} · {text}
            </p>
          ))}
        </div>
        <div>
          <strong>{c.skills}</strong>
          {view.skills.map((skill) => (
            <p key={skill.id}>
              {skill.id} · {skill.roles.join(', ')}
            </p>
          ))}
          <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary className="cursor-pointer">{c.checkout}</summary>
            {checkout.error || checkout.data?.checkoutUnavailable ? (
              <p>{t.skills.unavailable}</p>
            ) : !checkoutSkills ? (
              <p>{t.repositoryDetail.loading}</p>
            ) : checkoutSkills.length === 0 ? (
              <p>{c.none}</p>
            ) : (
              checkoutSkills.map((skill) => (
                <p key={skill.id}>
                  {skill.id} · {skill.active.join(', ')}
                </p>
              ))
            )}
          </details>
        </div>
        <p>
          {c.runLimit} · {view.minutes ?? 90}
          <br />
          {c.cost} · {view.usd === null ? c.none : money(view.usd)}
        </p>
        <h3 className="font-medium">{c.history}</h3>
        {error && <p role="alert">{explain(error)}</p>}
        {!view.history.length && <p>{c.none}</p>}
        {view.history.map((row) => (
          <article key={row.id} className="space-y-2 border-t border-border pt-3">
            <strong>
              {c[row.state]} · {c[row.proposer]} · {c[row.mode]}
            </strong>
            <p className="text-muted-foreground">{new Date(row.at).toLocaleString()}</p>
            <p>
              {c[row.change.kind]} · {description(row.change)}
            </p>
            <p>{row.why}</p>
            {row.evidence.tasks.length !== 0 && (
              <p>
                {c.tasks} · {row.evidence.tasks.join(', ')}
              </p>
            )}
            {row.evidence.findings.length !== 0 && (
              <p>
                {c.findings} · {row.evidence.findings.join(', ')}
              </p>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
              {row.before && <Sample label={c.before} value={row.before} />}
              {row.after && <Sample label={c.after} value={row.after} />}
            </div>
            {row.reason && (
              <p>
                {row.reason
                  .split(',')
                  .map((code) => explain(code, row.change))
                  .join(' · ')}
              </p>
            )}
            {row.evaluation && <p>{c[row.evaluation]}</p>}
            {row.state === 'proposed' && (
              <Button
                disabled={busy || measuring || (!!row.evaluation && row.evaluation !== 'passed')}
                onClick={() => act(row.id, 'apply')}
              >
                {c.apply}
              </Button>
            )}
            {(row.state === 'applied' || row.state === 'kept') && (
              <Button disabled={busy} onClick={() => act(row.id, 'undo')}>
                {c.undo}
              </Button>
            )}
          </article>
        ))}
      </div>
    </Surface>
  )
}
