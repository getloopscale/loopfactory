import type { ReactNode } from 'react'

import { TONE_DOT, type Tone } from './Surface'

/**
 * Every lane of a board is the same width, full or empty, and they share the room equally, so a board looks the
 * same however many cards there are. None goes below this: under it the board scrolls instead.
 */
export const LANE_WIDTH = 'minmax(188px, 1fr)'

/**
 * One lane of a board as a sheet: a heading strip with its dot, name and count, a line that says what the lane
 * holds, and its cards under it. The sheet does not clip, so the strip can stay at the top of the board's frame
 * while the cards scroll.
 */
export function LaneSheet({
  title,
  about,
  tone,
  count,
  step = 0,
  aside,
  empty,
  more,
  fill = false,
  children,
}: {
  title: string
  /** What the lane holds, in one line under its name. */
  about: string
  tone: Tone
  count: number
  /** Where the lane is in the flow, from 1; a lane beside the flow has none. */
  step?: number
  /** What goes beside the name, cut to fit. */
  aside?: ReactNode
  /** What an empty lane says. */
  empty: string
  /** A control under the cards that brings more of them (older ones, say); it shows in an empty lane too. */
  more?: ReactNode
  /** The lane keeps the height of the board and its cards scroll under its title. */
  fill?: boolean
  /** The cards, each an `li`. */
  children: ReactNode
}) {
  return (
    <section
      aria-label={title}
      aria-description={about}
      className={`min-w-0 rounded-xl border border-border bg-card ${fill ? 'flex min-h-0 flex-col overflow-hidden' : ''}`}
    >
      <h2 className="sticky top-0 z-10 rounded-t-xl border-b border-border bg-card text-sm font-semibold text-foreground">
        <span className="block rounded-t-xl bg-muted/40 px-3 py-2">
          <span className="flex items-center gap-2">
            <span aria-hidden className={`size-2.5 shrink-0 rounded-full ${TONE_DOT[tone]}`} />
            <span className="shrink-0">
              {title}{' '}
              <span className="font-mono text-xs font-normal tabular-nums text-muted-foreground">
                {count}
              </span>
            </span>
            {aside}
          </span>
          <span className="mt-0.5 block truncate pl-[18px] text-[11px] font-normal text-muted-foreground">
            {step > 0 ? <span className="mr-1 font-mono tabular-nums">{step}</span> : null}
            {about}
          </span>
        </span>
      </h2>
      {count === 0 ? (
        <>
          <p className="px-3 py-3 text-xs text-muted-foreground">{empty}</p>
          {more ? <div className="px-2 pb-2">{more}</div> : null}
        </>
      ) : (
        <ul className={`flex flex-col gap-2 p-2 ${fill ? 'min-h-0 flex-1 overflow-y-auto' : ''}`}>
          {children}
          {more ? <li className="px-1 py-1">{more}</li> : null}
        </ul>
      )}
    </section>
  )
}
