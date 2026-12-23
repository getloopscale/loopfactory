// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, it, expect, vi } from 'vitest'
import { SkillSettings } from './SkillSettings'

vi.mock('../Assist', () => ({ Assist: () => <span>Assist</span> }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it('shows pinned updates, edits sources and scopes a role switch to the selected repository', async () => {
  const saved = { repository: 'o/tools', path: 'library', ref: 'main', allowHooks: false }
  const view = {
    repositories: ['o/app'],
    sources: [{ ...saved, commit: 'aaa', latest: 'bbb' }],
    skills: [
      {
        name: 'x',
        id: 'x',
        roles: ['builder'],
        origin: 'registered',
        source: 'o/tools/library',
        commit: 'aaa',
        enabled: [],
        overrides: [],
      },
    ],
  }
  const calls: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      if (init.body) calls.push(JSON.parse(String(init.body)))
      return Response.json(path.includes('?') ? { ...view, checkoutUnavailable: true } : view)
    }),
  )
  render(<SkillSettings back={() => {}} />)
  expect(await screen.findByText('Update available')).toBeDefined()
  expect(screen.getAllByText('Assist')).toHaveLength(3)
  fireEvent.click(screen.getByText('Edit'))
  expect(screen.getByDisplayValue('o/tools')).toBeDefined()
  fireEvent.click(screen.getByText('Save and pin commit'))
  await waitFor(() => expect(calls).toEqual([saved]))
  fireEvent.change(screen.getByLabelText(/Scope/), { target: { value: 'o/app' } })
  await screen.findByText('Could not read checkout skills')
  fireEvent.change(screen.getByLabelText('x Builder o/tools/library'), {
    target: { value: 'false' },
  })
  await waitFor(() =>
    expect(calls[1]).toEqual({ id: 'x', role: 'builder', enabled: false, repository: 'o/app' }),
  )
})

it('explains why checkout hooks stay off while keeping role controls available', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        repositories: ['o/app'],
        sources: [],
        skills: [
          {
            id: 'checkout:x',
            name: 'x',
            roles: ['builder'],
            origin: 'checkout',
            source: 'o/app/.agents/skills',
            commit: 'aaa',
            blocked: true,
            enabled: [],
            overrides: [{ role: 'builder', enabled: true }],
          },
        ],
      }),
    ),
  )
  render(<SkillSettings back={() => {}} />)
  expect(await screen.findByText(/requires hook permission/i)).toBeDefined()
  const select = screen.getByLabelText('x Builder o/app/.agents/skills') as HTMLSelectElement
  expect(select.selectedOptions[0].textContent).toContain('Off')
  expect(select.querySelector('option[value="true"]')?.hasAttribute('disabled')).toBe(true)
  expect(select.querySelector('option[value="false"]')?.hasAttribute('disabled')).toBe(false)
})

it('reports an invalid checkout skill without suggesting hook permission', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        repositories: [],
        sources: [],
        skills: [
          {
            id: 'checkout:broken',
            name: 'broken',
            origin: 'checkout',
            source: 'o/r/.agents/skills',
            roles: ['builder'],
            enabled: [],
            overrides: [],
            blocked: true,
            invalid: true,
          },
        ],
      }),
    ),
  )
  render(<SkillSettings back={() => {}} />)
  expect(await screen.findByText('broken')).toBeDefined()
  expect(screen.getByText(/invalid skill/i)).toBeDefined()
  expect(screen.queryByText(/requires hook permission/i)).toBeNull()
})
