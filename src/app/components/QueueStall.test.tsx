// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { card } from '../../test/cockpit-fixtures'

import { QueueStall } from './TaskDetail'

afterEach(cleanup)

describe('the task page of a queued task whose run does not start (#2026)', () => {
  it('says why', () => {
    const stalled =
      '9 queued runs of acme/app, none started for 20 minutes: check that the workers are running'
    render(
      <QueueStall
        task={card({
          stage: 'intake',
          queue: { position: 5, reasons: null, readiness: null, stalled },
        })}
      />,
    )

    expect(screen.getByRole('status').textContent).toBe(`Not starting: ${stalled}`)
  })

  it('says nothing while nothing is found', () => {
    const { container } = render(
      <QueueStall
        task={card({ stage: 'intake', queue: { position: 5, reasons: null, readiness: null } })}
      />,
    )

    expect(container.textContent).toBe('')
  })
})
