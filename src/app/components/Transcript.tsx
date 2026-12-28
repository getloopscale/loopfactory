import { ToolCallCard } from 'loopzero-ui'
import { useEffect, useState } from 'react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type { TranscriptEvent, TranscriptPage } from '../../shared/panel'
import { PERSONAS } from '../../shared/personas'
import { get } from '../lib/api'
import { useCopy } from '../lib/copy'
import { ago } from '../lib/format'
import { onStreamOpen, subscribe } from '../lib/live'
import { mergeSteps, transcriptRows, type TranscriptRow } from '../lib/transcript'

import { Quiet } from './ui/Surface'

/**
 * Every step of a task's agents: the stored ones a page at a time, and the new ones from the page's one
 * event stream as they happen. The stream is listened to before the first page is asked for, and each
 * step it brings is merged as it comes, so a step written between the two is not lost. Each time the
 * stream connects again, the steps written while it was down are read from where the last read ended.
 */
export function useTranscript(taskId: number) {
  const [events, setEvents] = useState<TranscriptEvent[]>([])
  const [error, setError] = useState<string>()

  useEffect(() => {
    let alive = true
    // Advanced only by pages read: a step from the stream may be ahead of steps that were missed.
    let cursor = 0
    let busy = false
    let again = false
    setEvents([])
    setError(undefined)

    const readFrom = async (from: number) => {
      let found: TranscriptEvent[] = []
      let after = from
      for (;;) {
        const page = await get<TranscriptPage>(
          `/api/panel/tasks/${taskId}/transcript?after=${after}`,
        )
        found = mergeSteps(found, page.events)
        const last = page.events.at(-1)
        if (last) after = last.seq
        if (!page.more || !last) return { found, after }
      }
    }

    const catchUp = async () => {
      if (busy) {
        again = true
        return
      }
      busy = true
      try {
        do {
          again = false
          const { found, after } = await readFrom(cursor)
          if (!alive) return
          cursor = after
          setEvents((known) => mergeSteps(known, found))
          setError(undefined)
        } while (again && alive)
      } catch (e: unknown) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      } finally {
        busy = false
      }
    }

    const unsubscribe = subscribe((e) => {
      if (!alive || e.type !== 'agent' || e.taskId !== taskId) return
      setEvents((known) => mergeSteps(known, [e.event]))
    })
    const unopen = onStreamOpen(() => void catchUp())
    void catchUp()
    return () => {
      alive = false
      unsubscribe()
      unopen()
    }
  }, [taskId])

  return { events, error }
}

/** One step of an agent: a text, a tool call with what came back, or a note. */
export function StepRow({ row }: { row: TranscriptRow }) {
  const { t } = useCopy()
  return row.type === 'tool' ? (
    <ToolCallCard
      tool={row.tool}
      target={row.target}
      status={row.status}
      timestamp={ago(row.at, Date.now(), t.time)}
      output={
        row.output ? (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap">{row.output}</pre>
        ) : undefined
      }
    />
  ) : row.type === 'say' ? (
    <p className="whitespace-pre-wrap">
      <span className="mr-2 text-xs font-medium text-muted-foreground">
        <MetaLine items={[t.transcript[row.role], PERSONAS[row.role].name]} />
      </span>
      {row.text}
    </p>
  ) : (
    <p className={row.failed ? 'text-destructive' : 'text-xs text-muted-foreground'}>{row.text}</p>
  )
}

/** The steps as rows of the block that holds them, so the block gives the border and the heading. */
export function Transcript({ taskId, live }: { taskId: number; live: boolean }) {
  const { events, error } = useTranscript(taskId)
  const { t } = useCopy()
  if (error) return <p className="px-4 py-3 text-sm text-destructive">{error}</p>
  if (events.length === 0) {
    return <Quiet>{live ? t.transcript.waitingFirst : t.transcript.none}</Quiet>
  }
  return (
    <ol className="divide-y divide-border">
      {transcriptRows(events, live).map((row) => (
        <li key={row.seq} className="px-4 py-2.5 text-sm">
          <StepRow row={row} />
        </li>
      ))}
    </ol>
  )
}
