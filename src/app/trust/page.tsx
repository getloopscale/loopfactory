import { CircleAlert, MessagesSquare, ShieldCheck, TrendingUp } from 'lucide-react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type { TrustView, TrustViolationView } from '../../shared/panel'
import { PageHeader, Quiet, Row, RowIcon, Rows, STACK, Surface } from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'
import { useResource } from '../lib/live'

type Texts = Copy['trust']

function Violation({ violation, c }: { violation: TrustViolationView; c: Texts }) {
  const task = violation.task
  return (
    <Row
      to={task ? `/tasks/${task.id}` : undefined}
      lead={<RowIcon icon={CircleAlert} tone={violation.blocked ? 'neutral' : 'warning'} />}
      title={<span className="font-mono">{violation.policy || violation.id}</span>}
      meta={
        <MetaLine
          items={[
            task ? `${task.repository}#${task.issueNumber}` : c.noTask,
            violation.blocked === null ? null : violation.blocked ? c.blocked : c.notBlocked,
            violation.severity,
            violation.at ? new Date(violation.at).toLocaleString() : null,
          ].filter((item): item is string => !!item)}
        />
      }
    />
  )
}

function Answered({ view, c }: { view: TrustView; c: Texts }) {
  return (
    <>
      <Surface title={c.violations} icon={ShieldCheck} count={view.violations.length}>
        {view.violations.length ? (
          <Rows label={c.violations}>
            {view.violations.map((v, i) => (
              <Violation key={`${v.id}-${i}`} violation={v} c={c} />
            ))}
          </Rows>
        ) : (
          <Quiet>{c.noViolations}</Quiet>
        )}
      </Surface>
      <Surface title={c.themes} icon={MessagesSquare} count={view.themes.length}>
        {view.themes.length ? (
          <Rows label={c.themes}>
            {view.themes.map((theme) => (
              <Row key={theme.name} title={theme.name} meta={c.conversations(theme.count)} />
            ))}
          </Rows>
        ) : (
          <Quiet>{c.noThemes}</Quiet>
        )}
      </Surface>
      <Surface title={c.trends} icon={TrendingUp} count={view.trends.length}>
        {view.trends.length ? (
          <Rows label={c.trends}>
            {view.trends.map((trend) => (
              <Row
                key={trend.period}
                title={trend.period}
                meta={
                  <MetaLine
                    items={[
                      trend.conversations === null ? null : c.conversations(trend.conversations),
                      trend.violations === null ? null : c.violationsIn(trend.violations),
                      trend.sentiment === null ? null : c.sentiment(trend.sentiment.toFixed(2)),
                      ...Object.entries(trend.intents).map(([intent, n]) => `${intent} ${n}`),
                    ].filter((item): item is string => !!item)}
                  />
                }
              />
            ))}
          </Rows>
        ) : (
          <Quiet>{c.noTrends}</Quiet>
        )}
      </Surface>
    </>
  )
}

/** What the trust layer found in the factory's conversations (#1959). Reads only. */
export default function TrustPage() {
  const { t } = useCopy()
  const c = t.trust
  const view = useResource<TrustView>('/api/panel/trust', { stream: false })
  const data = view.data
  return (
    <div>
      <PageHeader title={c.heading} lede={c.intro} />
      {view.error ? (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {view.error}
        </p>
      ) : null}
      <div className={STACK}>
        {!data ? (
          view.error ? null : (
            <Quiet role="status">{t.layout.loading}</Quiet>
          )
        ) : data.state === 'off' ? (
          <Surface title={c.violations} icon={ShieldCheck} padded>
            <div role="status" className="space-y-2 text-sm">
              <p className="font-medium">{c.off}</p>
              <p className="text-muted-foreground">{c.offHow}</p>
              <ul className="flex flex-wrap gap-2">
                {['FACTORY_TRUST_BASE_URL', 'FACTORY_TRUST_TOKEN'].map((name) => (
                  <li key={name}>
                    <code className="rounded border border-border px-1.5 py-0.5 font-mono text-xs">
                      {name}
                    </code>
                  </li>
                ))}
              </ul>
            </div>
          </Surface>
        ) : data.state === 'unknown' ? (
          <Surface title={c.violations} icon={ShieldCheck} padded>
            <p role="status" className="text-sm">
              <span className="font-mono font-semibold">{c.unknown}</span>
              <span className="block text-muted-foreground">{c.unknownWhy(data.reason ?? '')}</span>
            </p>
          </Surface>
        ) : (
          <Answered view={data} c={c} />
        )}
      </div>
    </div>
  )
}
