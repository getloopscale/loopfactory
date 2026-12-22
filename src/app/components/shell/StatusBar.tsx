import { Link } from 'react-router'

import type { PulseReport, SetupReport } from '../../../shared/panel'
import { useCopy } from '../../lib/copy'
import type { Resource } from '../../lib/live'

/**
 * Whether the factory can take work, as Setup says: `unknown` while its report is loading, or when the last
 * read failed or nobody is signed in, since a report kept from before may no longer hold.
 */
export type Readiness = 'ready' | 'not_ready' | 'unknown'

export function readiness(report: Resource<SetupReport>): Readiness {
  if (report.error || report.signedOut || !report.data) return 'unknown'
  return report.data.ready ? 'ready' : 'not_ready'
}

const cell =
  'flex h-full items-center gap-1.5 px-2.5 transition-colors hover:bg-muted/60 hover:text-foreground'

function Dot({ tone }: { tone: string }) {
  return <span aria-hidden className={`size-1.5 rounded-full ${tone}`} />
}

function healthTone(wrong: number, setup: Readiness) {
  if (wrong > 0) return 'bg-warning'
  return setup === 'ready' ? 'bg-success' : 'bg-muted-foreground/50'
}

/**
 * The strip under every page: what the factory does this minute and what waits for the owner, each a way to
 * the page that says more. It repeats nothing the page shows; it is what stays in sight on any page.
 * The factory reads as healthy only when Setup says it is ready: a setup that is missing links to Setup.
 */
export function StatusBar({
  pulse,
  waiting,
  wrong,
  setup,
}: {
  pulse?: PulseReport
  waiting: number
  wrong: number
  setup: Readiness
}) {
  const { t } = useCopy()
  return (
    <footer
      aria-label={t.statusBar.label}
      className="flex h-7 shrink-0 items-stretch border-t border-border bg-card font-mono text-[11px] tabular-nums text-muted-foreground"
    >
      {pulse ? (
        <Link to="/cockpit" className={cell}>
          <Dot tone={pulse.working > 0 ? 'bg-success' : 'bg-muted-foreground/50'} />
          {t.topBar.working(pulse.working)}
          <span aria-hidden>·</span>
          {t.topBar.queued(pulse.queued)}
        </Link>
      ) : null}
      <Link to="/inbox" className={cell}>
        <Dot tone={waiting > 0 ? 'bg-info' : 'bg-muted-foreground/50'} />
        {t.statusBar.waiting(waiting)}
      </Link>
      {setup === 'not_ready' ? (
        <Link to="/setup" className={`${cell} ml-auto`}>
          <Dot tone="bg-destructive" />
          {t.statusBar.setupMissing}
        </Link>
      ) : null}
      {wrong > 0 || setup !== 'not_ready' ? (
        <Link to="/health" className={`${cell} ${setup === 'not_ready' ? '' : 'ml-auto'}`}>
          <Dot tone={healthTone(wrong, setup)} />
          {wrong > 0
            ? t.statusBar.wrong(wrong)
            : setup === 'ready'
              ? t.statusBar.healthy
              : t.statusBar.setupUnknown}
        </Link>
      ) : null}
    </footer>
  )
}
