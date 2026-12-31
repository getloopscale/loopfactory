import { Activity, Gauge, ShieldCheck, Timer } from 'lucide-react'

import type { MetricsReport, PulseReport } from '../../shared/panel'
import { useCopy } from '../lib/copy'
import { useResource } from '../lib/live'
import { pulseGroups, type PulseGroups, type PulseTile } from '../lib/pulse'

import { MetricStrip } from './ui/MetricStrip'
import { Stats, SurfaceHeading } from './ui/Surface'

const GROUPS = ['speed', 'efficiency', 'quality'] as const
const GROUP_ICON = { speed: Timer, efficiency: Gauge, quality: ShieldCheck }

function Note({ tile }: { tile: PulseTile }) {
  const { t } = useCopy()
  if (!tile.note) return null
  return (
    <span
      className={tile.note === 'out' ? 'font-medium text-destructive' : 'text-muted-foreground'}
    >
      {t.pulse[tile.note]}
    </span>
  )
}

/** Open: every number of each group side by side, with whether a daily one left its range. */
function Details({ groups }: { groups: PulseGroups }) {
  const { t } = useCopy()
  return (
    <>
      {GROUPS.map((g) => (
        <div
          key={g}
          role="group"
          aria-label={t.pulse.groups[g]}
          className="border-b border-border last:border-b-0"
        >
          <SurfaceHeading inner as="h3" title={t.pulse.groups[g]} icon={GROUP_ICON[g]} />
          <Stats
            items={groups[g].map((tile) => ({
              label: t.pulse.labels[tile.key],
              value: (
                <span data-pulse={tile.key} title={tile.day ? t.pulse.day(tile.day) : undefined}>
                  {tile.value}
                  {tile.note ? (
                    <span className="ml-2 font-sans text-xs font-normal">
                      <Note tile={tile} />
                    </span>
                  ) : null}
                </span>
              ),
            }))}
          />
        </div>
      ))}
    </>
  )
}

/**
 * The factory's speed, efficiency and quality at the top of the board. Speed is live; efficiency and quality
 * are the latest day of the daily indicators. Closed it is one line; whether it is open is remembered.
 */
export function Pulse() {
  const { t } = useCopy()
  const pulse = useResource<PulseReport>('/api/panel/pulse', { stream: false, everyMs: 60_000 })
  const metrics = useResource<MetricsReport>('/api/panel/metrics', {
    stream: false,
    everyMs: 300_000,
  })
  if (!pulse.data) return null
  const groups = pulseGroups(pulse.data, metrics.data?.rows ?? [])
  return (
    <MetricStrip
      label={t.pulse.region}
      icon={Activity}
      storageKey="loopfactory.pulse.open"
      show={t.pulse.show}
      hide={t.pulse.hide}
      groups={GROUPS.map((g) => ({
        key: g,
        title: t.pulse.groups[g],
        // Closed: the first two numbers of each group.
        figures: groups[g].slice(0, 2).map((tile) => ({
          key: tile.key,
          value: tile.value,
          label: t.pulse.labels[tile.key],
          out: tile.note === 'out',
        })),
      }))}
      details={<Details groups={groups} />}
    />
  )
}
