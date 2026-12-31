import { Fragment, useState, type ReactNode } from 'react'

import { useWidth } from '../../lib/media'

import { LANE_WIDTH } from './Lane'

/** One lane of a board, as the board lays it out: its key, its name and count for the tabs, and the lane itself. */
export type BoardLane = {
  id: string
  title: string
  count: number
  /** The lane, usually a `LaneSheet`; it receives whether it keeps the board's height. */
  render: (fill: boolean) => ReactNode
}

/**
 * Every board of the panel: its lanes side by side, always, with cards in them or not, each the same width. With
 * `fill` the board takes the height its page leaves and each lane scrolls by itself, so the page does not. It scrolls
 * sideways inside its own frame when the screen is narrower than the lanes need. On a phone it is one lane at a time
 * under tabs.
 */
export function LaneBoard({
  lanes,
  label,
  fill = false,
  initial,
}: {
  lanes: BoardLane[]
  /** What the tabs are called on a phone. */
  label: string
  fill?: boolean
  /** The lane a phone opens on; the first by default. */
  initial?: string
}) {
  const compact = useWidth() === 'compact'
  const [picked, pick] = useState(initial ?? lanes[0]?.id)
  if (compact) {
    const lane = lanes.find((l) => l.id === picked) ?? lanes[0]
    return (
      <div>
        <div
          role="tablist"
          aria-label={label}
          className="-mx-4 mb-3 flex gap-1 overflow-x-auto px-4"
        >
          {lanes.map((l) => (
            <button
              key={l.id}
              type="button"
              role="tab"
              aria-selected={l.id === lane?.id}
              onClick={() => pick(l.id)}
              className={`shrink-0 rounded-full px-3 text-sm ${l.id === lane?.id ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'}`}
            >
              {l.title} <span className="tabular-nums">{l.count}</span>
            </button>
          ))}
        </div>
        {lane ? lane.render(false) : null}
      </div>
    )
  }
  return (
    <div
      className={
        fill
          ? 'min-h-0 flex-1 overflow-x-auto pb-2'
          : 'max-h-[calc(100vh-170px)] overflow-auto pb-2'
      }
    >
      {/* The lanes are as tall as the tallest: a title sticks only inside its own lane, so a short one would let it go. */}
      <div
        className={`grid gap-2.5 ${fill ? 'h-full grid-rows-[minmax(0,1fr)]' : ''}`}
        style={{ gridTemplateColumns: `repeat(${lanes.length}, ${LANE_WIDTH})` }}
      >
        {lanes.map((l) => (
          <Fragment key={l.id}>{l.render(fill)}</Fragment>
        ))}
      </div>
    </div>
  )
}
