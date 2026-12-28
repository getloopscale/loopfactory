import { TriggerSettings } from '../components/automations/TriggerSettings'
import { Clock, Cog, Workflow } from 'lucide-react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type { AutomationModeView, AutomationsView, AutomationView } from '../../shared/panel'
import {
  PageHeader,
  Quiet,
  Row,
  RowIcon,
  Rows,
  STACK,
  Surface,
  TONE_DOT,
  type Tone,
} from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'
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

type Texts = Copy['automations']

function Mode({ mode, c }: { mode: AutomationModeView; c: Texts }) {
  const source =
    mode.value === 'invalid' && mode.raw !== undefined
      ? c.invalid(mode.raw)
      : c.sources[mode.source]
  return (
    <li className="flex flex-wrap items-center gap-2 text-xs">
      <span
        aria-hidden
        className={`size-2 shrink-0 rounded-full ${TONE_DOT[MODE_TONE[mode.value] ?? 'neutral']}`}
      />
      <span className="font-mono">{mode.variable}</span>
      <span className="font-mono font-semibold">{mode.value}</span>
      <span className="text-muted-foreground">{source}</span>
      {mode.overrides ? (
        <span className="text-muted-foreground">{c.overrides(mode.overrides)}</span>
      ) : null}
    </li>
  )
}

function Decision({ automation }: { automation: AutomationView }) {
  const { t, language } = useCopy()
  const c = t.automations
  const d = automation.lastDecision
  return (
    <p>
      <span className="text-muted-foreground">{c.lastDecision}: </span>
      {d === undefined ? (
        c.noHistory
      ) : d === null ? (
        c.noDecision
      ) : (
        <>
          <MetaLine
            items={[
              <time key="at" dateTime={d.at} title={d.at}>
                <MetaLine
                  items={[ago(d.at, Date.now(), t.time), new Date(d.at).toLocaleString(language)]}
                />
              </time>,
              <span key="summary" className="font-mono">
                {d.summary}
              </span>,
            ]}
          />
          {d.reason ? <span className="block text-muted-foreground">{d.reason}</span> : null}
        </>
      )}
    </p>
  )
}

function Automation({ automation, t }: { automation: AutomationView; t: Copy }) {
  const c = t.automations
  return (
    <Row
      lead={<RowIcon icon={automation.kind === 'cron' ? Clock : Cog} />}
      title={<span className="font-mono">{automation.id}</span>}
      meta={automation.schedule ?? c.everyRun}
      detail={c.about[automation.id as keyof Texts['about']]}
      below={
        <div className="space-y-1.5 pl-10 text-xs">
          {automation.modes.length ? (
            <ul aria-label={automation.id} className="space-y-1">
              {automation.modes.map((mode) => (
                <Mode key={mode.variable} mode={mode} c={c} />
              ))}
            </ul>
          ) : null}
          <Decision automation={automation} />
          {automation.kind === 'cron' ? (
            <p className="text-muted-foreground">{c.lastPass}</p>
          ) : null}
        </div>
      }
    />
  )
}

/** What the factory does on its own, the mode each part is in and what it last decided (#1099). Reads only. */
export default function AutomationsPage() {
  const { t } = useCopy()
  const c = t.automations
  const view = useResource<AutomationsView>('/api/panel/automations', { stream: false })
  const all = view.data?.automations
  const group = (kind: AutomationView['kind'], title: string) => {
    const list = all?.filter((a) => a.kind === kind) ?? []
    return (
      <Surface title={title} icon={kind === 'cron' ? Clock : Workflow} count={all && list.length}>
        {all ? (
          <Rows label={title}>
            {list.map((a) => (
              <Automation key={a.id} automation={a} t={t} />
            ))}
          </Rows>
        ) : view.error ? null : (
          <Quiet role="status">{t.layout.loading}</Quiet>
        )}
      </Surface>
    )
  }
  return (
    <div>
      <PageHeader title={c.heading} lede={c.intro} />
      {view.error ? (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {view.error}
        </p>
      ) : null}
      <div className={STACK}>
        <TriggerSettings />
        {group('cron', c.crons)}
        {group('step', c.steps)}
        <p className="text-xs text-muted-foreground">{c.timeNote}</p>
      </div>
    </div>
  )
}
