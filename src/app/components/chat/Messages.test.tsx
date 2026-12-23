// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { en } from '../../lib/copy/en'

import { Messages } from './Messages'

afterEach(cleanup)

const call = (toolName: string, state: string) => ({
  type: 'dynamic-tool',
  toolName,
  toolCallId: toolName,
  state,
  input: {},
  output: { secret: 'RAW' },
})

describe('a conversation as the owner reads it', () => {
  it('says what was looked at and done in a line, and never draws the tool or its data', async () => {
    render(
      <Messages
        running={false}
        model="Guia do Quadro"
        messages={[
          { id: 'u', role: 'user', parts: [{ type: 'text', text: 'e agora?' }] },
          {
            id: 'a',
            role: 'assistant',
            parts: [
              call('list_tasks', 'output-available'),
              call('retry_task', 'output-available'),
              { type: 'text', text: 'Pronto.' },
            ],
          },
        ]}
      />,
    )
    expect(screen.getByText(`${en.chat.looked}: ${en.activity.reads.list_tasks}`)).toBeDefined()
    expect(screen.getByText(`${en.chat.did}: ${en.activity.changes.retry_task}`)).toBeDefined()
    expect(await screen.findByText(/Pronto/)).toBeDefined()
    expect(screen.queryByText(/RAW/)).toBeNull()
    expect(screen.queryByText('list_tasks')).toBeNull()
  })

  it('says what the owner refused, and draws no empty bubble for a message that only called tools', () => {
    const { container } = render(
      <Messages
        running={false}
        model="x"
        messages={[{ id: 'a', role: 'assistant', parts: [call('approve_task', 'output-denied')] }]}
      />,
    )
    expect(
      screen.getByText(`${en.chat.refused}: ${en.activity.changes.approve_task}`),
    ).toBeDefined()
    expect(container.textContent).toBe(`${en.chat.refused}: ${en.activity.changes.approve_task}`)
  })

  const url = 'https://github.com/getloopscale/factory-sandbox/issues/42'
  const result = (state: string, reply = '') => (
    <Messages
      running={false}
      model="OpenRouter"
      messages={[
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { ...call('start_job', state), output: `Opened ${url} and started the factory on it.` },
            { type: 'text', text: reply },
          ],
        },
      ]}
    />
  )

  it('links the created issue when only the tool identifies it', () => {
    render(result('output-available'))
    expect(screen.getByRole('link').getAttribute('href')).toBe(url)
    expect(screen.queryByText(/and started the factory/)).toBeNull()
  })

  it('does not identify a failed call as a created issue', () => {
    render(result('output-error'))
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText(/issues\/42/)).toBeNull()
  })

  it.each([
    `${url}0`,
    `${url}/comments`,
    `https://example.org/?url=${url}`,
    `https://example.org/(${url})`,
  ])('keeps the verified link when the reply mentions %s', (other) => {
    render(result('output-available', `Created ${other}`))
    expect(
      screen.getByRole('link', { name: `${en.chat.issueCreated} ${url}` }).getAttribute('href'),
    ).toBe(url)
  })

  it('does not repeat an exact issue link in Markdown', async () => {
    render(result('output-available', `Created [issue #42](${url}).`))
    expect(await screen.findByText('issue #42')).toBeDefined()
    expect(screen.queryByText(en.chat.issueCreated, { exact: false })).toBeNull()
  })

  it('does not repeat the issue URL already in the reply', async () => {
    render(result('output-available', `Created ${url}`))
    expect(await screen.findAllByText(/issues\/42/)).toHaveLength(1)
  })

  const opened = (state: string) => (
    <Messages
      running={false}
      model="OpenRouter"
      messages={[
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { ...call('create_issue', state), output: `Opened ${url} without the factory label.` },
          ],
        },
      ]}
    />
  )

  it('links the issue opened without the factory label, with no reply from the model', () => {
    render(opened('output-available'))
    expect(
      screen.getByRole('link', { name: `${en.chat.issueCreated} ${url}` }).getAttribute('href'),
    ).toBe(url)
    expect(screen.getByText(new RegExp(en.activity.changes.create_issue))).toBeDefined()
  })

  it.each(['output-error', 'output-denied'])(
    'does not claim an issue was opened for a %s call',
    (state) => {
      render(opened(state))
      expect(screen.queryByRole('link')).toBeNull()
      expect(screen.queryByText(en.chat.issueCreated, { exact: false })).toBeNull()
    },
  )

  it('shows that an answer is coming', () => {
    render(
      <Messages
        running
        model="Guia da Saúde"
        messages={[{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'oi' }] }]}
      />,
    )
    expect(screen.getAllByText(/Guia da Saúde/).length).toBeGreaterThan(0)
  })
})
