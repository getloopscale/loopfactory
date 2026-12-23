// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ROLE_SKILLS, SKILLS } from '../../../server/factory/agent-plugin'
import { roles } from '../../../shared/repository-configuration'
import { RoleInstructions } from './RoleInstructions'
vi.mock('../Assist', () => ({ Assist: () => null }))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
it.each(roles)(
  'edits only the selected %s role for a repository and can clear it',
  async (role) => {
    const writes: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const repository = url.includes('repository=two') ? 'two' : 'one'
      if (init.method === 'POST') {
        writes.push(JSON.parse(String(init.body)))
        return Response.json({})
      }
      return Response.json({
        repository,
        repositories: ['one', 'two'],
        skills: ROLE_SKILLS,
        gated: true,
        history: [
          {
            id: 3,
            at: new Date().toISOString(),
            state: 'failed',
            value: { [role]: repository + ' draft' },
          },
          { id: 1, at: new Date().toISOString(), state: 'active', value: { [role]: 'in use' } },
        ],
      })
    })
    render(<RoleInstructions role={role} />)
    expect(await screen.findByDisplayValue('one draft')).toBeTruthy()
    if (role === 'merger' || role === 'security') {
      expect(screen.queryByText('Built-in skill')).toBeNull()
    } else {
      expect(screen.getByText('Built-in skill').parentElement?.textContent).toContain(
        SKILLS[role === 'lens' ? 'reviewer' : role],
      )
    }
    expect(screen.getByText(/Active addition · in use/)).toBeTruthy()
    expect(screen.getAllByText(/Evaluation failed/).length).toBeGreaterThan(0)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'two' } })
    fireEvent.change(await screen.findByDisplayValue('two draft'), { target: { value: '' } })
    fireEvent.click(screen.getByText('Save and evaluate'))
    await waitFor(() =>
      expect(writes).toEqual([
        { section: 'instructions', repository: 'two', expected: 3, value: { [role]: '' } },
      ]),
    )
  },
)

it('keeps the original draft through a poll until the owner accepts the newer version', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let id = 1
  vi.stubGlobal('fetch', async () =>
    Response.json({
      repository: 'o/r',
      repositories: ['o/r'],
      skills: {},
      gated: false,
      history: [
        { id, at: new Date().toISOString(), state: 'active', value: { builder: 'version ' + id } },
      ],
    }),
  )
  render(<RoleInstructions role="builder" />)
  fireEvent.change(await screen.findByDisplayValue('version 1'), {
    target: { value: 'unfinished' },
  })
  id++
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15000)
  })
  expect(screen.getByDisplayValue('unfinished')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('newer version')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save changes' }).disabled).toBe(
    true,
  )
  fireEvent.click(screen.getByText('Discard draft and load latest'))
  expect(screen.getByDisplayValue('version 2')).toBeTruthy()
  id++
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15000)
  })
  expect(screen.getByDisplayValue('version 3')).toBeTruthy()
})

it('does not move an unsaved first revision to a different default repository on a poll', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let repository = 'o/b'
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json({
      repository: url.includes('repository=o%2Fb') ? 'o/b' : repository,
      repositories: [...new Set([repository, 'o/b'])],
      skills: {},
      gated: false,
      history: [],
    }),
  )
  render(<RoleInstructions role="builder" />)
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'for b' } })
  repository = 'o/a'
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15000)
  })
  expect(screen.getByDisplayValue('for b')).toBeTruthy()
  expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('o/b')
})
