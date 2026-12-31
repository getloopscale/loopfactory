// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { usePageWidth, useWidthClass } from './media'

afterEach(() => vi.unstubAllGlobals())

function screenOf(px: number) {
  const listeners = new Set<() => void>()
  let width = px
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => {
      const min = Number(/min-width: (\d+)px/.exec(query)?.[1])
      return {
        get matches() {
          return width >= min
        },
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      }
    }),
  )
  return {
    resize(next: number) {
      width = next
      for (const fn of listeners) fn()
    },
    listeners,
  }
}

describe('useWidthClass', () => {
  it.each([
    [390, 'compact'],
    [639, 'compact'],
    [640, 'medium'],
    [1023, 'medium'],
    [1024, 'expanded'],
    [1600, 'expanded'],
  ])('is %i pixels wide: %s', (px, expected) => {
    screenOf(px)
    expect(renderHook(() => useWidthClass()).result.current).toBe(expected)
  })

  it('follows the screen when it changes and lets go of it', () => {
    const screen = screenOf(390)
    const { result, unmount } = renderHook(() => useWidthClass())
    act(() => screen.resize(800))
    expect(result.current).toBe('medium')
    act(() => screen.resize(1200))
    expect(result.current).toBe('expanded')
    unmount()
    expect(screen.listeners.size).toBe(0)
  })

  it('takes a browser that cannot be asked as wide', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(renderHook(() => useWidthClass()).result.current).toBe('expanded')
  })
})

describe('usePageWidth', () => {
  // The guide takes 400 pixels beside the page, so with it open the page is wide only when the window
  // leaves the page the room it has at 1024 pixels with the guide closed.
  it.each([
    [1025, true, 'medium'],
    [1423, true, 'medium'],
    [1424, true, 'expanded'],
    [1025, false, 'expanded'],
  ] as const)(
    'a %i pixel window with the guide beside %s gives the page %s',
    (px, guide, expected) => {
      screenOf(px)
      const { result } = renderHook(() => usePageWidth(guide))
      expect(result.current).toBe(expected)
    },
  )

  it('follows the window when it is resized with the guide open', () => {
    const screen = screenOf(1500)
    const { result } = renderHook(() => usePageWidth(true))
    expect(result.current).toBe('expanded')
    act(() => screen.resize(1200))
    expect(result.current).toBe('medium')
  })
})
