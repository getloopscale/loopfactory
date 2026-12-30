import { Table } from '@getloopscale/ui'
import { Activity, TriangleAlert } from 'lucide-react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type { MetricBand, MetricRow, MetricsReport } from '../../shared/panel'
import { useCopy } from '../lib/copy'
import { metricValue } from '../lib/format'
import { useResource } from '../lib/live'

import { Quiet, READABLE, Row, RowIcon, Rows, Surface } from './ui/Surface'

const BAND: Record<MetricBand, string> = {
  no_baseline: 'text-muted-foreground',
  in_band: 'text-foreground',
  log: 'text-foreground',
  show: 'font-medium text-foreground',
  act: 'text-destructive',
}

/**
 * A column of short values: on one line, so the table keeps its four columns in a half-width pane and only the
 * indicator's name wraps.
 */
const NOWRAP = 'whitespace-nowrap'

function baseline(row: MetricRow): string {
  if (row.mean === null || row.sd === null) return '—'
  return `${metricValue(row.mean, row.unit)} ± ${metricValue(row.sd, row.unit)}`
}

/** The factory's own indicators, each latest day against its control band, and the signals worth a look. */
export function MetricsSection() {
  const { t } = useCopy()
  const where = (repository: string) =>
    repository === '*' ? t.metrics.allRepositories : repository
  // The server names an indicator in English; the panel names it in its own language, by the indicator's id.
  const name = (metric: string, label: string) => t.metrics.labels[metric] ?? label
  const metrics = useResource<MetricsReport>('/api/panel/metrics', {
    stream: false,
    everyMs: 60_000,
  })
  const data = metrics.data
  return (
    <Surface title={t.metrics.heading} icon={Activity}>
      {metrics.error ? <p className="px-4 py-3 text-sm text-destructive">{metrics.error}</p> : null}
      {!data ? null : data.rows.length === 0 ? (
        <Quiet>{t.metrics.empty}</Quiet>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.HeaderCell>{t.metrics.indicator}</Table.HeaderCell>
                <Table.HeaderCell align="right" className={NOWRAP}>
                  {t.metrics.value}
                </Table.HeaderCell>
                <Table.HeaderCell align="right" className={NOWRAP}>
                  {t.metrics.baseline}
                </Table.HeaderCell>
                <Table.HeaderCell className={NOWRAP}>{t.metrics.band}</Table.HeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {data.rows.map((r) => (
                <Table.Row key={`${r.metric}-${r.repository}`}>
                  <Table.Cell>
                    <span className="block font-medium">{name(r.metric, r.label)}</span>
                    <MetaLine
                      className="font-mono text-[11px] text-muted-foreground"
                      items={[where(r.repository), r.day]}
                    />
                  </Table.Cell>
                  <Table.Cell align="right" numeric className={NOWRAP}>
                    {metricValue(r.value, r.unit)}
                    <span className="text-xs text-muted-foreground"> ({r.samples})</span>
                  </Table.Cell>
                  <Table.Cell align="right" numeric className={NOWRAP}>
                    {baseline(r)}
                  </Table.Cell>
                  <Table.Cell className={`${NOWRAP} ${BAND[r.band]}`}>
                    {t.metrics.bands[r.band]}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
      )}
      {data?.conflictSessions ? (
        <p
          className={`border-t border-border px-4 py-3 text-sm ${READABLE}`}
          data-metric="conflict_sessions"
        >
          {t.metrics.conflictSessions(
            data.conflictSessions.last14Days,
            data.conflictSessions.previous14Days,
          )}
        </p>
      ) : null}
      {data && data.signals.length > 0 ? (
        <div className="border-t border-border">
          <Rows>
            {data.signals.map((s) => (
              <Row
                key={`${s.metric}-${s.repository}-${s.day}-${s.rule}`}
                lead={<RowIcon icon={TriangleAlert} tone={s.error ? 'destructive' : 'warning'} />}
                trail={
                  s.issueUrl ? (
                    <a href={s.issueUrl} className="text-foreground underline underline-offset-2">
                      {t.metrics.issue}
                    </a>
                  ) : undefined
                }
              >
                <span className="block text-sm">
                  <span className="font-medium">{name(s.metric, s.label)}</span>
                  {t.metrics.brokeIn}
                  {where(s.repository)}
                  {t.metrics.broke}
                  <code>{s.rule}</code>
                  {t.metrics.on}
                  {s.day}
                  {s.error ? (
                    <span className="text-destructive">{t.metrics.notOpened(s.error)}</span>
                  ) : null}
                </span>
              </Row>
            ))}
          </Rows>
        </div>
      ) : null}
    </Surface>
  )
}
