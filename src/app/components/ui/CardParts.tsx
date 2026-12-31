import type { ReactNode } from 'react'

import { TONE_DOT, type Tone } from './Surface'

/** The size of a button inside a card: smaller than a page's, so a card reads as one thing and not a form. */
export const CARD_BUTTON = 'h-7 px-2.5 text-xs'

/** The size of a select inside a card. */
export const CARD_SELECT = 'w-auto [&_select]:h-7 [&_select]:py-0 [&_select]:text-xs'

/** One status line of a card: a coloured dot and a short sentence, the way every board card states a fact. */
export function CardFact({
  tone = 'neutral',
  children,
  strong = false,
}: {
  tone?: Tone
  children: ReactNode
  /** Said in the card's main colour, for a fact that asks for something. */
  strong?: boolean
}) {
  return (
    <p
      className={`flex items-baseline gap-1.5 text-xs ${strong ? 'text-foreground' : 'text-muted-foreground'}`}
    >
      <span
        aria-hidden
        className={`size-1.5 shrink-0 translate-y-[-1px] rounded-full ${TONE_DOT[tone]}`}
      />
      <span className="min-w-0">{children}</span>
    </p>
  )
}
