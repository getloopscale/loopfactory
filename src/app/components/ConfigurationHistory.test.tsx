// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConfigurationHistory } from './ConfigurationHistory'
afterEach(cleanup)
it('shows dated versions and sends only a revision id for restoration', () => {
  const restore = vi.fn()
  render(
    <ConfigurationHistory
      busy={false}
      restore={restore}
      history={[
        { id: 2, value: { builder: 'new' }, at: new Date().toISOString(), state: 'pending' },
        { id: 1, value: { builder: 'old' }, at: new Date().toISOString(), state: 'active' },
      ]}
    />,
  )
  expect(screen.getByText(/Awaiting evaluation/)).toBeTruthy()
  expect(screen.getByText(/Active/)).toBeTruthy()
  fireEvent.click(screen.getByText('Restore #1'))
  fireEvent.click(screen.getByText('Restore factory defaults'))
  expect(restore.mock.calls).toEqual([[1], [0]])
})
