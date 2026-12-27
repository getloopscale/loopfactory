import { Dialog } from '@getloopscale/ui'
import type { ReactNode } from 'react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type { ReleaseCheckEvidenceView } from '../../shared/panel'
import { useCopy } from '../lib/copy'
import { TONE_DOT, type Tone } from './ui/Surface'

/** What the details of one card of the release check board show: a journey or a finding, with its evidence. */
export type ReleaseCheckItem = {
  /** Unique on the board: `journey:<key>` or `finding:<id>`. */
  key: string
  tone: Tone
  /** The line that places it: what it is, its state and where it came from. */
  line: string
  title: string
  /** The steps, one per entry. */
  steps: string[]
  /** What should be seen, under the label the item uses for it. */
  expected: { label: string; text: string }
  /** What was seen; null while nobody saw anything. */
  seen: string | null
  evidence: ReleaseCheckEvidenceView[]
  /** Said in place of the evidence when the item could not have any yet. */
  pending?: string
  issue?: { label: string; href: string }
}

function Block({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="border-t border-border px-4 py-3">
      <h3 className="mb-1.5 text-xs font-semibold text-foreground">
        {title}
        {count === undefined ? null : (
          <span className="ml-1.5 font-mono font-normal tabular-nums text-muted-foreground">
            {count}
          </span>
        )}
      </h3>
      {children}
    </section>
  )
}

const PROSE = 'whitespace-pre-line text-sm leading-snug text-foreground/90'

/** One piece of evidence: who kept it, what was done and seen, the page, and the screenshot at full width. */
function Piece({ piece, at }: { piece: ReleaseCheckEvidenceView; at: number }) {
  const { t } = useCopy()
  const c = t.releaseCheck
  const src = piece.shotId === null ? undefined : `/api/panel/release-check/shots/${piece.shotId}`
  return (
    <li className="rounded-lg border border-border bg-background p-3">
      <p className="mb-1 flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
        <span className="tabular-nums">{at + 1}</span>
        <span className="min-w-0 truncate">
          <MetaLine items={[piece.kind === 'second_pass' ? c.secondPass : c.firstPass, piece.by]} />
        </span>
      </p>
      {piece.did ? (
        <p className={PROSE}>
          <span className="font-medium">{c.did}:</span> {piece.did}
        </p>
      ) : null}
      <p className={PROSE}>
        <span className="font-medium">{c.seen}:</span> {piece.saw}
      </p>
      {piece.url ? (
        <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
          {c.page}: {piece.url}
        </p>
      ) : null}
      {src ? (
        <a
          href={src}
          target="_blank"
          rel="noreferrer"
          title={c.openShot}
          className="mt-2 block overflow-hidden rounded-md border border-border hover:border-muted-foreground/60"
        >
          <img src={src} alt={c.shotOf(piece.saw)} loading="lazy" className="block w-full" />
        </a>
      ) : null}
    </li>
  )
}

/**
 * The details of one card, in a dialog over the board: on the left its steps, what had to be seen and what was
 * seen, and on the right every piece of evidence with its screenshot. Each side scrolls by itself.
 */
export function ReleaseCheckDetail({
  item,
  onClose,
}: {
  item: ReleaseCheckItem
  onClose: () => void
}) {
  const { t } = useCopy()
  const c = t.releaseCheck
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Dialog.Content
        closeLabel={c.close}
        className="flex max-h-[90vh] w-[min(96vw,1180px)] max-w-none flex-col"
      >
        <Dialog.Header>
          <p className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
            <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE_DOT[item.tone]}`} />
            <span className="min-w-0 truncate">{item.line}</span>
          </p>
          <Dialog.Title>{item.title}</Dialog.Title>
          <Dialog.Description className="sr-only">{c.detailsOf(item.title)}</Dialog.Description>
          {item.issue ? (
            <a
              href={item.issue.href}
              target="_blank"
              rel="noreferrer"
              className="inline-block font-mono text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              {item.issue.label}
            </a>
          ) : null}
        </Dialog.Header>
        <Dialog.Body className="grid min-h-0 flex-1 gap-0 overflow-hidden p-0 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="min-h-0 overflow-y-auto md:border-r md:border-border">
            {item.steps.length > 0 ? (
              <Block title={c.steps}>
                <ol className="list-decimal space-y-1 pl-5 text-sm leading-snug text-foreground/90">
                  {item.steps.map((step, at) => (
                    <li key={at}>{step}</li>
                  ))}
                </ol>
              </Block>
            ) : null}
            <Block title={item.expected.label}>
              <p className={PROSE}>{item.expected.text}</p>
            </Block>
            {item.seen ? (
              <Block title={c.seen}>
                <p className={PROSE}>{item.seen}</p>
              </Block>
            ) : null}
          </div>
          <div className="min-h-0 overflow-y-auto">
            <Block title={c.evidence} count={item.evidence.length}>
              {item.evidence.length === 0 ? (
                <p className="text-sm text-muted-foreground">{item.pending ?? c.noEvidence}</p>
              ) : (
                <ol aria-label={c.evidence} className="flex flex-col gap-2">
                  {item.evidence.map((piece, at) => (
                    <Piece key={at} piece={piece} at={at} />
                  ))}
                </ol>
              )}
            </Block>
          </div>
        </Dialog.Body>
      </Dialog.Content>
    </Dialog>
  )
}
