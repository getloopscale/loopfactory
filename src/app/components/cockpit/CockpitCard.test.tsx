// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReturnReason } from '../../../shared/panel'
import { card } from '../../../test/cockpit-fixtures'
import { en } from '../../lib/copy/en'
import { ptBR } from '../../lib/copy/pt-BR'

import { AgentLine, waitLine } from './CockpitCard'

afterEach(cleanup)

const since = '2026-11-04T10:00:00Z'

describe('waitLine', () => {
  it('names the branch and the one check a task waits for', () => {
    const task = card({ waitingOnBase: { branch: 'workspace', checks: ['test'], since } })

    expect(waitLine(task, en)).toBe('Waits for workspace: 1 required check fails there too')
  })

  it('counts the checks when the base fails more than one', () => {
    const task = card({ waitingOnBase: { branch: 'workspace', checks: ['test', 'lint'], since } })

    expect(waitLine(task, en)).toBe('Waits for workspace: 2 required checks fail there too')
  })

  it('says why a failure repeats by itself and when', () => {
    const task = card({
      stage: 'failed',
      retryable: 'quota',
      retryAt: new Date(Date.now() + 2 * 3600_000 + 60_000).toISOString(),
    })

    expect(waitLine(task, en)).toBe(`${en.cockpit.retry.quota}, ${en.time.runsInHours(2)}`)
  })

  it('explains a deploy interruption and shows the retry on the next pass', () => {
    const task = card({ stage: 'failed', retryable: 'deploy', retryAt: new Date().toISOString() })

    expect(waitLine(task, en)).toBe(`A deploy interrupted the run, ${en.time.runsNextPass}`)
    expect(waitLine(task, ptBR)).toBe(`Um deploy interrompeu a execução, ${ptBR.time.runsNextPass}`)
  })

  it('says nothing for a failure that repeats at a time nobody set yet', () => {
    const task = card({ stage: 'failed', retryable: 'environment' })

    expect(waitLine(task, en)).toBe('')
  })

  it('says why work was sent back', () => {
    const task = card({ returned: { reason: 'review', at: since, note: null } })

    expect(waitLine(task, en)).toBe(en.cockpit.returned.review)
  })

  it('says only that work was sent back for a reason it has no words for', () => {
    const task = card({
      returned: { reason: 'something_new' as ReturnReason, at: since, note: null },
    })

    expect(waitLine(task, en)).toBe(en.cockpit.returned.other)
  })

  it('says the place of a queued task', () => {
    const task = card({
      stage: 'intake',
      queue: { position: 3, reasons: null, readiness: null },
    })

    expect(waitLine(task, en)).toBe('Place 3 in the queue')
  })

  it('says why a queued task does not start, next to its place (#2026)', () => {
    const stalled =
      '9 queued runs of acme/app, none started for 20 minutes: check that the workers are running'
    const queued = (position: number | null) =>
      card({ stage: 'intake', queue: { position, reasons: null, readiness: null, stalled } })

    expect(waitLine(queued(5), en)).toBe(`Place 5 in the queue, Not starting: ${stalled}`)
    expect(waitLine(queued(null), en)).toBe(`Not starting: ${stalled}`)
    expect(waitLine(queued(null), ptBR)).toBe(`Não começa: ${stalled}`)
  })

  it('says nothing for a queued task whose run has no place', () => {
    const task = card({
      stage: 'intake',
      queue: { position: null, reasons: null, readiness: null },
    })

    expect(waitLine(task, en)).toBe('')
  })

  it('says when the evaluation of its held configuration started', () => {
    const started = new Date(Date.now() - 67 * 60_000).toISOString()
    const task = card({ stage: 'pr', evaluation: { state: 'running', since: started } })

    expect(waitLine(task, en)).toBe('Evaluating its held configuration, started 1h ago')
    expect(waitLine(task, ptBR)).toBe('Avaliando a configuração retida, iniciada há 1h')
  })

  it('says the place of an evaluation that waits behind others', () => {
    const task = card({ stage: 'pr', evaluation: { state: 'waiting', position: 2 } })

    expect(waitLine(task, en)).toBe(
      'Waits for the evaluation of its held configuration, place 2 in line',
    )
  })

  it('says nothing for a task nothing holds', () => {
    expect(waitLine(card(), en)).toBe('')
  })
})

describe('AgentLine', () => {
  it('names the checks the factory runs', () => {
    render(<AgentLine task={card({ working: { step: 'checks', checks: ['lint', 'test'] } })} />)

    expect(screen.getByText(en.board.steps.checks)).toBeDefined()
    expect(screen.getByText('lint, test')).toBeDefined()
  })

  it('shows nothing for a task no agent touched', () => {
    const { container } = render(<AgentLine task={card()} />)

    expect(container.textContent).toBe('')
  })

  it('shows the agent that worked last with its model, and no step', () => {
    render(<AgentLine task={card({ lastAgent: { agent: 'claude-code', model: 'opus-9' } })} />)

    expect(screen.getByRole('img', { name: 'Claude Code' })).toBeDefined()
    expect(screen.getByText('opus-9')).toBeDefined()
    expect(screen.queryByText(en.board.steps.building)).toBeNull()
  })

  it('says the default model for an agent that reported none', () => {
    render(<AgentLine task={card({ lastAgent: { agent: 'codex', model: null } })} />)

    expect(screen.getByText(en.cockpit.defaultModel)).toBeDefined()
  })

  it('shows the agent at work with its model and the step it is in', () => {
    const task = card({
      working: { step: 'reviewing', agent: 'codex', model: 'gpt-9', attempt: 2 },
      lastAgent: { agent: 'claude-code', model: 'opus-9' },
    })

    render(<AgentLine task={task} />)

    expect(screen.getByRole('img', { name: 'Codex' })).toBeDefined()
    expect(screen.getByText('gpt-9')).toBeDefined()
    expect(screen.getByText('reviewing, round 2')).toBeDefined()
  })
})
