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
import { ConfigurationPanel, type EditorProps } from '../ConfigurationHistory'

export function TriggerSettings() {
  return (
    <ConfigurationPanel section="triggers">{(props) => <Editor {...props} />}</ConfigurationPanel>
  )
}
function Editor({ view, save, busy }: EditorProps) {
  const c = useCopy().t.configuration
  const [rules, setRules] = useState<Rules>((view.history[0]?.value ?? {}) as Rules)
  function update(key: Trigger, patch: Partial<Rule>) {
    setRules((before) => ({ ...before, [key]: { enabled: true, ...before[key], ...patch } }))
  }
  return (
    <div className="space-y-3">
      {triggers.map((key) => {
        const rule = rules[key] ?? { enabled: true }
        const eligible = eligibleAssociations(key)
        const restricted = eligible.length < associations.length
        const allowed = effectiveAssociations(key, rule)
        const selected = rule.associations?.length ? allowed : []
        const label = rule.label ?? ''
        return (
          <div key={key} className="space-y-2 border-t border-border py-3">
            <label className="flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                checked={rule.enabled}
                onChange={(e) => update(key, { enabled: e.target.checked })}
              />
              {c.events[key]}
            </label>
            <code className="block text-xs text-muted-foreground">{key}</code>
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
                  {c.author} ·{' '}
                  {restricted || rule.associations?.length
                    ? allowed.join(', ') || c.noEligible
                    : c.all}
                </summary>
                {restricted && (
                  <p className="text-xs text-muted-foreground">
                    {c.fixed} · {eligible.join(', ')}
                  </p>
                )}
                {key === 'answer' && (
                  <p className="text-xs text-muted-foreground">{c.coordinator}</p>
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
