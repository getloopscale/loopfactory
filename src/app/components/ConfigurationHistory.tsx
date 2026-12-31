import { NativeSelect } from 'loopzero-ui/native-select'
import { Button } from '@getloopscale/ui'
import { useState, type ReactNode } from 'react'
import { MetaLine } from 'loopzero-ui/meta-line'
import {
  triggers,
  acceptsVerifiedWriters,
  associations,
  type Trigger,
  effectiveAssociations,
  hasAuthor,
  type ConfigurationView,
  type Revision,
  type Section,
  type Rule,
} from '../../shared/repository-configuration'
import type { Copy } from '../lib/copy/en'
import { post } from '../lib/api'
import { useCopy } from '../lib/copy'
import { useResource } from '../lib/live'
import { Surface } from './ui/Surface'

export function authorSummary(c: Copy['configuration'], key: Trigger, rule: Rule) {
  const allowed = effectiveAssociations(key, rule)
  if (key === 'answer' && acceptsVerifiedWriters(rule)) return allowed.join(', ') + ' ' + c.writers
  if (allowed.length === associations.length && !rule.associations?.length) return c.all
  return allowed.join(', ') || c.noEligible
}

const endpoint = '/api/panel/repository-configuration'
export type EditorProps = {
  edit: () => void
  view: ConfigurationView
  save: (value: Revision['value']) => void
  busy: boolean
}
export function ConfigurationPanel({
  section,
  children,
}: {
  section: Section
  children: (props: EditorProps) => ReactNode
}) {
  const { t } = useCopy()
  const c = t.configuration
  const [name, select] = useState('')
  const {
    data: loaded,
    error,
    reload,
  } = useResource<ConfigurationView>(
    endpoint + '?section=' + section + (name ? '&repository=' + encodeURIComponent(name) : ''),
    { stream: false, everyMs: section === 'instructions' ? 15000 : 0 },
  )
  const [busy, setBusy] = useState(false)
  const [message, report] = useState('')
  // Pin the default repository on first edit, keeping the editor mounted while the named read loads.
  const [draft, setDraft] = useState<ConfigurationView>()
  const data = loaded ?? draft
  const latest = data?.history?.[0]
  const revision = latest?.id ?? 0
  const expected = draft ? (draft.history[0]?.id ?? 0) : revision
  const conflict = expected !== revision
  async function submit(change: { restore: number } | { value: Revision['value'] }) {
    if (!data || busy || conflict) return
    setBusy(true)
    report('')
    try {
      await post(endpoint, {
        repository: data.repository,
        section,
        expected,
        ...change,
      })
      await reload()
      setDraft(undefined)
      report(data.gated ? '' : c.saved)
    } catch (e) {
      report(e instanceof Error ? e.message : String(e))
      await reload()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Surface title={c[section]} padded>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p>{t.layout.loading}</p>}
      {data?.repositories?.length === 0 && <p>{c.empty}</p>}
      {data?.repository && (
        <div className="space-y-4 text-sm">
          <label className="flex flex-wrap items-center gap-2">
            {c.repository}
            <NativeSelect
              disabled={busy}
              className="w-auto"
              value={data.repository}
              onChange={(e) => {
                setDraft(undefined)
                select(e.target.value)
                report('')
              }}
            >
              {data.repositories.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </NativeSelect>
          </label>
          {data.gated && <p>{c.gate}</p>}
          {latest && (
            <p role="status">
              <MetaLine items={[`#${latest.id}`, c.states[latest.state]]} />
            </p>
          )}
          {latest?.state === 'pending' && <p>{c.queued}</p>}
          {conflict && (
            <div role="alert">
              <p>{c.conflict}</p>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined)
                  report('')
                }}
              >
                {c.discard}
              </Button>
            </div>
          )}
          <fieldset disabled={busy} key={data.repository + ':' + expected}>
            {children({
              view: data,
              edit: () => {
                if (!draft) {
                  select(data.repository)
                  setDraft(data)
                }
              },
              save: (value) => void submit({ value }),
              busy: busy || conflict,
            })}
          </fieldset>
          {message && <p role="status">{message}</p>}
          <ConfigurationHistory
            history={data.history}
            busy={busy || conflict}
            restore={(restore) => void submit({ restore })}
          />
        </div>
      )}
    </Surface>
  )
}

export function ConfigurationHistory({
  history,
  busy,
  restore,
}: {
  history: Revision[]
  busy: boolean
  restore: (id: number) => void
}) {
  const { t, language } = useCopy()
  const c = t.configuration
  return (
    <details className="border-t border-border pt-3">
      <summary className="cursor-pointer font-medium">
        {c.history} ({history.length})
      </summary>
      <p className="my-2 text-muted-foreground">{c.restoreNote}</p>
      {history.map((r) => (
        <details key={r.id} className="py-2">
          <summary className="cursor-pointer">
            <MetaLine
              items={[`#${r.id}`, new Date(r.at).toLocaleString(language), c.states[r.state]]}
            />
          </summary>
          <dl className="my-2 max-h-64 space-y-2 overflow-auto rounded-lg bg-muted p-3">
            {Object.entries(r.value).map(([key, value]: [string, string | Rule]) => {
              const event = triggers.find((trigger) => trigger === key)
              return (
                <div key={key}>
                  <dt className="font-medium">{event ? c.events[event] : key}</dt>
                  <dd className="whitespace-pre-wrap break-words">
                    {typeof value === 'string'
                      ? value || c.none
                      : [
                          c.preference,
                          value.enabled ? c.enabled : c.disabled,
                          value.label && c.label + ': ' + value.label,
                          event && hasAuthor(event) ? authorSummary(c, event, value) : undefined,
                        ]
                          .filter(Boolean)
                          .join(', ')}
                  </dd>
                </div>
              )
            })}
            {!Object.keys(r.value).length && (
              <div>
                <dt>{c.original}</dt>
                <dd>{c.none}</dd>
              </div>
            )}
          </dl>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => restore(r.id)}>
            {c.restore} #{r.id}
          </Button>
        </details>
      ))}
      <Button
        size="sm"
        variant="secondary"
        disabled={busy || !history.length}
        onClick={() => restore(0)}
      >
        {c.defaults}
      </Button>
    </details>
  )
}
