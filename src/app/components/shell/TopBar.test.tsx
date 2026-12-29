// @vitest-environment jsdom
import { ThemeProvider, builtinThemes } from 'loopzero-ui'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CopyProvider } from '../../lib/copy'
import { en } from '../../lib/copy/en'
import { ptBR } from '../../lib/copy/pt-BR'
import { GuideProvider } from '../../lib/guide-state'
import { WidthContext } from '../../lib/media'

import { inWork, TopBar } from './TopBar'

let t = ptBR
beforeEach(() => {
  window.localStorage.clear()
  window.localStorage.setItem('loopfactory.language', 'pt-BR')
  t = ptBR
  // The owner's system asks for dark, which is where every test of the theme starts.
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('prefers-color-scheme: dark'),
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const Where = () => <p aria-label="where">{useLocation().pathname}</p>

function mount(path: string) {
  render(
    <CopyProvider>
      <ThemeProvider themes={builtinThemes} defaultTheme="violet-forge" defaultMode="dark">
        <MemoryRouter initialEntries={[path]}>
          <TopBar />
          <Where />
        </MemoryRouter>
      </ThemeProvider>
    </CopyProvider>,
  )
}

describe('inWork', () => {
  it('is false for the chat and its conversations, true for everything else', () => {
    expect(inWork('/')).toBe(false)
    expect(inWork('/chat/abc')).toBe(false)
    for (const path of ['/engineering', '/inbox', '/tasks/3', '/setup'])
      expect(inWork(path)).toBe(true)
  })
})

describe('the bar on top', () => {
  it('selects the tab of where the owner is', () => {
    mount('/chat/abc')
    expect(screen.getByRole('tab', { name: t.topBar.chat }).getAttribute('aria-selected')).toBe(
      'true',
    )
    expect(screen.getByRole('tab', { name: t.topBar.work }).getAttribute('aria-selected')).toBe(
      'false',
    )
  })

  it('switches between light and dark', () => {
    mount('/')
    fireEvent.click(screen.getByRole('button', { name: t.topBar.lightTheme }))
    expect(screen.getByRole('button', { name: t.topBar.darkTheme })).toBeDefined()
  })
})

describe('the language switch', () => {
  it('switches the text of the bar and keeps the choice in localStorage', () => {
    mount('/')
    expect(screen.getByRole('button', { name: ptBR.topBar.lightTheme })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: ptBR.topBar.switchLanguage }))
    expect(window.localStorage.getItem('loopfactory.language')).toBe('en')
    expect(screen.getByRole('button', { name: en.topBar.lightTheme })).toBeDefined()
    expect(screen.getByRole('button', { name: en.topBar.switchLanguage })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.topBar.switchLanguage }))
    expect(window.localStorage.getItem('loopfactory.language')).toBe('pt-BR')
  })
})

describe('the work tab', () => {
  it('has a Portuguese name of its own', () => {
    mount('/engineering')
    expect(ptBR.topBar.work).not.toBe(en.topBar.work)
    expect(screen.getByRole('tab', { name: ptBR.topBar.work })).toBeDefined()
  })
})

describe('the way to the guide', () => {
  const ALL = '["board","plans","repositories","inbox","health","setup"]'

  const withGuide = (path: string, { open = false, seen = true } = {}) => {
    window.localStorage.clear()
    window.localStorage.setItem('loopfactory.language', 'pt-BR')
    if (open) window.localStorage.setItem('loopfactory.guide.open', '1')
    if (seen) window.localStorage.setItem('loopfactory.guide.seen', ALL)
    render(
      <CopyProvider>
        <GuideProvider>
          <ThemeProvider themes={builtinThemes} defaultTheme="violet-forge" defaultMode="dark">
            <MemoryRouter initialEntries={[path]}>
              <TopBar />
            </MemoryRouter>
          </ThemeProvider>
        </GuideProvider>
      </CopyProvider>,
    )
  }

  it('is there on the pages that have a guide, named after it, and opens it', () => {
    withGuide('/health')
    fireEvent.click(screen.getByRole('button', { name: t.topBar.openGuide('Guia da Saúde') }))
    expect(screen.getByRole('button', { name: t.topBar.closeGuide('Guia da Saúde') })).toBeDefined()
    expect(window.localStorage.getItem('loopfactory.guide.open')).toBe('1')
  })

  it('closes it when it is open', () => {
    withGuide('/inbox', { open: true })
    const button = screen.getByRole('button', {
      name: t.topBar.closeGuide('Guia da Caixa de entrada'),
    })
    expect(button.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button)
    expect(
      screen.getByRole('button', { name: t.topBar.openGuide('Guia da Caixa de entrada') }),
    ).toBeDefined()
    expect(window.localStorage.getItem('loopfactory.guide.open')).toBe('0')
  })

  it('is not there on the chat', () => {
    withGuide('/chat/abc')
    expect(screen.queryByRole('button', { name: /Guia/ })).toBeNull()
  })

  it('shows a dot until the owner has met the guide of that page', () => {
    const dot = () =>
      screen
        .getByRole('button', { name: t.topBar.openGuide('Guia da Configuração') })
        .querySelector('span[aria-hidden]')
    withGuide('/setup', { seen: false })
    expect(dot()).not.toBeNull()
    cleanup()
    withGuide('/setup')
    expect(dot()).toBeNull()
  })
})

describe('the bar on a phone', () => {
  it('has a menu button that asks the shell to open the menu, and has none when wide', () => {
    const onMenu = vi.fn()
    const bar = (width: 'compact' | 'expanded') => (
      <CopyProvider>
        <ThemeProvider themes={builtinThemes} defaultTheme="violet-forge" defaultMode="dark">
          <WidthContext.Provider value={width}>
            <MemoryRouter>
              <GuideProvider>
                <TopBar onMenu={onMenu} />
              </GuideProvider>
            </MemoryRouter>
          </WidthContext.Provider>
        </ThemeProvider>
      </CopyProvider>
    )
    const wide = render(bar('expanded'))
    expect(screen.queryByRole('button', { name: ptBR.topBar.openMenu })).toBeNull()
    wide.unmount()
    render(bar('compact'))
    fireEvent.click(screen.getByRole('button', { name: ptBR.topBar.openMenu }))
    expect(onMenu).toHaveBeenCalled()
  })
})

describe('the search of the bar', () => {
  it('opens the palette and says the key that does the same', () => {
    const onSearch = vi.fn()
    render(
      <CopyProvider>
        <ThemeProvider themes={builtinThemes} defaultTheme="violet-forge" defaultMode="dark">
          <MemoryRouter initialEntries={['/engineering']}>
            <TopBar onSearch={onSearch} />
          </MemoryRouter>
        </ThemeProvider>
      </CopyProvider>,
    )
    const button = screen.getByRole('button', { name: t.palette.open })
    expect(button.textContent).toContain(t.palette.key)
    fireEvent.click(button)
    expect(onSearch).toHaveBeenCalledOnce()
  })

  it('is not there for a page that has no palette', () => {
    mount('/engineering')
    expect(screen.queryByRole('button', { name: t.palette.open })).toBeNull()
  })
})

describe('what the factory is doing now', () => {
  const pulse = {
    deliveredLastHour: 0,
    deliveredLast24Hours: 0,
    leadTimeP50Minutes: null,
    queued: 0,
    working: 0,
  }

  const mountWithPulse = () =>
    render(
      <CopyProvider>
        <ThemeProvider themes={builtinThemes} defaultTheme="violet-forge" defaultMode="dark">
          <MemoryRouter initialEntries={['/']}>
            <TopBar pulse={pulse} />
          </MemoryRouter>
        </ThemeProvider>
      </CopyProvider>,
    )

  const factoryNow = () => screen.getByTitle(t.topBar.factoryNow)

  it('keeps a space between the working and the queued counts, in either language', () => {
    mountWithPulse()
    expect(factoryNow().textContent).toBe('0 trabalhando 0 na fila')
    fireEvent.click(screen.getByRole('button', { name: ptBR.topBar.switchLanguage }))
    t = en
    expect(factoryNow().textContent).toBe('0 working 0 queued')
  })
})
