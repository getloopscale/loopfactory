// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'

import type { PulseReport } from '../../../shared/panel'
import { CopyProvider } from '../../lib/copy'

import { StatusBar } from './StatusBar'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

const pulse: PulseReport = {
  deliveredLastHour: 0,
  deliveredLast24Hours: 0,
  leadTimeP50Minutes: null,
  queued: 3,
  working: 2,
}

function mount(language: 'en' | 'pt-BR') {
  window.localStorage.setItem('loopfactory.language', language)
  render(
    <CopyProvider>
      <MemoryRouter>
        <StatusBar pulse={pulse} waiting={4} wrong={0} setup="ready" />
      </MemoryRouter>
    </CopyProvider>,
  )
}

const cockpit = () =>
  screen.getAllByRole('link').find((link) => link.getAttribute('href') === '/cockpit')

describe('the status bar', () => {
  it('keeps a space between the working and the queued counts in English', () => {
    mount('en')
    expect(cockpit()?.textContent).toBe('2 working 3 queued')
  })

  it('keeps a space between the working and the queued counts in Portuguese', () => {
    mount('pt-BR')
    expect(cockpit()?.textContent).toBe('2 trabalhando 3 na fila')
  })

  it('still shows what waits for the owner', () => {
    mount('en')
    const inbox = screen.getAllByRole('link').find((link) => link.getAttribute('href') === '/inbox')
    expect(inbox?.textContent).toMatch(/4/)
  })
})
