// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { en } from '../../lib/copy/en'

import { Crew, sameModel } from './Crew'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const roles = ['planner', 'builder', 'reviewer', 'security', 'merger']
const everyRole = <T,>(value: T) => Object.fromEntries(roles.map((r) => [r, value]))

function show(models: unknown, chosenModel: Record<string, string | null> = everyRole(null)) {
  const view = {
    settings: { effective: { ...everyRole('codex'), builder: 'claude-code' }, chosenModel },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async (url: string) =>
        new Response(JSON.stringify(url.endsWith('/models') ? { models } : view)),
    ),
  )
  render(
    <MemoryRouter>
      <Crew />
    </MemoryRouter>,
  )
}

describe('the crew and the model of each role', () => {
  it('names the model of the agent the role uses now, never one of another agent', async () => {
    show({
      builder: { 'claude-code': 'claude-sonnet-5-5', codex: 'gpt-6.1-sol' },
      reviewer: { 'claude-code': 'claude-sonnet-5-5' },
    })
    await screen.findByText('claude-sonnet-5-5')
    expect(screen.queryByText('gpt-6.1-sol')).toBeNull()
    // Four roles use codex, which reported nothing for the reviewer, planner, security or merger.
    expect(screen.getAllByText(en.cockpit.modelUnknown)).toHaveLength(4)
  })

  it('shows the model the owner chose over the reported one', async () => {
    show(
      { builder: { 'claude-code': 'claude-sonnet-5-5' } },
      { ...everyRole(null), builder: 'opus' },
    )
    await screen.findByText('opus')
    expect(screen.queryByText('claude-sonnet-5-5')).toBeNull()
    expect(screen.getByText(en.cockpit.crew.ranWith('claude-sonnet-5-5'))).toBeTruthy()
  })

  it('says so when the last passes ran on another model than the one chosen (#1964)', async () => {
    show({ planner: { codex: 'claude-opus-5-5' } }, { ...everyRole(null), planner: 'sonnet' })
    await screen.findByText('sonnet')
    await screen.findByText(en.cockpit.crew.ranWith('claude-opus-5-5'))
  })

  it('shows only the choice when the last passes ran on it', async () => {
    show({ planner: { codex: 'claude-sonnet-5-5' } }, { ...everyRole(null), planner: 'sonnet' })
    await screen.findByText('sonnet')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByText(/last passes ran on/)).toBeNull()
  })
})

describe('sameModel', () => {
  it('matches a chosen alias with the full id the agent reports, and nothing else', () => {
    expect(sameModel('sonnet', 'claude-sonnet-5-5')).toBe(true)
    expect(sameModel('gpt-6.1-sol', 'gpt-6.1-sol')).toBe(true)
    expect(sameModel('sonnet', 'claude-opus-5-5')).toBe(false)
  })
})
