import { describe, expect, it } from 'vitest'

import type { Database } from '../db'
import { enforcementEventSchema, type EnforcementEvent } from '../trust/enforcement'

import { Transcript } from './transcript-store'

/** A database that answers the last `seq` of the task and keeps what is inserted. */
function fakeDb(last: number) {
  const rows: { seq: number; content: string }[] = []
  const db = {
    select: () => ({ from: () => ({ where: async () => [{ last }] }) }),
    insert: () => ({
      values: async (row: { seq: number; content: string }) => {
        rows.push(row)
      },
    }),
  }
  return { db: db as unknown as Database, rows }
}

// A fake GitHub token, built at run time so no credential-shaped literal is in the source.
const SECRET = ['ghp', 'a1B2c3D4e5'.repeat(4)].join('_')

describe('Transcript', () => {
  it('queues one redact_secrets event per redacted step, without the secret (#1960)', async () => {
    const { db, rows } = fakeDb(3)
    const events: EnforcementEvent[] = []
    const transcript = await Transcript.open(db, 12, (e) => events.push(e))
    const sink = transcript.sink('builder', 1)
    sink({ kind: 'message', content: 'nothing to hide' })
    sink({ kind: 'tool_result', content: `export GITHUB_TOKEN=${SECRET}` })
    await transcript.flush()

    expect(rows.map((r) => r.seq)).toEqual([4, 5])
    expect(rows[1]!.content).not.toContain(SECRET)
    expect(events).toHaveLength(1)
    expect(enforcementEventSchema.parse(events[0])).toEqual(events[0])
    expect(events[0]).toMatchObject({
      kind: 'rewrite',
      policy: 'redact_secrets',
      source: 'loopfactory',
      taskId: 12,
      idempotencyKey: 'redact_secrets/12/5',
    })
    const sent = JSON.stringify(events[0])
    expect(sent).not.toContain(SECRET)
    expect(sent).not.toContain('GITHUB_TOKEN')
  })
})
