import { Link } from 'react-router'

import type { TrustBoard, TrustViolationView } from '../../shared/panel'
import { PageHeader, Quiet, Surface } from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'
import { useResource } from '../lib/live'

/** One violation: the policy, whether the inline guard blocked it, and the task its conversation names. */
function Violation({ violation, c }: { violation: TrustViolationView; c: Copy['trust'] }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
      <span className="font-medium">{violation.policy}</span>
      {violation.severity ? (
        <span className="text-muted-foreground">{violation.severity}</span>
      ) : null}
      {violation.blocked === null ? null : (
        <span className="text-muted-foreground">{violation.blocked ? c.blocked : c.through}</span>
      )}
      {violation.taskId === null ? (
        <span className="text-muted-foreground">{c.noTask}</span>
      ) : (
        <Link className="underline" to={`/tasks/${violation.taskId}`}>
          {c.task(violation.taskId)}
        </Link>
      )}
      {violation.at ? <span className="text-muted-foreground">{violation.at}</span> : null}
    </li>
  )
}

/** The Trust surface (#1959): what the trust layer found in the factory's conversations. */
export default function TrustPage() {
  const { t } = useCopy()
  const c = t.trust
  const board = useResource<TrustBoard>('/api/panel/trust', { stream: false })
  const data = board.data

  return (
    <div>
      <PageHeader title={c.heading} lede={c.intro} />
      {!data ? (
        <Surface>
          <Quiet>{board.error ?? t.layout.loading}</Quiet>
        </Surface>
      ) : data.state === 'off' ? (
        <Surface>
          <Quiet>{c.off}</Quiet>
        </Surface>
      ) : data.state === 'unknown' ? (
        <Surface title={c.unknown}>
          <Quiet role="status">{c.unknownWhy(data.reason ?? '')}</Quiet>
        </Surface>
      ) : (
        <div className="flex flex-col gap-4">
          <Surface title={c.violations} count={data.violations.length}>
            {data.violations.length === 0 ? (
              <Quiet>{c.noViolations}</Quiet>
            ) : (
              <ul className="divide-y divide-border">
                {data.violations.map((v) => (
                  <Violation key={v.id} violation={v} c={c} />
                ))}
              </ul>
            )}
          </Surface>
          <Surface title={c.themes}>
            {data.themes.length === 0 ? (
              <Quiet>{c.noThemes}</Quiet>
            ) : (
              <ul className="divide-y divide-border">
                {data.themes.map((theme) => (
                  <li key={theme.name} className="flex gap-3 px-4 py-2 text-sm">
                    <span className="font-medium">{theme.name}</span>
                    {theme.count === null ? null : (
                      <span className="text-muted-foreground">{c.conversations(theme.count)}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Surface>
          <Surface title={c.trends}>
            {data.trends.length === 0 ? (
              <Quiet>{c.noTrends}</Quiet>
            ) : (
              <ul className="divide-y divide-border">
                {data.trends.map((trend) => (
                  <li key={trend.period} className="flex flex-wrap gap-3 px-4 py-2 text-sm">
                    <span className="font-medium">{trend.period}</span>
                    {trend.sentiment === null ? null : (
                      <span>{c.sentiment(trend.sentiment.toFixed(2))}</span>
                    )}
                    {trend.conversations === null ? null : (
                      <span className="text-muted-foreground">
                        {c.conversations(trend.conversations)}
                      </span>
                    )}
                    {trend.violations === null ? null : (
                      <span className="text-muted-foreground">
                        {c.violationCount(trend.violations)}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Surface>
        </div>
      )}
    </div>
  )
}
