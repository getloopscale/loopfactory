// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  assistantProviderItem,
  branchesItem,
  labelItem,
  readOf,
  recipeItem,
  triedOf,
  triedText,
  unread,
} from '../../server/factory/doctor'
import { parseRecipe, type RecipeError } from '../../server/factory/recipe'
import type { DoctorItem, DoctorReport, RepositoryView } from '../../shared/panel'
import { DOCTOR_SAY_CODES, DOCTOR_TRIED_CODES } from '../../shared/doctor-say'
import { ApiError } from '../lib/api'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import { ProveChecks, RepositoryDoctor } from './RepositoryDoctor'

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }))
vi.mock('../lib/api', () => ({
  ...api,
  ApiError: class extends Error {
    status = 0
  },
}))

const repo = {
  fullName: 'me/app',
  checks: [{ name: 'unit', command: 'pnpm test' }],
  unprovenChecks: ['unit'],
} as unknown as RepositoryView
const base = '/api/panel/repositories/me/app'

const blocked: DoctorReport = {
  fullName: 'me/app',
  at: '2026-11-13T12:00:00.000Z',
  publishMode: null,
  items: [
    {
      id: 'label',
      status: 'blocked',
      cause: 'The factory label is missing',
      repair: 'Create the label factory',
      link: 'https://github.com/me/app/labels',
      canRepair: true,
    },
    { id: 'branches', status: 'ok', cause: 'Branches exist', repair: '', canRepair: false },
  ],
}
const allOk: DoctorReport = {
  ...blocked,
  items: [blocked.items[1]!],
}

beforeEach(() => {
  api.get.mockReset()
  api.post.mockReset()
  window.localStorage.clear()
})
afterEach(cleanup)

const mount = (ui = <RepositoryDoctor repo={repo} />) => render(<CopyProvider>{ui}</CopyProvider>)

describe('the repository doctor', () => {
  const names = { integration: 'staging', preRelease: 'develop', release: 'stable' }
  const verified = branchesItem('me/app', readOf({ names, missing: [] }))

  it('links to OpenRouter credit in Portuguese', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    const provider = assistantProviderItem(
      readOf({ balance: 1.15, allowance: null, minimum: 5, configured: [], available: [] }),
    )
    api.get.mockResolvedValue({ ...allOk, items: [provider] })
    mount()
    expect(await screen.findByText(/O saldo da OpenRouter/)).toBeTruthy()
    expect(screen.getByRole('link', { name: ptBR.doctor.open }).getAttribute('href')).toBe(
      'https://openrouter.ai/settings/credits',
    )
  })

  it('keeps all OpenRouter causes and repairs together in Portuguese', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    const provider = assistantProviderItem(
      readOf({
        balance: 1.15,
        allowance: 2.25,
        minimum: 5,
        configured: ['example/gone'],
        available: [],
      }),
    )
    api.get.mockResolvedValue({ ...allOk, items: [provider] })
    mount()
    const cause = await screen.findByText(/O saldo da OpenRouter/)
    expect(cause.textContent).toContain('example/gone')
    expect(cause.textContent).toContain('2.25')
    const repair = screen.getByText(/Adicione crédito à conta/)
    expect(repair.textContent).toContain('Confira o limite')
    expect(repair.textContent).toContain('Escolha um modelo')
  })

  it('shows the three verified branches on a ready repository without adding a finding', async () => {
    api.get.mockResolvedValue({ ...allOk, items: [verified] })
    mount()
    expect(await screen.findByText(/This repository is ready/)).toBeTruthy()
    expect(screen.getByText('0')).toBeTruthy()
    expect(
      screen.getByText(
        'Verified on GitHub: staging (integration), develop (pre-release), stable (release).',
      ),
    ).toBeTruthy()
  })

  it('shows verified branches in Portuguese alongside an unrelated finding', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    api.get.mockResolvedValue({ ...blocked, items: [blocked.items[0], verified] })
    mount()
    expect(
      await screen.findByText(/Branches verificadas no GitHub: staging .*develop .*stable/),
    ).toBeTruthy()
    expect(screen.getByText('1')).toBeTruthy()
  })

  it('waits for a fresh check before confirming branches in an older report', async () => {
    const legacy = { ...verified, say: { code: 'ok_branches', values: {} } }
    api.get
      .mockResolvedValueOnce({ ...allOk, items: [legacy] })
      .mockResolvedValue({ ...allOk, items: [verified] })
    mount()
    await screen.findByText(/This repository is ready/)
    expect(screen.queryByText(/Verified on GitHub/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText(/Verified on GitHub/)).toBeTruthy()
  })

  it('shows the cause, the repair and the link of a blocked item', async () => {
    api.get.mockResolvedValue(blocked)
    mount()
    expect(await screen.findByText('The factory label is missing')).toBeTruthy()
    expect(screen.getByText(/Create the label factory/)).toBeTruthy()
    const link = screen.getByRole('link', { name: 'Open' })
    expect(link.getAttribute('href')).toBe('https://github.com/me/app/labels')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(screen.queryByText('Branches exist')).toBeNull()
    expect(api.get).toHaveBeenCalledWith(`${base}/doctor`)
  })

  it('opens a link to a page of the panel in place', async () => {
    api.get.mockResolvedValue({
      ...blocked,
      items: [
        {
          id: 'provider_checks',
          status: 'unknown',
          cause: 'The checks have not passed on any sandbox provider',
          repair: 'Prove the checks',
          link: '/repositories#prove-checks',
          canRepair: false,
        },
      ],
    })
    mount()
    const link = await screen.findByRole('link', { name: 'Open' })
    expect(link.getAttribute('href')).toBe('/repositories#prove-checks')
    expect(link.getAttribute('target')).toBeNull()
  })

  it('repairs an item and shows the new report', async () => {
    api.get.mockResolvedValue(blocked)
    api.post.mockResolvedValue(allOk)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Fix it' }))
    expect(await screen.findByText(/This repository is ready/)).toBeTruthy()
    expect(api.post).toHaveBeenCalledWith(`${base}/doctor/repair`, { item: 'label' })
    expect(screen.queryByText('The factory label is missing')).toBeNull()
  })

  it('reads the report again on "Check again"', async () => {
    api.get.mockResolvedValue(blocked)
    mount()
    await screen.findByText('The factory label is missing')
    expect(api.get).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
  })

  const checkAgain = () => screen.getByRole('button', { name: /Check again|Checking/ })
  const enabledAgain = () =>
    waitFor(() => expect((checkAgain() as HTMLButtonElement).disabled).toBe(false))

  it('lets "Check again" be pressed again after a read that fails with the error already shown', async () => {
    api.get.mockRejectedValue(new Error('GitHub answered 502'))
    mount()
    expect(await screen.findByText('GitHub answered 502')).toBeTruthy()
    fireEvent.click(checkAgain())
    expect((checkAgain() as HTMLButtonElement).disabled).toBe(true)
    await enabledAgain()
    fireEvent.click(checkAgain())
    await enabledAgain()
    expect(api.get).toHaveBeenCalledTimes(3)
  })

  it('lets "Check again" be pressed again after a read refused for the session', async () => {
    api.get.mockResolvedValueOnce(blocked)
    mount()
    await screen.findByText('The factory label is missing')
    // The mocked class sets its own status, so the one a 401 carries is put back by hand.
    api.get.mockRejectedValueOnce(Object.assign(new ApiError('signed out', 401), { status: 401 }))
    fireEvent.click(checkAgain())
    await enabledAgain()
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('says the repository is ready when every item is ok', async () => {
    api.get.mockResolvedValue(allOk)
    mount()
    expect(await screen.findByText(/This repository is ready/)).toBeTruthy()
    expect(screen.queryByRole('listitem')).toBeNull()
  })

  it('groups the items by family, each with how many pass', async () => {
    const item = (id: DoctorItem['id'], family: 'operation' | 'codebase', status: 'ok' | 'warn') =>
      ({ id, family, status, cause: `cause ${id}`, repair: '', canRepair: false }) as DoctorItem
    api.get.mockResolvedValue({
      ...blocked,
      items: [
        item('label', 'operation', 'warn'),
        item('branches', 'operation', 'ok'),
        item('agent_guide', 'codebase', 'warn'),
        item('lockfile', 'codebase', 'ok'),
        item('test_entry', 'codebase', 'ok'),
      ],
    })
    mount()
    expect(await screen.findByText('cause label')).toBeTruthy()
    const operation = document.querySelector('[data-group="operation"]')!
    const codebase = document.querySelector('[data-group="codebase"]')!
    expect(operation.textContent).toContain('Operation')
    expect(operation.textContent).toContain('1 of 2 passing')
    expect(codebase.textContent).toContain('2 of 3 passing')
    expect(codebase.querySelector('[data-item="agent_guide"]')).not.toBeNull()
    expect(operation.querySelector('[data-item="agent_guide"]')).toBeNull()
  })

  it('never shows an unknown item as a pass', async () => {
    api.get.mockResolvedValue({
      ...blocked,
      items: [
        {
          id: 'app_events',
          status: 'unknown',
          cause: 'Tried to read events',
          repair: '',
          canRepair: false,
        },
      ],
    })
    mount()
    expect(await screen.findByText('Tried to read events')).toBeTruthy()
    expect(screen.getByText('Could not read')).toBeTruthy()
    expect(screen.queryByText(/is ready/)).toBeNull()
  })

  it('speaks English and Brazilian Portuguese', async () => {
    api.get.mockResolvedValue(blocked)
    mount()
    expect(await screen.findByRole('button', { name: 'Fix it' })).toBeTruthy()
    cleanup()
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    mount()
    expect(await screen.findByRole('button', { name: 'Corrigir' })).toBeTruthy()
    expect(screen.getByText('Bloqueado')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Verificar de novo' })).toBeTruthy()
  })
})

const started = (kind: 'checks' | 'integration' = 'checks') => ({
  fullName: 'me/app',
  kind,
  status: 'proving',
  at: '2026-11-29T12:00:00.000Z',
  checks: [],
  sha: null,
  limitMs: 600_000,
  results: [],
  saved: [],
  error: null,
})

describe('proving the checks', () => {
  it.each(['done', 'failed'])('notifies once when a pending proof ends as %s', async (status) => {
    const finished = vi.fn()
    api.post.mockResolvedValue(started())
    api.get.mockResolvedValueOnce({ proof: started() }).mockResolvedValue({
      proof: { ...started(), status, error: status === 'failed' ? 'sandbox stopped' : null },
    })
    mount(<ProveChecks repo={repo} onFinished={finished} />)
    vi.useFakeTimers()
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Prove these checks' }))
      })
      expect(screen.getByRole('button', { name: 'Proving…' })).toBeTruthy()
      expect(finished).not.toHaveBeenCalled()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000)
      })
      expect(finished).toHaveBeenCalledTimes(1)
      expect(api.get).toHaveBeenCalledTimes(2)
      if (status === 'failed') expect(screen.getByText(/sandbox stopped/)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([repo.checks, null].map((checks) => ({ checks })))(
    'checks the current head even when nothing is marked unproven (%#)',
    async ({ checks }) => {
      const proof = { ...started(), verifyOnly: true }
      api.post.mockResolvedValue(proof)
      api.get.mockResolvedValue({ proof: { ...proof, status: 'done', sha: 'a'.repeat(40) } })
      mount(<ProveChecks repo={{ ...repo, checks, unprovenChecks: [] }} />)
      fireEvent.click(screen.getByRole('button', { name: 'Run all checks without saving' }))
      expect(await screen.findByText('a'.repeat(40))).toBeTruthy()
      expect(api.post).toHaveBeenCalledWith(`${base}/checks/prove`, { checks: 'effective' })
    },
  )

  it('does not display a replacement proof as the requested head check', async () => {
    api.post.mockResolvedValue({ ...started(), verifyOnly: true })
    api.get.mockResolvedValue({
      proof: { ...started(), status: 'done', at: 'later', sha: 'b'.repeat(40) },
    })
    mount(<ProveChecks repo={repo} />)
    fireEvent.click(screen.getByRole('button', { name: 'Run all checks without saving' }))
    expect(await screen.findByText(/proof was replaced/i)).toBeTruthy()
    expect(screen.queryByText('b'.repeat(40))).toBeNull()
  })

  it('names the unproven checks and shows the result of the proof', async () => {
    api.post.mockResolvedValue(started())
    api.get.mockResolvedValue({
      proof: {
        status: 'done',
        results: [
          {
            name: 'unit',
            command: 'pnpm test',
            status: 'too_slow',
            exitCode: 1,
            durationMs: 1500,
            output: 'tail of output',
          },
        ],
        error: null,
      },
    })
    mount(<ProveChecks repo={repo} />)
    expect(screen.getByText(/unit/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Prove these checks' }))
    expect(await screen.findByText('Too slow')).toBeTruthy()
    expect(screen.getByText('1.5s')).toBeTruthy()
    expect(screen.getByText('tail of output')).toBeTruthy()
    expect(api.post).toHaveBeenCalledWith(`${base}/checks/prove`, {
      checks: [{ name: 'unit', command: 'pnpm test' }],
    })
  })

  it('shows a long proof output from its first line in a block that scrolls', async () => {
    const output = Array.from({ length: 80 }, (_, i) => `ok ${i + 1} - case`).join('\n')
    api.post.mockResolvedValue(started())
    api.get.mockResolvedValue({
      proof: {
        status: 'done',
        results: [
          {
            name: 'unit',
            command: 'pnpm test',
            status: 'passed',
            exitCode: 0,
            durationMs: 10,
            output,
          },
        ],
        error: null,
      },
    })
    mount(<ProveChecks repo={repo} />)
    fireEvent.click(screen.getByRole('button', { name: 'Prove these checks' }))
    const block = await screen.findByText(
      (_, el) => el?.tagName === 'PRE' && el.textContent === output,
    )
    expect(block.textContent?.startsWith('ok 1 - case')).toBe(true)
    expect(block.className).toContain('overflow-auto')
    expect(block.className).toContain('max-h-96')
  })

  it('offers to prove the saved checks again when all are already proven', async () => {
    const checks = [
      { name: 'unit', command: 'pnpm test' },
      { name: 'lint', command: 'pnpm lint' },
    ]
    api.post.mockResolvedValue(started())
    api.get.mockResolvedValue({ proof: { ...started(), status: 'done' } })
    mount(<ProveChecks repo={{ ...repo, checks, unprovenChecks: [] }} />)
    expect(screen.getByText('Every saved check has been proven.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Prove these checks' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(`${base}/checks/prove`, { checks }))
  })

  it('proves only the unproven checks when some are', async () => {
    const checks = [
      { name: 'unit', command: 'pnpm test' },
      { name: 'lint', command: 'pnpm lint' },
    ]
    api.post.mockResolvedValue(started())
    api.get.mockResolvedValue({ proof: { ...started(), status: 'done' } })
    mount(<ProveChecks repo={{ ...repo, checks, unprovenChecks: ['lint'] }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Prove these checks' }))
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`${base}/checks/prove`, {
        checks: [{ name: 'lint', command: 'pnpm lint' }],
      }),
    )
  })

  it('has no prove button without saved checks', () => {
    mount(<ProveChecks repo={{ ...repo, checks: null, unprovenChecks: [] }} />)
    expect(screen.queryByRole('button', { name: 'Prove these checks' })).toBeNull()
  })

  it('is the section a health item links to', () => {
    const { container } = mount(<ProveChecks repo={repo} />)
    expect(container.querySelector('#prove-checks')).toBeTruthy()
  })
})

describe('proving the checks twice in one mount', () => {
  const failed = (error: string) => ({ proof: { ...started(), status: 'failed', error } })

  it('follows the second proof until it ends, in place of the first result', async () => {
    api.post.mockResolvedValue(started())
    api.get.mockResolvedValue(failed('first broke'))
    mount(<ProveChecks repo={repo} />)
    const button = () =>
      screen.getByRole('button', { name: /Prove these checks|Proving…/ }) as HTMLButtonElement

    fireEvent.click(button())
    expect(await screen.findByText(/first broke/)).toBeTruthy()
    expect(button().disabled).toBe(false)

    let answer: (value: unknown) => void = () => {}
    api.get.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    fireEvent.click(button())

    await waitFor(() => expect(button().textContent).toBe('Proving…'))
    expect(screen.queryByText(/first broke/)).toBeNull()
    expect(button().disabled).toBe(true)

    answer(failed('second broke'))
    expect(await screen.findByText(/second broke/)).toBeTruthy()
    expect(button().disabled).toBe(false)
    expect(api.post).toHaveBeenCalledTimes(2)
  })

  it('sends one proof for a double click and keeps the button off while the request waits', async () => {
    let accept: (value: unknown) => void = () => {}
    api.post.mockReturnValue(new Promise((resolve) => (accept = resolve)))
    api.get.mockReturnValue(new Promise(() => {}))
    mount(<ProveChecks repo={repo} />)
    const button = screen.getByRole('button', {
      name: /Prove these checks|Proving…/,
    }) as HTMLButtonElement

    fireEvent.click(button)
    fireEvent.click(button)

    expect(api.post).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(button.disabled).toBe(true))
    accept(started())
    await waitFor(() => expect(api.get).toHaveBeenCalled())
    expect(button.disabled).toBe(true)
  })

  it('shows a refused request and lets the owner try again', async () => {
    api.post.mockRejectedValueOnce(new Error('no sandbox today'))
    mount(<ProveChecks repo={repo} />)
    const button = screen.getByRole('button', {
      name: /Prove these checks|Proving…/,
    }) as HTMLButtonElement

    fireEvent.click(button)

    expect(await screen.findByText('no sandbox today')).toBeTruthy()
    expect(button.disabled).toBe(false)
    expect(api.get).not.toHaveBeenCalled()

    api.post.mockResolvedValue(started())
    api.get.mockResolvedValue(failed('ran and broke'))
    fireEvent.click(button)
    expect(await screen.findByText(/ran and broke/)).toBeTruthy()
    expect(screen.queryByText('no sandbox today')).toBeNull()
  })
})

describe('proving the integration checks', () => {
  const integration = {
    ...repo,
    integrationChecks: [{ name: 'e2e', command: 'pnpm test:e2e' }],
    unprovenIntegrationChecks: ['e2e'],
  } as unknown as RepositoryView
  const result = (name: string, status: string, output: string) => ({
    name,
    command: name,
    status,
    exitCode: status === 'passed' ? 0 : 1,
    durationMs: 1000,
    output,
  })

  it('proves them as integration checks, reads that proof and shows the setup apart', async () => {
    api.post.mockResolvedValue(started('integration'))
    api.get.mockResolvedValue({
      proof: {
        kind: 'integration',
        status: 'done',
        setup: [result('unit', 'failed', 'setup output')],
        results: [result('e2e', 'passed', 'e2e output')],
        error: null,
      },
    })
    mount(<ProveChecks repo={integration} kind="integration" />)
    expect(screen.getByText('These integration checks have not been proven: e2e.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Prove these integration checks' }))

    expect(await screen.findByText('e2e output')).toBeTruthy()
    expect(screen.getByText(/Run first, so the integration checks find the project/)).toBeTruthy()
    expect(screen.getByText('setup output')).toBeTruthy()
    expect(api.post).toHaveBeenCalledWith(`${base}/checks/prove`, {
      checks: [{ name: 'e2e', command: 'pnpm test:e2e' }],
      kind: 'integration',
    })
    expect(api.get).toHaveBeenCalledWith(`${base}/checks/prove?kind=integration`)
  })

  it('shows nothing for a repository with no integration checks', () => {
    const none = { ...repo, integrationChecks: [], unprovenIntegrationChecks: [] }
    const { container } = mount(<ProveChecks repo={none as RepositoryView} kind="integration" />)

    expect(container.textContent).toBe('')
  })

  it('says in Portuguese which integration checks are not proven', () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    mount(<ProveChecks repo={integration} kind="integration" />)

    expect(screen.getByRole('button', { name: ptBR.doctor.proveIntegration })).toBeTruthy()
    expect(screen.getByText(ptBR.doctor.integrationUnprovenLine('e2e'))).toBeTruthy()
  })
})

describe('the doctor card with items the server really made', () => {
  const REPO = 'me/app'
  const url = 'https://github.com/me/app/blob/main/.factory/setup.json'
  const show = async (item: DoctorItem) => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    api.get.mockResolvedValue({
      fullName: REPO,
      at: '2026-11-13T12:00:00.000Z',
      publishMode: null,
      items: [item],
    })
    mount()
  }

  it('says a status from GitHub in Portuguese, with nothing of the English error', async () => {
    const what = triedOf('labels', { repo: REPO })
    const item = labelItem(
      REPO,
      unread(
        triedText(what),
        'GitHub answered 502 reading the labels of me/app: Bad Gateway',
        what,
      ),
    )
    await show(item)
    expect(
      await screen.findByText(
        'Não sei: ler os labels de me/app falhou (o GitHub respondeu 502: Bad Gateway). Nada é dado como certo sem ter sido lido.',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/GitHub answered/)).toBeNull()
  })

  it('says a recipe that is not JSON in Portuguese, with where it breaks', async () => {
    let problem: RecipeError | undefined
    try {
      parseRecipe(REPO, '{')
    } catch (error) {
      problem = error as RecipeError
    }
    await show(
      recipeItem(readOf({ problem: problem!.message, why: problem!.why, pending: [], url })),
    )
    const found = await screen.findByText(/não pode ser usado: ele não é um JSON válido/)
    expect(found.textContent).toMatch(/\((linha \d+, coluna \d+|posição \d+)\)$/)
    expect(screen.queryByText(/Expected|JSON at position/)).toBeNull()
  })
})

describe('the doctor in the language of the panel', () => {
  const events: DoctorReport = {
    fullName: 'me/app',
    at: '2026-11-13T12:00:00.000Z',
    publishMode: null,
    items: [
      {
        id: 'app_events',
        status: 'warn',
        cause:
          'The App does not subscribe to check_run, so GitHub never tells the factory about it.',
        repair: 'Turn the missing events on under "Subscribe to events" in the App settings.',
        canRepair: false,
        say: { code: 'app_events', values: { missing: 'check_run', owner: 'paulo' } },
      },
      {
        id: 'label',
        status: 'unknown',
        cause: 'Not known: reading the labels failed (502). Nothing is assumed to be fine.',
        repair: 'Check again in a moment.',
        canRepair: false,
        say: {
          code: 'unknown',
          values: {
            tried: 'reading the labels of me/app',
            what: 'labels',
            repo: 'me/app',
            error: '502',
          },
        },
      },
    ],
  }

  it('writes the cause and the repair in Portuguese from the code, with the values in them', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    api.get.mockResolvedValue(events)
    mount()
    const say = ptBR.doctor.say
    expect(
      await screen.findByText(say.app_events.cause({ missing: 'check_run', owner: 'paulo' })),
    ).toBeTruthy()
    expect(
      screen.getByText(say.app_events.repair({ missing: 'check_run', owner: 'paulo' }), {
        exact: false,
      }),
    ).toBeTruthy()
    // What was tried is said in Portuguese too, not copied from the server's English.
    expect(
      screen.getByText(
        'Não sei: ler os labels de me/app falhou (502). Nada é dado como certo sem ter sido lido.',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/reading the labels/)).toBeNull()
    expect(screen.queryByText(events.items[0]!.cause)).toBeNull()
    expect(say.app_events.cause({ missing: 'check_run' })).toContain('check_run')
    expect(say.app_events.repair({ owner: 'paulo' })).toContain('paulo')
  })

  it('says in Portuguese that the App is not installed, with the raw error left out', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    const error = 'the GitHub App is not installed on me/app'
    api.get.mockResolvedValue({
      ...events,
      items: [
        {
          id: 'label',
          status: 'unknown',
          cause: `Not known: reading the labels failed (${error}).`,
          repair: 'Check again in a moment.',
          canRepair: false,
          say: {
            code: 'unknown',
            values: {
              tried: 'reading the labels of me/app',
              what: 'labels',
              repo: 'me/app',
              error,
              errorKind: 'app_not_installed',
              errorRepo: 'me/app',
            },
          },
        },
      ],
    })
    mount()
    expect(await screen.findByText(/o GitHub App não está instalado em me\/app/)).toBeTruthy()
    expect(screen.queryByText(/is not installed/)).toBeNull()
  })

  it('shows the sentences the server sent for a report stored without codes', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    api.get.mockResolvedValue({
      ...events,
      items: events.items.map(({ say: _say, ...item }) => item),
    })
    mount()
    expect(await screen.findByText(events.items[0]!.cause)).toBeTruthy()
  })

  it('says why a blocked recipe cannot be used in Portuguese, with the parts in it', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    api.get.mockResolvedValue({
      ...events,
      items: [
        {
          id: 'recipe',
          status: 'blocked',
          cause:
            'me/app: .factory/setup.json on the default branch cannot be used: GitHub answered 502 reading it',
          repair:
            'Fix .factory/setup.json on the default branch: a run stops with the same reason.',
          canRepair: false,
          say: {
            code: 'recipe_problem',
            values: {
              problem:
                'me/app: .factory/setup.json on the default branch cannot be used: GitHub answered 502 reading it',
              kind: 'status',
              repo: 'me/app',
              path: '.factory/setup.json',
              detail: '502',
            },
          },
        },
      ],
    })
    mount()
    expect(
      await screen.findByText(
        'me/app: .factory/setup.json na branch padrão não pode ser usado: o GitHub respondeu 502 ao lê-lo',
      ),
    ).toBeTruthy()
  })

  it('has a Portuguese sentence of its own for every thing the doctor tries to read', () => {
    const values = new Proxy({}, { get: (_, key) => `<${String(key)}>` }) as Record<string, string>
    for (const code of DOCTOR_TRIED_CODES) {
      expect(ptBR.doctor.tried[code](values)).not.toBe(en.doctor.tried[code](values))
    }
  })

  it('has a Portuguese sentence of its own for every code', () => {
    for (const code of DOCTOR_SAY_CODES) {
      const values = new Proxy(
        { kind: 'status' },
        { get: (target, key) => (key in target ? (target as never)[key] : `<${String(key)}>`) },
      ) as Record<string, string>
      // Nothing to repair says nothing in either language.
      const noRepair = en.doctor.say[code].repair(values) === ''
      expect(ptBR.doctor.say[code].cause(values)).not.toBe(en.doctor.say[code].cause(values))
      if (!noRepair) {
        expect(ptBR.doctor.say[code].repair(values)).not.toBe(en.doctor.say[code].repair(values))
      }
    }
  })
})
