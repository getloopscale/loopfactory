import { Button } from '@getloopscale/ui'
import { useState } from 'react'
import {
  associations,
  eligibleAssociations,
  effectiveAssociations,
  hasAuthor,
  triggers,
  type Rules,
  type Rule,
  type Trigger,
} from '../../../shared/repository-configuration'
import { useCopy } from '../../lib/copy'
import { Assist } from '../Assist'
import { authorSummary, ConfigurationPanel, type EditorProps } from '../ConfigurationHistory'

// Only intake, actOnWriting and claimExternalReview require an enabled repository.
const needsRepository = new Set<Trigger>([
  'issue_labeled',
  'pull_request_comment_created',
  'pull_request_review_submitted',
  'pull_request_review_comment_created',
  'pull_request_to_review',
])

export function TriggerSettings() {
  return (
    <ConfigurationPanel section="triggers">{(props) => <Editor {...props} />}</ConfigurationPanel>
  )
}
function Editor({ view, save, busy, edit }: EditorProps) {
  const c = useCopy().t.configuration
  const saved = (view.history.find((r) => r.state === 'active')?.value ?? {}) as Rules
  const extra = saved.issue_labeled?.label
  const labels = extra && extra !== 'factory' ? 'factory, ' + extra : 'factory'
  const [rules, setRules] = useState<Rules>(saved)
  function update(key: Trigger, patch: Partial<Rule>) {
    edit()
    setRules((before) => ({ ...before, [key]: { enabled: true, ...before[key], ...patch } }))
  }
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">{c.switches}</p>
      {triggers.map((key) => {
        const current = saved[key] ?? { enabled: true }
        const repositoryOff = needsRepository.has(key) && !view.repositoryEnabled
        const reviewsOff = key === 'pull_request_to_review' && !view.reviewExternalPulls
        const effective =
          current.enabled &&
          !repositoryOff &&
          !reviewsOff &&
          (!hasAuthor(key) || effectiveAssociations(key, current).length > 0)
        const rule = rules[key] ?? { enabled: true }
        const eligible = eligibleAssociations(key)
        const restricted = eligible.length < associations.length
        const allowed = effectiveAssociations(key, rule)
        const selected = rule.associations?.length ? allowed : []
        const authors = authorSummary(c, key, current)
        const preference = authorSummary(c, key, rule)
        const label = rule.label ?? ''
        return (
          <div key={key} className="space-y-2 border-t border-border py-3">
            <label className="flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                aria-describedby={`effective-${key}`}
                checked={rule.enabled}
                onChange={(e) => update(key, { enabled: e.target.checked })}
              />
              {c.events[key]}
            </label>
            <code className="block text-xs text-muted-foreground">{key}</code>
            <div id={`effective-${key}`} className="text-sm">
              <span>
                {c.effective} · {effective ? c.enabled : c.disabled}
              </span>
              {(key === 'issue_labeled' || key === 'issue_unlabeled') && (
                <p>
                  {c.intakeLabels} · {labels}
                </p>
              )}
              {hasAuthor(key) && (
                <p>
                  {c.author} · {authors}
                </p>
              )}
              {repositoryOff && <p>{c.repositoryOff}</p>}
              {reviewsOff && <p>{c.reviewsOff}</p>}
            </div>
            {key === 'issue_labeled' && (
              <div className="flex flex-wrap items-center gap-2">
                <label>
                  {c.label}{' '}
                  <input
                    className="rounded-lg border border-border bg-card p-2"
                    value={label}
                    maxLength={50}
                    onChange={(e) => update(key, { label: e.target.value || undefined })}
                  />
                </label>
                <Assist
                  kind="changes"
                  context={c.label}
                  text={label}
                  repository={view.repository}
                  onUse={(p) => update(key, { label: p.text.slice(0, 50) || undefined })}
                />
              </div>
            )}
            {hasAuthor(key) && (
              <details>
                <summary className="cursor-pointer">
                  {c.author}
                  {preference !== authors && ' · ' + preference}
                </summary>
                {restricted && key !== 'answer' && (
                  <p className="text-xs text-muted-foreground">
                    {c.fixed} · {eligible.join(', ')}
                  </p>
                )}
                {key === 'answer' && (
                  <p className="text-xs text-muted-foreground">
                    {c.answerFilter} {c.coordinator}
                  </p>
                )}
                {rule.associations?.length && allowed.length !== rule.associations.length ? (
                  <Button onClick={() => update(key, { associations: [] })}>{c.all}</Button>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-3">
                  {eligible.map((a) => (
                    <label key={a} className="flex items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={selected.includes(a)}
                        onChange={(e) =>
                          update(key, {
                            associations: e.target.checked
                              ? [...selected, a]
                              : selected.filter((v) => v !== a),
                          })
                        }
                      />
                      {a}
                    </label>
                  ))}
                </div>
              </details>
            )}
          </div>
        )
      })}
      <Button disabled={busy} onClick={() => save(rules)}>
        {c.save}
      </Button>
    </div>
  )
}
