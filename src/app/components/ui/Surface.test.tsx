// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Surface } from './Surface'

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
