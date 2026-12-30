// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClaudeLoginState } from '../../shared/panel'

import { ApiError } from '../lib/api'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import { ClaudeAccount } from './ClaudeAccount'

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn() }))
vi.mock('../lib/api', async (actual) => ({
  ...(await actual<typeof import('../lib/api')>()),
  ...api,
}))

const LINK = 'https://claude.ai/oauth/authorize?x=1'
const waiting: ClaudeLoginState = {
  status: 'waiting',
  url: LINK,
  expiresAt: '2026-11-06T10:00:00Z',
}

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({ status: 'idle' })
  api.post.mockReset()
  api.del.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.localStorage.removeItem(LANGUAGE_KEY)
})

const mount = () => {
  const onChanged = vi.fn()
  render(<ClaudeAccount onChanged={onChanged} />)
  return onChanged
}

describe('changing the Claude Code account from the panel', () => {
  it('offers to sign in with another account when nothing is going on', async () => {
    mount()
    expect(await screen.findByRole('button', { name: en.account.signInOther })).toBeTruthy()
  })

  it('shows the link to open once the login starts', async () => {
    api.post.mockResolvedValueOnce(waiting)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en.account.signInOther }))
    const link = await screen.findByRole('link', { name: en.account.claude.openLogin })
    expect(link.getAttribute('href')).toBe(LINK)
    expect(api.post).toHaveBeenCalledWith('/api/panel/claude/login')
  })

  it('picks up a login that was already waiting before the page was reloaded', async () => {
    api.get.mockResolvedValueOnce(waiting)
    mount()
    expect(await screen.findByRole('link', { name: en.account.claude.openLogin })).toBeTruthy()
  })

  it('sends the pasted code, clears the box and tells the page the account changed', async () => {
    api.get.mockResolvedValueOnce(waiting)
    api.post.mockResolvedValueOnce({ status: 'done' })
    const onChanged = mount()
    const box = await screen.findByRole('textbox', { name: en.account.claude.codeLabel })
    fireEvent.change(box, { target: { value: 'abc123#xyz' } })
    fireEvent.click(screen.getByRole('button', { name: en.account.claude.connect }))
    expect(await screen.findByText(en.account.claude.done)).toBeTruthy()
    expect(api.post).toHaveBeenCalledWith('/api/panel/claude/login/code', { code: 'abc123#xyz' })
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('cannot send an empty code', async () => {
    api.get.mockResolvedValueOnce(waiting)
    mount()
    const send = await screen.findByRole('button', { name: en.account.claude.connect })
    expect((send as HTMLButtonElement).disabled).toBe(true)
  })

  it('gives the login up on cancel', async () => {
    api.get.mockResolvedValueOnce(waiting)
    api.del.mockResolvedValueOnce({ status: 'idle' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en.account.cancel }))
    expect(await screen.findByRole('button', { name: en.account.signInOther })).toBeTruthy()
    expect(api.del).toHaveBeenCalledWith('/api/panel/claude/login')
  })

  it('shows the reason a login failed, and offers to try again', async () => {
    api.get.mockResolvedValueOnce({ status: 'error', message: 'O link expirou. Comece de novo.' })
    mount()
    expect((await screen.findByRole('alert')).textContent).toBe('O link expirou. Comece de novo.')
    expect(screen.getByRole('button', { name: en.account.tryAgain })).toBeTruthy()
  })

  it('shows a request that failed as an error, not as silence', async () => {
    api.post.mockRejectedValueOnce(new Error('panel session expired'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en.account.signInOther }))
    expect((await screen.findByRole('alert')).textContent).toBe('panel session expired')
  })

  it('says while the account is being checked', async () => {
    api.get.mockResolvedValueOnce({ status: 'checking' })
    mount()
    expect((await screen.findByRole('status')).textContent).toBe(
      en.account.checking(en.account.oneMinute),
    )
  })
})

describe('a caller who may not change the account', () => {
  const scopeText =
    'the key release check has the scope release_check; only the owner signed in with an account may do this'

  it('tells a caller who may not change the account that only the signed-in owner can', async () => {
    api.get.mockRejectedValue(new ApiError(`Access denied: ${scopeText}`, 403))
    mount()
    expect(await screen.findByText(en.account.claude.ownerOnly)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.account.signInOther })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/release_check/)).toBeNull()
  })

  it('says it in the language of the page', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    api.get.mockRejectedValue(new ApiError(`Access denied: ${scopeText}`, 403))
    render(<ClaudeAccount onChanged={vi.fn()} />, { wrapper: CopyProvider })
    expect(await screen.findByText(ptBR.account.claude.ownerOnly)).toBeTruthy()
    expect(screen.queryByText(/Access denied/)).toBeNull()
  })

  it('treats a refused action the same way, not as a failed login', async () => {
    api.post.mockRejectedValueOnce(new ApiError('Unauthorized', 401))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en.account.signInOther }))
    expect(await screen.findByText(en.account.claude.ownerOnly)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: en.account.tryAgain })).toBeNull()
  })

  it('still shows any other failed action as an error', async () => {
    api.post.mockRejectedValueOnce(new ApiError('claude is down', 500))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en.account.signInOther }))
    expect((await screen.findByRole('alert')).textContent).toBe('claude is down')
    expect(screen.getByRole('button', { name: en.account.tryAgain })).toBeTruthy()
  })
})

describe('a login opened while the account is checked', () => {
  const tick = () => act(() => vi.advanceTimersByTimeAsync(3000))

  it('asks again until the check ends, shows the result and tells the page', async () => {
    vi.useFakeTimers()
    api.get
      .mockResolvedValueOnce({ status: 'checking' })
      .mockResolvedValueOnce({ status: 'checking' })
      .mockResolvedValueOnce({ status: 'done' })
    const onChanged = mount()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByRole('status').textContent).toBe(en.account.checking(en.account.oneMinute))
    await tick()
    expect(onChanged).not.toHaveBeenCalled()
    await tick()
    expect(screen.getByText(en.account.claude.done)).toBeTruthy()
    expect(onChanged).toHaveBeenCalledTimes(1)
    await tick()
    expect(api.get).toHaveBeenCalledTimes(3)
  })

  it('shows a check that failed and stops asking', async () => {
    vi.useFakeTimers()
    api.get
      .mockResolvedValueOnce({ status: 'checking' })
      .mockResolvedValueOnce({ status: 'error', message: 'That account does not answer.' })
    const onChanged = mount()
    await act(() => vi.advanceTimersByTimeAsync(0))
    await tick()
    expect(screen.getByRole('alert').textContent).toBe('That account does not answer.')
    await tick()
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('stops asking once the page leaves', async () => {
    vi.useFakeTimers()
    api.get.mockResolvedValue({ status: 'checking' })
    mount()
    await act(() => vi.advanceTimersByTimeAsync(0))
    cleanup()
    await act(() => vi.advanceTimersByTimeAsync(9000))
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('does not ask while nothing is being checked', async () => {
    vi.useFakeTimers()
    api.get.mockResolvedValueOnce(waiting)
    mount()
    await act(() => vi.advanceTimersByTimeAsync(9000))
    expect(api.get).toHaveBeenCalledTimes(1)
  })
})

describe('starting again the tasks that waited for the account', () => {
  const done = async (answer: () => Promise<unknown>) => {
    api.get.mockResolvedValueOnce({ status: 'done' })
    api.post.mockImplementationOnce(answer)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en.retryWaiting.button }))
  }

  it('says how many tasks started', async () => {
    await done(() => Promise.resolve({ started: 3, skipped: 0 }))
    expect(await screen.findByText(en.retryWaiting.started(3))).toBeTruthy()
    expect(api.post).toHaveBeenCalledWith('/api/panel/retry-waiting')
  })

  it('says it in the singular for one task', async () => {
    await done(() => Promise.resolve({ started: 1, skipped: 0 }))
    expect(await screen.findByText(en.retryWaiting.started(1))).toBeTruthy()
  })

  it('says so when no task was waiting', async () => {
    await done(() => Promise.resolve({ started: 0, skipped: 0 }))
    expect(await screen.findByText(en.retryWaiting.none)).toBeTruthy()
  })

  it('shows why starting them failed', async () => {
    await done(() => Promise.reject(new Error('GitHub answered 401')))
    expect(await screen.findByText('GitHub answered 401')).toBeTruthy()
  })
})
