// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import Page from './page'

/** Answers the status read with `status`, or fails it when `status` is a number. */
function serveStatus(status: { configured: boolean; providers?: string[] } | number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') !== 'GET') throw new Error('the login page sends nothing (#1756)')
      return typeof status === 'number'
        ? new Response(JSON.stringify({ message: 'down' }), { status })
        : new Response(JSON.stringify(status), { status: 200 })
    }),
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  window.history.replaceState(null, '', '/login')
})

describe('the login page', () => {
  it('says no account is configured, naming what to set, and offers no text box (#1756)', async () => {
    serveStatus({ configured: false, providers: [] })
    const { container } = render(<Page />)
    const status = await screen.findByRole('status')
    expect(status.textContent).toBe(en.login.notConfigured)
    expect(status.textContent).toContain('FACTORY_OWNER_GITHUB_IDS')
    expect(status.textContent).toContain('FACTORY_PANEL_SECRET')
    expect(status.textContent).not.toContain('FACTORY_PANEL_TOKEN')
    expect(container.querySelector('input')).toBeNull()
  })

  it('offers only the configured accounts: no token field and no submit button', async () => {
    serveStatus({ configured: true, providers: ['github'] })
    const { container } = render(<Page />)
    expect(await screen.findByRole('link', { name: en.login.withGithub })).toBeTruthy()
    expect(container.querySelector('input, form')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says the status could not be read', async () => {
    serveStatus(500)
    render(<Page />)
    expect((await screen.findByRole('status')).textContent).toBe(en.login.statusFailed)
  })
})

describe('the login page in Portuguese', () => {
  it('labels its account buttons in Portuguese', async () => {
    serveStatus({ configured: true, providers: ['google'] })
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    render(
      <CopyProvider>
        <Page />
      </CopyProvider>,
    )
    expect(await screen.findByRole('link', { name: ptBR.login.withGoogle })).toBeTruthy()
  })

  it('explains the missing configuration in Portuguese', async () => {
    serveStatus({ configured: false })
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    render(
      <CopyProvider>
        <Page />
      </CopyProvider>,
    )
    expect((await screen.findByRole('status')).textContent).toBe(ptBR.login.notConfigured)
  })

  it('offers a button for each provider the server names, each starting its sign-in', async () => {
    serveStatus({ configured: true, providers: ['github', 'google'] })
    render(<Page />)
    const github = await screen.findByRole('link', { name: en.login.withGithub })
    expect(github.getAttribute('href')).toBe('/api/panel/auth/github/start')
    expect(screen.getByRole('link', { name: en.login.withGoogle }).getAttribute('href')).toBe(
      '/api/panel/auth/google/start',
    )
  })

  it('offers no provider button when the server names none', async () => {
    serveStatus({ configured: true, providers: [] })
    render(<Page />)
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(screen.queryByRole('link', { name: en.login.withGithub })).toBeNull()
  })

  it('lets the owner in with a provider', async () => {
    serveStatus({ configured: false, providers: ['github'] })
    render(<Page />)
    expect(await screen.findByRole('link', { name: en.login.withGithub })).toBeTruthy()
    expect(screen.queryByText(en.login.notConfigured)).toBeNull()
  })

  it('says an account that is not the owner cannot sign in, without echoing the code', async () => {
    window.history.replaceState(null, '', '/login?error=github_not_allowed')
    serveStatus({ configured: true, providers: ['github'] })
    render(<Page />)
    expect((await screen.findByRole('alert')).textContent).toBe(en.login.refused)
  })

  it('shows a generic failure for any other code it came back with', async () => {
    window.history.replaceState(null, '', '/login?error=github_<script>')
    serveStatus({ configured: true, providers: ['github'] })
    render(<Page />)
    expect((await screen.findByRole('alert')).textContent).toBe(en.login.providerFailed)
  })
})
