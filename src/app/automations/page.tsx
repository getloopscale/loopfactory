import { ChevronRight, Workflow } from 'lucide-react'
import { useState } from 'react'
import { useSearchParams } from 'react-router'

import type { AutomationModeView, AutomationsView, AutomationView } from '../../shared/panel'
import { TriggerSettings } from '../components/automations/TriggerSettings'
import { FILTER_BAR, SearchField } from '../components/ui/SearchField'
import {
  PageHeader,
  Pane,
  Quiet,
  Surface,
  SurfaceHeading,
  TONE_DOT,
  type Tone,
  Workbench,
} from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'
import { describeCron } from '../lib/cron'
import { ago } from '../lib/format'
import { useResource } from '../lib/live'

/** The colour of a mode's dot: on, trying, off, or a word the factory refuses. */
const MODE_TONE: Record<string, Tone> = {
  auto: 'success',
  trial: 'info',
  off: 'neutral',
  manual: 'neutral',
  hold: 'warning',
  fix_first: 'info',
  invalid: 'destructive',
}

const FILTERS = ['all', 'auto', 'trial', 'off', 'always'] as const
type Filter = (typeof FILTERS)[number]

type Texts = Copy['automations']

const nameOf = (a: AutomationView, c: Texts) => c.names[a.id as keyof Texts['names']] ?? a.id
const aboutOf = (a: AutomationView, c: Texts) => c.about[a.id as keyof Texts['about']] ?? ''
/** The values in force, each once, in the order the automation declares them. */
const valuesOf = (a: AutomationView) => [...new Set(a.modes.map((m) => m.value))]

/** Whether an automation belongs under a filter: a mode filter matches any of its settings. */
function matches(a: AutomationView, filter: Filter): boolean {
  if (filter === 'all') return true
  if (filter === 'always') return a.modes.length === 0
  return a.modes.some((m) => m.value === filter || (filter === 'off' && m.value === 'manual'))
}

function ModePill({ value, title }: { value: string; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex h-5 items-center gap-1.5 rounded-full border border-border px-2 font-mono text-xs"
    >
      <span
        aria-hidden
        className={`size-1.5 shrink-0 rounded-full ${TONE_DOT[MODE_TONE[value] ?? 'neutral']}`}
      />
      {value}
    </span>
  )
}

function Setting({ mode, c }: { mode: AutomationModeView; c: Texts }) {
  const source =
    mode.value === 'invalid' && mode.raw !== undefined
      ? c.invalid(mode.raw)
      : c.sources[mode.source]
  return (
    <li className="grid grid-cols-[minmax(0,16rem)_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-xs">
      <span className="truncate font-mono text-muted-foreground" title={mode.variable}>
        {mode.variable}
      </span>
      <ModePill value={mode.value} />
      <span className="text-muted-foreground">
        {source}
        {mode.overrides ? <span className="block">{c.overrides(mode.overrides)}</span> : null}
      </span>
    </li>
  )
}

function Details({ automation, c }: { automation: AutomationView; c: Texts }) {
  const { t, language } = useCopy()
  const d = automation.lastDecision
  return (
    <div className="space-y-3 border-t border-border bg-muted/30 px-4 py-3 sm:pl-9">
      <p className="text-sm text-muted-foreground">{aboutOf(automation, c)}</p>
      {automation.modes.length ? (
        <div className="space-y-1.5">
          <h4 className="font-mono text-xs uppercase tracking-wide text-muted-foreground">
            {c.settings}
          </h4>
          <ul aria-label={automation.id} className="space-y-1.5">
            {automation.modes.map((mode) => (
              <Setting key={mode.variable} mode={mode} c={c} />
            ))}
          </ul>
        </div>
      ) : null}
      <div className="space-y-1 text-xs">
        <h4 className="font-mono uppercase tracking-wide text-muted-foreground">
          {c.lastDecision}
        </h4>
        {d === undefined ? (
          <p className="text-muted-foreground">{c.noHistory}</p>
        ) : d === null ? (
          <p className="text-muted-foreground">{c.noDecision}</p>
        ) : (
          <>
            <p className="flex flex-wrap items-baseline gap-x-3">
              <time dateTime={d.at} title={d.at} className="text-muted-foreground">
                {ago(d.at, Date.now(), t.time)}{' '}
                <span>{new Date(d.at).toLocaleString(language)}</span>
              </time>
              <span className="font-mono">{d.summary}</span>
            </p>
            {d.reason ? <p className="text-muted-foreground">{d.reason}</p> : null}
          </>
        )}
      </div>
      <p className="flex flex-wrap gap-x-4 font-mono text-xs text-muted-foreground">
        <code>{automation.id}</code>
        {automation.schedule ? <code>{automation.schedule}</code> : null}
      </p>
    </div>
  )
}

/** One automation: a row that opens its settings and its newest decision. */
function Automation({ automation, c }: { automation: AutomationView; c: Texts }) {
  const { t } = useCopy()
  const [open, setOpen] = useState(false)
  const name = nameOf(automation, c)
  const d = automation.lastDecision
  const values = valuesOf(automation)
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-label={c.showDetails(name)}
        onClick={() => setOpen((o) => !o)}
        className="grid w-full grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left transition-colors hover:bg-muted/40 sm:grid-cols-[1rem_minmax(0,1fr)_8.5rem_11rem_4.5rem]"
      >
        <ChevronRight
          aria-hidden
          className={`size-4 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
        />
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{name}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {aboutOf(automation, c)}
          </span>
        </span>
        <span className="hidden text-xs text-muted-foreground sm:block">
          {automation.schedule ? describeCron(automation.schedule, c.every) : c.everyRun}
        </span>
        <span className="flex flex-nowrap justify-end gap-1 sm:justify-start">
          {values.map((v) => (
            <ModePill key={v} value={v} />
          ))}
        </span>
        <span className="hidden text-right text-xs tabular-nums text-muted-foreground sm:block">
          {d ? (
            <time dateTime={d.at} title={d.summary}>
              {ago(d.at, Date.now(), t.time)}
            </time>
          ) : null}
        </span>
      </button>
      {open ? <Details automation={automation} c={c} /> : null}
    </li>
  )
}

function Group({ title, list, c }: { title: string; list: AutomationView[]; c: Texts }) {
  if (list.length === 0) return null
  return (
    <div>
      <SurfaceHeading title={title} count={list.length} as="h3" inner />
      <ul aria-label={title} className="divide-y divide-border">
        {list.map((a) => (
          <Automation key={a.id} automation={a} c={c} />
        ))}
      </ul>
    </div>
  )
}

/** What the factory does on its own, the mode each part is in and what it last decided (#1099). Reads only. */
export default function AutomationsPage() {
  const { t } = useCopy()
  const c = t.automations
  const view = useResource<AutomationsView>('/api/panel/automations', { stream: false })
  const [params, setParams] = useSearchParams()
  const [query, setQuery] = useState('')
  const wanted = params.get('mode') as Filter | null
  const filter: Filter = wanted && FILTERS.includes(wanted) ? wanted : 'all'
  const all = view.data?.automations
  const needle = query.trim().toLowerCase()
  const shown = (all ?? []).filter(
    (a) =>
      matches(a, filter) &&
      (!needle ||
        [a.id, nameOf(a, c), aboutOf(a, c)].some((s) => s.toLowerCase().includes(needle))),
  )
  const choose = (f: Filter) => {
    const next = new URLSearchParams(params)
    if (f === 'all') next.delete('mode')
    else next.set('mode', f)
    setParams(next, { replace: true })
  }
  return (
    <Workbench
      columns="grid-cols-[minmax(0,1fr)_minmax(22rem,26rem)]"
      header={
        <>
          <PageHeader title={c.heading} lede={c.intro} />
          {view.error ? (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {view.error}
            </p>
          ) : null}
        </>
      }
    >
      <Pane label={c.onItsOwn}>
        <Surface title={c.onItsOwn} icon={Workflow} count={all?.length}>
          <div className={`${FILTER_BAR} mb-0 border-b border-border px-4 py-2`}>
            <div
              role="group"
              aria-label={c.onItsOwn}
              className="inline-flex min-h-8 max-w-full flex-wrap items-center rounded-md border border-border p-0.5"
            >
              {FILTERS.map((f) => {
                const count = all?.filter((a) => matches(a, f)).length
                return (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={filter === f}
                    onClick={() => choose(f)}
                    className={`inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 text-xs transition-colors ${filter === f ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {c.filters[f]}
                    {count !== undefined ? (
                      <span className="font-mono tabular-nums text-muted-foreground">{count}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <SearchField label={c.search} value={query} onChange={setQuery} />
          </div>
          {all ? (
            shown.length ? (
              <>
                <Group title={c.withMode} list={shown.filter((a) => a.modes.length > 0)} c={c} />
                <Group title={c.alwaysOn} list={shown.filter((a) => a.modes.length === 0)} c={c} />
              </>
            ) : (
              <Quiet>{c.noMatch}</Quiet>
            )
          ) : view.error ? null : (
            <Quiet role="status">{t.layout.loading}</Quiet>
          )}
        </Surface>
        <p className="text-xs text-muted-foreground">{c.timeNote}</p>
      </Pane>
      <Pane label={t.configuration.triggers}>
        <TriggerSettings />
      </Pane>
    </Workbench>
  )
}
