import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { GATE_LIMIT_MS, gatePath, gateShut, openGate, shutGate, stateDirOf } from './gate'

describe('the gate of a self-deploy (#1188)', () => {
  const env = () => ({ FACTORY_SELF_DEPLOY_STATE_DIR: mkdtempSync(join(tmpdir(), 'gate-')) })

  it('is open with no file, shut once a deploy shuts it, and open again when it opens it', () => {
    const e = env()
    expect(gateShut(e)).toBe(false)
    shutGate(e, 7, 1_000)
    expect(gateShut(e, 2_000)).toBe(true)
    openGate(e)
    expect(gateShut(e, 2_000)).toBe(false)
  })

  it('opens by itself once its time is over, so a deploy that died never stops the factory for good', () => {
    const e = env()
    shutGate(e, 7, 1_000)
    expect(gateShut(e, 1_000 + GATE_LIMIT_MS + 1)).toBe(false)
    expect(gateShut(e, 0, () => 'not json')).toBe(false)
  })

  it('lives in the state directory, outside the checkout', () => {
    expect(gatePath({ FACTORY_SELF_DEPLOY_STATE_DIR: '/s' })).toBe('/s/gate.json')
    expect(stateDirOf({ HOME: '/home/f' })).toBe('/home/f/.local/state/aifactory/self-deploy')
  })
})
