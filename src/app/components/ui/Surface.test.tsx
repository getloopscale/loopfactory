// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Row, Surface } from './Surface'

afterEach(cleanup)

describe('Surface', () => {
  it('keeps the height of what it holds when it does not fill its parent (#1793)', () => {
    render(
      <Surface title="Questions">
        <p>body</p>
      </Surface>,
    )
    const block = screen.getByRole('region', { name: 'Questions' })
    expect(block.className).toContain('shrink-0')
    expect(block.className).not.toContain('flex-1')
  })

  it('gives up height when it fills its parent, so what is inside scrolls', () => {
    render(
      <Surface title="Conversation" fill>
        <p>body</p>
      </Surface>,
    )
    const block = screen.getByRole('region', { name: 'Conversation' })
    expect(block.className).not.toContain('shrink-0')
    expect(block.className).toContain('min-h-0')
    expect(block.className).toContain('flex-1')
  })
})

describe('Row', () => {
  it('cuts its title and meta with an ellipsis by default', () => {
    render(<Row title="A long title" meta="a long meta line" />)
    expect(screen.getByText('A long title').className).toContain('truncate')
    expect(screen.getByText('a long meta line').className).toContain('truncate')
  })

  it('wraps its title and meta when asked, so they can be read whole (#1818)', () => {
    render(<Row wrap title="A long title" meta="a long meta line" />)
    for (const text of ['A long title', 'a long meta line']) {
      const el = screen.getByText(text)
      expect(el.className).not.toContain('truncate')
      expect(el.className).toContain('break-words')
    }
  })
})
