import { Camera } from 'lucide-react'
import { useCallback, useState } from 'react'

import type {
  ReleaseCheckBoard,
  ReleaseCheckFindingView,
  ReleaseCheckJourneyView,
  ReleaseCheckRoundView,
} from '../../shared/panel'
import { ReleaseCheckDetail, type ReleaseCheckItem } from '../components/ReleaseCheckDetail'
import { LANE_WIDTH, LaneSheet } from '../components/ui/Lane'
import { PageHeader, Quiet, Surface, TONE_DOT, type Tone } from '../components/ui/Surface'
import { useCopy } from '../lib/copy'
import type { Copy } from '../lib/copy/en'
import { ago } from '../lib/format'
import { useResource } from '../lib/live'
import { useWidth } from '../lib/media'

/** The lanes of a round, in the order a journey and then a finding go through them. */
const RELEASE_CHECK_LANES = [
  'planned',
  'running',
  'passed',
  'failed',
  'findings',
  'issues',
] as const
type ReleaseCheckLane = (typeof RELEASE_CHECK_LANES)[number]

const LANE_TONE: Record<ReleaseCheckLane, Tone> = {
  planned: 'neutral',
  running: 'primary',
  passed: 'success',
  failed: 'destructive',
  findings: 'warning',
  issues: 'info',
}

/** A journey nobody saw end did not pass, so it sits with the failed ones, told apart by its own words. */
const JOURNEY_LANE: Record<ReleaseCheckJourneyView['state'], ReleaseCheckLane> = {
  planned: 'planned',
  running: 'running',
  passed: 'passed',
  failed: 'failed',
  unknown: 'failed',
}

const JOURNEY_TONE: Record<ReleaseCheckJourneyView['state'], Tone> = {
  planned: 'neutral',
  running: 'primary',
  passed: 'success',
  failed: 'destructive',
  unknown: 'warning',
}

/** A finding waits in `findings` until a second agent repeated it; what was reproduced moves on to `issues`. */
const FINDING_LANE: Record<ReleaseCheckFindingView['state'], ReleaseCheckLane> = {
  found: 'findings',
  not_reproduced: 'findings',
  reproduced: 'findings',
  held: 'issues',
  filed: 'issues',
  duplicate: 'issues',
  verified: 'issues',
  reopened: 'issues',
}

const SEVERITY_TONE: Record<ReleaseCheckFindingView['severity'], Tone> = {
  blocker: 'destructive',
  high: 'destructive',
  medium: 'warning',
  low: 'neutral',
}

/** `refusal` says why a held finding was not filed: the policy and the reason of the trust layer's guard (#2019). */
type Placed = ReleaseCheckItem & {
  lane: ReleaseCheckLane
  refusal?: { label: string; text: string }
}

/**
 * The numbered steps an agent wrote as one text, one per entry, without the numbers the list gives again. An agent
 * writes them one per line or all on one line, so a number that starts a step splits too.
 */
const stepsOf = (text: string): string[] =>
  text
    .split(/\n|\s+(?=\d+[.)]\s)/)
    .map((line) => line.replace(/^\s*\d+[.)]\s*/, '').trim())
    .filter((line) => line !== '')

/** Every card of a round: its journeys in the order they were planned, then its findings as they were seen. */
function itemsOf(
  round: ReleaseCheckRoundView,
  repository: string,
  c: Copy['releaseCheck'],
): Placed[] {
  return [
    ...round.journeys.map((j): Placed => ({
      key: `journey:${j.journey}`,
      lane: JOURNEY_LANE[j.state],
      tone: JOURNEY_TONE[j.state],
      line: `${c.journey}: ${c.journeyStates[j.state]}`,
      title: j.title,
      steps: j.steps,
      expected: { label: c.mustSee, text: j.oracle },
      seen: j.observed,
      evidence: j.evidence,
      pending: j.state === 'planned' || j.state === 'running' ? c.notRunYet : undefined,
    })),
    ...round.findings.map((f): Placed => ({
      key: `finding:${f.id}`,
      lane: FINDING_LANE[f.state],
      tone: SEVERITY_TONE[f.severity],
      line: `${c.findingStates[f.state]}, ${c.severities[f.severity]}, ${f.source}`,
      title: f.title,
      steps: stepsOf(f.steps),
      expected: { label: c.expected, text: f.expected },
      seen: f.actual,
      evidence: f.evidence,
      refusal: f.refusal
        ? { label: c.refused(f.refusal.policy), text: f.refusal.reason }
        : undefined,
      issue: f.issueNumber
        ? {
            label: c.issue(f.issueNumber),
            href: `https://github.com/${repository}/issues/${f.issueNumber}`,
          }
        : undefined,
    })),
  ]
}

/** One labelled paragraph of a card, cut to three lines: the details hold all of it. */
function Said({ label, text }: { label: string; text: string }) {
  return (
    <span className="line-clamp-3 whitespace-pre-line text-xs leading-snug text-muted-foreground">
      <span className="font-medium text-foreground/80">{label}:</span> {text}
    </span>
  )
}

/** A card of the board: the line that places it, its title, what was expected and seen, and how much evidence it has. */
function Card({ item, current, onOpen }: { item: Placed; current: boolean; onOpen: () => void }) {
  const { t } = useCopy()
  const c = t.releaseCheck
  const shots = item.evidence.filter((piece) => piece.shotId !== null).length
  return (
    <button
      type="button"
      aria-pressed={current}
      onClick={onOpen}
      className={`flex min-h-[124px] w-full flex-col gap-1 rounded-lg border px-3 py-2.5 text-left hover:border-muted-foreground/40 focus-visible:outline-2 focus-visible:outline-ring ${current ? 'border-primary/60 bg-muted/40' : 'border-border bg-background'}`}
    >
      <span className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE_DOT[item.tone]}`} />
        <span className="min-w-0 flex-1 truncate">{item.line}</span>
      </span>
      <span
        title={item.title}
        className="line-clamp-3 text-sm font-medium leading-snug text-foreground"
      >
        {item.title}
      </span>
      <Said label={item.expected.label} text={item.expected.text} />
      {item.seen ? <Said label={c.seen} text={item.seen} /> : null}
      {item.refusal ? <Said label={item.refusal.label} text={item.refusal.text} /> : null}
      <span className="mt-auto flex items-center gap-1.5 pt-1 font-mono text-[11px] text-muted-foreground">
        <Camera aria-hidden className="size-3.5" />
        {c.evidenceCount(item.evidence.length, shots)}
      </span>
    </button>
  )
}

/** The release check board: each round of use of a release on staging, its journeys and what it found. */
export default function ReleaseCheckPage() {
  const { t } = useCopy()
  const c = t.releaseCheck
  const board = useResource<ReleaseCheckBoard>('/api/panel/release-check', { stream: false })
  const [picked, setPicked] = useState<number>()
  const [opened, setOpened] = useState<string>()
  // On a phone the lanes are stacked and the page scrolls as any list does.
  const fill = useWidth() !== 'compact'
  const rounds = board.data?.rounds
  const round = rounds?.find((r) => r.id === picked) ?? rounds?.[0]
  const items = round && board.data ? itemsOf(round, board.data.repository, c) : []
  const open = items.find((item) => item.key === opened)
  const close = useCallback(() => setOpened(undefined), [])
  const why = board.data
    ? board.data.mode === 'off'
      ? c.off
      : board.data.staging
        ? undefined
        : c.noStaging
    : undefined
  const ended = round?.journeys.filter((j) => j.state !== 'planned' && j.state !== 'running').length

  return (
    <div className={fill ? 'flex h-[calc(100vh-8.75rem)] min-w-0 flex-col' : undefined}>
      <PageHeader
        title={c.heading}
        lede={
          round
            ? c.summary({
                tag: round.tag,
                mode: c.modes[round.mode],
                state: c.roundStates[round.state],
                started: ago(round.startedAt, Date.now(), t.time),
                ended: ended ?? 0,
                journeys: round.journeys.length,
                findings: round.findings.length,
              })
            : c.intro
        }
        actions={
          rounds && rounds.length > 1 ? (
            <div
              role="group"
              aria-label={c.rounds}
              className="flex max-w-full overflow-x-auto rounded-md border border-border"
            >
              {rounds.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={r.id === round?.id}
                  onClick={() => {
                    setPicked(r.id)
                    close()
                  }}
                  className={`h-8 shrink-0 px-2.5 font-mono text-xs tabular-nums ${r.id === round?.id ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {r.tag}
                </button>
              ))}
            </div>
          ) : null
        }
      />
      {board.error ? <p className="mb-3 text-sm text-destructive">{board.error}</p> : null}
      {why ? <p className="mb-3 text-sm text-muted-foreground">{why}</p> : null}
      {round?.reason ? (
        <p className="mb-3 text-sm text-muted-foreground">{c.unrun(round.reason)}</p>
      ) : null}
      {round?.skippedTags.length ? (
        <p title={round.skippedTags.join(', ')} className="mb-3 text-sm text-muted-foreground">
          {c.skipped(round.skippedTags)}
        </p>
      ) : null}
      {round ? (
        <div className={fill ? 'flex min-h-0 flex-1 gap-3 pb-2' : undefined}>
          <div
            role="group"
            aria-label={c.boardOf(round.tag)}
            className={fill ? 'min-h-0 min-w-0 flex-1 overflow-x-auto' : 'pb-2'}
          >
            <div
              className={`grid gap-2.5 ${fill ? 'h-full grid-rows-[minmax(0,1fr)]' : ''}`}
              style={
                fill
                  ? { gridTemplateColumns: `repeat(${RELEASE_CHECK_LANES.length}, ${LANE_WIDTH})` }
                  : undefined
              }
            >
              {RELEASE_CHECK_LANES.map((lane, at) => {
                const inLane = items.filter((item) => item.lane === lane)
                return (
                  <LaneSheet
                    key={lane}
                    title={c.lanes[lane]}
                    about={c.laneAbout[lane]}
                    tone={LANE_TONE[lane]}
                    count={inLane.length}
                    step={at + 1}
                    empty={t.board.nothingHere}
                    fill={fill}
                  >
                    {inLane.map((item) => (
                      <li key={item.key}>
                        <Card
                          item={item}
                          current={item.key === open?.key}
                          onOpen={() => setOpened(item.key)}
                        />
                      </li>
                    ))}
                  </LaneSheet>
                )
              })}
            </div>
          </div>
          {open ? <ReleaseCheckDetail item={open} onClose={close} /> : null}
        </div>
      ) : (
        <Surface>
          <Quiet>{rounds ? c.empty : t.layout.loading}</Quiet>
        </Surface>
      )}
    </div>
  )
}
