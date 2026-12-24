// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CopyProvider, LANGUAGE_KEY } from '../../lib/copy'
import { Skills } from './Skills'
vi.mock('../Assist', () => ({ Assist: () => <span>Assist</span> }))
afterEach(() => {
  cleanup()
  localStorage.removeItem(LANGUAGE_KEY)
  vi.unstubAllGlobals()
})
it('shows saved and moved pins, edits a source and overrides the builder for one repository', async () => {
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push(JSON.parse(String(init.body)))
    return Response.json({
      version: 2,
      repository: 'a/b',
      repositories: ['a/b'],
      sources: [
        {
          repository: 'a/s',
          ref: 'main',
          path: 'skills',
          commit: 'abc',
          latest: 'def',
          allowHooks: false,
        },
      ],
      entries: [
        {
          id: 'id',
          name: 'migrate',
          source: 'a/s',
          commit: 'abc',
          global: ['builder'],
          active: ['builder'],
        },
      ],
    })
  })
  render(<Skills back={() => {}} />)
  expect(await screen.findByText(/def/)).toBeTruthy()
  expect(screen.getAllByText('abc')).toHaveLength(2)
  expect(screen.getAllByText('Assist')).toHaveLength(3)
  const button = screen.getAllByRole('button')
  fireEvent.click(button[2])
  expect(screen.getByDisplayValue('a/s')).toBeTruthy()
  fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'repo' } })
  fireEvent.click(screen.getByLabelText('migrate · Builder'))
  await waitFor(() => expect(writes).toEqual([{ version: 2, id: 'id', scope: 'a/b', roles: [] }]))
})

it('localizes role headings, switches and active roles in Portuguese and marks refused skills', async () => {
  localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
  const entry = {
    name: 'migrate',
    id: 'ok',
    source: 'checkout:a/b',
    commit: 'abc',
    global: ['builder'],
    active: ['builder', 'security'],
  }
  vi.stubGlobal('fetch', async () =>
    Response.json({
      repository: 'a/b',
      repositories: ['a/b'],
      sources: [],
      entries: [entry, { ...entry, id: 'bad', name: 'bad', refused: true, active: [] }],
    }),
  )
  render(
    <CopyProvider>
      <Skills back={() => {}} />
    </CopyProvider>,
  )
  expect(await screen.findByRole('columnheader', { name: 'Construtor' })).toBeTruthy()
  expect(screen.getByLabelText('migrate · Revisor de segurança')).toBeTruthy()
  expect(screen.getByText('Construtor, Revisor de segurança')).toBeTruthy()
  expect(screen.getByText(/Habilidade recusada/)).toBeTruthy()
})

it('shows the delivered name with its roles and commit separately from the renamed proposal', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      repository: 'a/b',
      repositories: ['a/b'],
      sources: [],
      evaluation: 'failed',
      entries: [
        {
          id: 'id',
          name: 'renamed',
          source: 'a/s',
          commit: 'new-pin',
          global: ['reviewer'],
          active: ['builder'],
          activeName: 'original',
          activeCommit: 'old-pin',
        },
      ],
    }),
  )
  render(<Skills back={() => {}} />)
  expect(await screen.findByText('renamed')).toBeTruthy()
  expect(screen.getByRole('cell', { name: /original.*Builder.*old-pin/ })).toBeTruthy()
})

it('distinguishes conflicting checkout skills by manifest path and edits the selected copy', async () => {
  const paths = ['.agents/skills/build/SKILL.md', '.claude/skills/build/SKILL.md']
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push(JSON.parse(String(init.body)))
    return Response.json({
      version: 1,
      repository: 'a/b',
      repositories: ['a/b'],
      sources: [],
      entries: paths.map((path) => ({
        id: 'checkout:a/b/' + path,
        name: 'build',
        source: 'checkout:a/b',
        commit: 'abc',
        global: ['builder'],
        active: [],
        conflicts: ['builder'],
      })),
    })
  })
  render(<Skills back={() => {}} />)
  for (const path of paths) expect(await screen.findByText(path)).toBeTruthy()
  expect(screen.getAllByText(/Duplicate name.*Builder/)).toHaveLength(2)
  fireEvent.click(screen.getByLabelText('build · ' + paths[1] + ' · Builder'))
  await waitFor(() =>
    expect(writes).toEqual([{ version: 1, id: 'checkout:a/b/' + paths[1], scope: '*', roles: [] }]),
  )
})

it('shows relative manifests and saves the exact ID for overlapping registered directories', async () => {
  const writes: unknown[] = []
  const entries = [
    ['skills', 'x/SKILL.md'],
    ['skills/x', 'SKILL.md'],
  ].map(([dir, path]) => ({
    id: 'o/r:' + dir + '//' + path,
    source: 'o/r:' + dir,
    name: 'x',
    commit: 'abc',
    global: [],
    active: [],
  }))
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push(JSON.parse(String(init.body)))
    return Response.json({
      version: 1,
      repository: 'a/b',
      repositories: ['a/b'],
      sources: [],
      entries,
    })
  })
  render(<Skills back={() => {}} />)
  expect(await screen.findByText('x/SKILL.md')).toBeTruthy()
  expect(screen.getByText('SKILL.md')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('x · o/r:skills/x · SKILL.md · Builder'))
  await waitFor(() =>
    expect(writes).toEqual([{ version: 1, scope: '*', id: entries[1].id, roles: ['builder'] }]),
  )
})
