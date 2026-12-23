import { describe, expect, it } from 'vitest'

import { quotaResumesAt } from './quota-reset'

const at = (iso: string) => new Date(iso)

describe('when an agent says its quota comes back', () => {
  it('reads a bare clock time in UTC, the clock of the sandbox that printed it', () => {
    expect(quotaResumesAt('3:39 AM', at('2026-11-06T00:13:00Z'))?.toISOString()).toBe(
      '2026-11-06T03:39:00.000Z',
    )
    expect(quotaResumesAt('12:30 PM', at('2026-11-06T09:32:00Z'))?.toISOString()).toBe(
      '2026-11-06T12:30:00.000Z',
    )
  })

  it('takes the first such time after the failure, the next day when the hour already went by', () => {
    expect(quotaResumesAt('7:38 PM', at('2026-11-05T21:00:00Z'))?.toISOString()).toBe(
      '2026-11-06T19:38:00.000Z',
    )
  })

  it('counts from the failure, so a stale stop does not move to the next day', () => {
    // The feeder read this stop hours after it happened and paused until the next morning.
    const resumes = quotaResumesAt('3:39 AM', at('2026-11-06T00:13:00Z'))!
    expect(resumes.getTime()).toBeLessThan(at('2026-11-06T14:08:00Z').getTime())
  })

  it('reads an hour with no minutes, and a time zone in parentheses', () => {
    expect(
      quotaResumesAt('3pm (America/Sao_Paulo)', at('2026-11-06T12:00:00Z'))?.toISOString(),
    ).toBe('2026-11-06T18:00:00.000Z')
    expect(quotaResumesAt('6am (UTC)', at('2026-11-06T12:00:00Z'))?.toISOString()).toBe(
      '2026-11-07T06:00:00.000Z',
    )
  })

  it('reads midnight and noon as 12 AM and 12 PM', () => {
    expect(quotaResumesAt('12:00 AM', at('2026-11-06T10:00:00Z'))?.toISOString()).toBe(
      '2026-11-07T00:00:00.000Z',
    )
    expect(quotaResumesAt('12pm', at('2026-11-06T10:00:00Z'))?.toISOString()).toBe(
      '2026-11-06T12:00:00.000Z',
    )
  })

  it('reads a date with the time, the way Codex prints a reset more than a day away', () => {
    expect(
      quotaResumesAt('Nov 5th, 2026 11:48 AM', at('2026-11-03T10:00:00Z'))?.toISOString(),
    ).toBe('2026-11-05T11:48:00.000Z')
    expect(quotaResumesAt('Nov 5, 2026 3:04 PM', at('2026-11-03T10:00:00Z'))?.toISOString()).toBe(
      '2026-11-05T15:04:00.000Z',
    )
  })

  it('reads a Claude Code reset without a year', () => {
    expect(quotaResumesAt('Dec 25, 7am (UTC)', at('2026-12-23T01:57:05Z'))).toEqual(
      at('2026-12-25T07:00:00Z'),
    )
  })

  it('rolls a yearless reset into the next year', () => {
    expect(quotaResumesAt('Jan 1, 7am (UTC)', at('2026-12-31T20:00:00Z'))).toEqual(
      at('2027-01-01T07:00:00Z'),
    )
  })

  it('takes the first occurrence strictly after the failure in the named zone', () => {
    const failure = at('2027-01-01T01:00:00Z')
    expect(quotaResumesAt('Dec 31, 11pm (America/Sao_Paulo)', failure)).toEqual(
      at('2027-01-01T02:00:00Z'),
    )
    expect(quotaResumesAt('Jan 1, 1am', failure)).toEqual(at('2028-01-01T01:00:00Z'))
  })

  it('uses the second occurrence when the failure falls between repeated times', () => {
    const reset = 'Nov 1, 1:30am (America/New_York)'
    expect(quotaResumesAt(reset, at('2026-11-01T05:45:00Z'))).toEqual(at('2026-11-01T06:30:00Z'))
  })

  it('uses the earlier occurrence when both repeated times are still ahead', () => {
    const reset = 'Oct 25, 2:30am (Europe/Berlin)'
    expect(quotaResumesAt(reset, at('2026-10-24T12:00:00Z'))).toEqual(at('2026-10-25T00:30:00Z'))
  })

  it('skips a year when the clock jumps over the requested local time', () => {
    const reset = 'Mar 8, 2:30am (America/New_York)'
    expect(quotaResumesAt(reset, at('2026-03-07T12:00:00Z'))).toEqual(at('2027-03-08T07:30:00Z'))
  })

  it('waits for a valid leap day and rejects impossible yearless dates', () => {
    const failure = at('2026-12-23T01:57:05Z')
    expect(quotaResumesAt('Feb 29, 7am', failure)).toEqual(at('2028-02-29T07:00:00Z'))
    expect(quotaResumesAt('Feb 30, 7am', failure)).toBeUndefined()
  })

  it('gives nothing for a text it cannot read or a zone that does not exist', () => {
    expect(quotaResumesAt(undefined, at('2026-11-06T10:00:00Z'))).toBeUndefined()
    expect(quotaResumesAt('soon', at('2026-11-06T10:00:00Z'))).toBeUndefined()
    expect(quotaResumesAt('25:00', at('2026-11-06T10:00:00Z'))).toBeUndefined()
    expect(quotaResumesAt('3pm (Mars/Base)', at('2026-11-06T10:00:00Z'))).toBeUndefined()
  })
})
