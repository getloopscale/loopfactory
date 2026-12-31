import { Button } from '@getloopscale/ui'
import type { LucideIcon } from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { Surface } from './Surface'

/** A number of the closed strip, with what it counts and whether it is out of its range. */
export type StripFigure = { key: string; value: ReactNode; label: string; out?: boolean }

/** A named group of figures on the closed strip. */
export type StripGroup = { key: string; title?: string; figures: StripFigure[] }

function readOpen(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeOpen(key: string, open: boolean) {
  try {
    window.localStorage.setItem(key, open ? '1' : '0')
  } catch {
    // A browser that keeps nothing opens the strip closed on the next visit; this one still works.
  }
}

/**
 * The measures at the top of a page, the same on every page: closed, one line of the main figures; open, a sheet
 * with all of them. Whether it is open is remembered under `storageKey`. `action` (a period, say) shows in both.
 */
export function MetricStrip({
  label,
  icon: Icon,
  groups,
  details,
  action,
  show,
  hide,
  storageKey,
  pending,
  caption,
}: {
  label: string
  icon: LucideIcon
  groups: StripGroup[]
  details: ReactNode
  action?: ReactNode
  show: string
  hide: string
  storageKey: string
  /** Shown in place of the figures, open or closed, while they are being read again (a new period, say). */
  pending?: ReactNode
  /** A short line beside the title of the open sheet, such as how many items it counts. */
  caption?: string
}) {
  const [open, setOpen] = useState(() => readOpen(storageKey))
  const toggle = () => {
    writeOpen(storageKey, !open)
    setOpen(!open)
  }
  // A group, not a region: a board's lanes are the only regions of its page.
  return (
    <div role="group" aria-label={label} className="mb-3 shrink-0">
      {open ? (
        <Surface
          title={
            <>
              {label}
              {caption ? (
                <span className="font-normal text-muted-foreground"> · {caption}</span>
              ) : null}
            </>
          }
          icon={Icon}
          action={
            <span className="flex items-center gap-2">
              {action}
              <Button size="sm" variant="secondary" aria-expanded={open} onClick={toggle}>
                {hide}
              </Button>
            </span>
          }
        >
          {pending ?? details}
        </Surface>
      ) : (
        <div className="flex items-center gap-1 rounded-xl border border-border bg-card pr-1.5">
          <Icon aria-hidden className="ml-4 size-4 shrink-0 stroke-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-wrap gap-x-6 gap-y-1 px-3 py-2 text-xs">
            {pending ?? null}
            {pending
              ? null
              : groups.map((group) => (
                  <div key={group.key} className="flex min-w-0 items-baseline gap-2">
                    {group.title ? (
                      <span className="font-semibold text-foreground">{group.title}</span>
                    ) : null}
                    {group.figures.map((figure) => (
                      <span key={figure.key} className="text-muted-foreground" title={figure.label}>
                        {figure.out ? (
                          <span
                            aria-hidden
                            className="mr-1 inline-block size-2 rounded-full bg-destructive"
                          />
                        ) : null}
                        <span className="font-mono font-semibold tabular-nums text-foreground">
                          {figure.value}
                        </span>{' '}
                        {figure.label}
                      </span>
                    ))}
                  </div>
                ))}
          </div>
          {action}
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
            {show}
          </Button>
        </div>
      )}
    </div>
  )
}
