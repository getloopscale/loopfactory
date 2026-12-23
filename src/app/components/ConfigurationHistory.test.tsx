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

it('shows the effective author restriction for an obsolete saved filter', () => {
  render(
    <ConfigurationHistory
      history={[
        {
          id: 4,
          at: new Date().toISOString(),
          state: 'previous',
          value: { answer: { enabled: true, associations: ['NONE'] } },
        },
      ]}
      busy={false}
      restore={vi.fn()}
    />,
  )
  expect(screen.getByText(/Saved preference · Enabled · No eligible authors/)).toBeTruthy()
})

it('distinguishes verified writers from explicit answer filters in history', () => {
  render(
    <ConfigurationHistory
      busy={false}
      restore={vi.fn()}
      history={[
        {
          id: 2,
          at: new Date().toISOString(),
          state: 'active',
          value: { answer: { enabled: true, associations: [] } },
        },
        {
          id: 1,
          at: new Date().toISOString(),
          state: 'previous',
          value: { answer: { enabled: true, associations: ['MEMBER'] } },
        },
      ]}
    />,
  )
  expect(
    screen.getByText(
      /OWNER, MEMBER, COLLABORATOR or users with verified write, maintain or admin access/,
    ),
  ).toBeTruthy()
  expect(screen.getByText(/Saved preference · Enabled · MEMBER$/)).toBeTruthy()
})
