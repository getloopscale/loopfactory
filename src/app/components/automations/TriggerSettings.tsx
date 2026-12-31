import { Checkbox } from 'loopzero-ui/checkbox'
import { Button, Input } from '@getloopscale/ui'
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
  const [dirty, setDirty] = useState(false)
  function update(key: Trigger, patch: Partial<Rule>) {
    edit()
    setDirty(true)
    setRules((before) => ({ ...before, [key]: { enabled: true, ...before[key], ...patch } }))
  }
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{c.switches}</p>
      <div className="divide-y divide-border border-y border-border">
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
            <div key={key} className="space-y-1.5 py-2.5">
              <label className="flex items-start gap-2 text-sm font-medium" title={key}>
                <Checkbox
                  className="mt-0.5"
                  aria-describedby={`effective-${key}`}
                  checked={rule.enabled}
                  onCheckedChange={(on) => update(key, { enabled: on === true })}
                />
                {c.events[key]}
              </label>
              <div
                id={`effective-${key}`}
                className="space-y-0.5 pl-6 text-xs text-muted-foreground"
              >
                <p className="flex items-center gap-1.5">
                  <span
                    aria-hidden
                    className={`size-1.5 shrink-0 rounded-full ${effective ? 'bg-success' : 'bg-muted-foreground/50'}`}
                  />
                  <span>
                    {c.effective}: {effective ? c.enabled : c.disabled}
                  </span>
                </p>
                {(key === 'issue_labeled' || key === 'issue_unlabeled') && (
                  <p>
                    {c.intakeLabels}: {labels}
                  </p>
                )}
                {hasAuthor(key) && (
                  <p>
                    {c.author}: {authors}
                  </p>
                )}
                {repositoryOff && <p className="text-warning">{c.repositoryOff}</p>}
                {reviewsOff && <p className="text-warning">{c.reviewsOff}</p>}
              </div>
              {key === 'issue_labeled' && (
                <div className="space-y-1.5 pl-6">
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    {c.label}
                    <Input
                      className="h-8 text-sm"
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
                <details className="pl-6 text-xs">
                  <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                    {c.author}
                    {preference !== authors && ': ' + preference}
                  </summary>
                  <div className="mt-2 space-y-2">
                    {restricted && key !== 'answer' && (
                      <p className="text-muted-foreground">
                        {c.fixed}: {eligible.join(', ')}
                      </p>
                    )}
                    {key === 'answer' && (
                      <p className="text-muted-foreground">
                        {c.answerFilter} {c.coordinator}
                      </p>
                    )}
                    {rule.associations?.length && allowed.length !== rule.associations.length ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => update(key, { associations: [] })}
                      >
                        {c.all}
                      </Button>
                    ) : null}
                    <div className="flex flex-wrap gap-x-3 gap-y-1.5">
                      {eligible.map((a) => (
                        <label key={a} className="flex items-center gap-1.5 font-mono">
                          <Checkbox
                            checked={selected.includes(a)}
                            onCheckedChange={(on) =>
                              update(key, {
                                associations:
                                  on === true ? [...selected, a] : selected.filter((v) => v !== a),
                              })
                            }
                          />
                          {a}
                        </label>
                      ))}
                    </div>
                  </div>
                </details>
              )}
            </div>
          )
        })}
      </div>
      <div className="sticky bottom-0 flex justify-end bg-card pt-2">
        <Button size="sm" disabled={busy || !dirty} onClick={() => save(rules)}>
          {c.save}
        </Button>
      </div>
    </div>
  )
}
