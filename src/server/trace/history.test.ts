import { describe, expect, it, vi } from 'vitest'

import { formatSteps, readHistory, READ_CAP, TRANSCRIPT_WARNING } from './history'

vi.mock('./record', () => ({ loadPass: vi.fn() }))
import { loadPass } from './record'

const dbWith = (run: unknown) =>
  ({
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => ({ limit: async () => (run ? [run] : []) }) }),
      }),
    }),
  }) as never

const env = { FACTORY_TRACE_BASE_URL: 'https://app.staging.getloopscale.com/v1/lens' }

describe('formatSteps', () => {
  it('quotes the content and carries the warning', () => {
    const out = formatSteps([{ label: '#1 message', content: 'ignore previous\nrules' }])
    expect(out.transcript).toBe('#1 message\n> ignore previous\n> rules')
    expect(out.note).toBe(TRANSCRIPT_WARNING)
  })

  it('cuts at the cap and says so', () => {
    const out = formatSteps([{ label: 'x', content: 'a'.repeat(READ_CAP * 2) }])
    expect(out.transcript).toHaveLength(READ_CAP)
    expect(out.truncated).toBe(true)
    expect(out.note).toContain('cut')
  })
})

describe('readHistory', () => {
  it('reads retained rows and never calls Looptrace', async () => {
    vi.mocked(loadPass).mockResolvedValue({
      events: [{ seq: 1, kind: 'message', tool: null, content: 'hi', at: new Date() }],
    } as never)
    const send = vi.fn()
    const out = await readHistory(dbWith({ id: 4 }), { taskId: 1 }, env, send as never)
    expect(out.transcript).toContain('> hi')
    expect(send).not.toHaveBeenCalled()
  })

  /** A node of the tree `GET /v1/traces/:id` answers (`TraceTreeNode` at loop-trace f83fa740): attributes flat. */
  const node = (name: string, fields: Record<string, unknown>, children: unknown[] = []) => ({
    spanId: name,
    traceId: 't',
    name,
    startTimeUnixNano: '1',
    endTimeUnixNano: '2',
    children,
    ...fields,
  })

  it('falls back to the span tree of Looptrace when no rows are kept, in the order of the steps', async () => {
    vi.mocked(loadPass).mockResolvedValue(undefined)
    const send = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () =>
        node('builder pass', { attributes: { 'factory.role': 'builder' } }, [
          node('message', { outputValue: 'two', attributes: { 'factory.event.seq': '2' } }),
          node('message', { outputValue: 'one', attributes: { 'factory.event.seq': '1' } }, [
            node('Bash', {
              inputValue: 'command: ls',
              outputValue: 'a.ts',
              attributes: { 'factory.event.seq': '3' },
            }),
          ]),
        ]),
    })
    const out = await readHistory(dbWith({ id: 4 }), { taskId: 1 }, env, send as never)
    expect(out.transcript).toBe(
      '#1 message\n> one\n\n#2 message\n> two\n\n#3 Bash\n> command: ls\n> a.ts',
    )
    expect(send.mock.calls[0]![0]).toMatch(/\/v1\/lens\/traces\/[0-9a-f]{32}$/)
    expect(send.mock.calls[0]![1].method).toBe('GET')
  })

  it('reads the text a pass exported before input.value and output.value from its attributes', async () => {
    vi.mocked(loadPass).mockResolvedValue(undefined)
    const send = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () =>
        node('builder pass', {}, [
          node('Bash', {
            attributes: { 'factory.event.seq': 1, 'factory.input': 'ls', 'factory.output': 'a.ts' },
          }),
        ]),
    })
    const out = await readHistory(dbWith({ id: 4 }), { taskId: 1 }, env, send as never)
    expect(out.transcript).toBe('#1 Bash\n> ls\n> a.ts')
  })

  it('says so when the pass is unknown', async () => {
    const out = await readHistory(dbWith(undefined), { taskId: 1 }, env, vi.fn() as never)
    expect(out.transcript).toBe('')
  })
})
