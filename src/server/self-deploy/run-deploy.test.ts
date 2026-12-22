import { describe, expect, it } from 'vitest'

import { PROBE_PORT } from './deploy'
import { countOf, probeEnv } from './run-deploy'

describe('the unit of a self-deploy (#1188)', () => {
  it('probes the new build on its own port with no job and no cron, so it writes nothing', () => {
    expect(
      probeEnv({ DATABASE_URL: 'postgres://x', PORT: '3000', FACTORY_SERVER_ONLY: '0' }),
    ).toEqual({
      DATABASE_URL: 'postgres://x',
      PORT: String(PROBE_PORT),
      HOST: '127.0.0.1',
      FACTORY_SERVER_ONLY: '1',
      FACTORY_JOBS: 'off',
      FACTORY_CRONS: 'off',
    })
    expect(PROBE_PORT).not.toBe(3000)
  })

  it('reads the count of busy tasks, and refuses anything that is not one', () => {
    expect(countOf('3\n')).toBe(3)
    expect(countOf('0')).toBe(0)
    expect(() => countOf('')).toThrow(/could not be counted/)
    expect(() => countOf('ERROR: relation "task" does not exist')).toThrow(/could not be counted/)
  })
})
