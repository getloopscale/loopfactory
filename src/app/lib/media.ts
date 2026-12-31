import { createContext, useContext, useEffect, useState } from 'react'

/** How much room the screen gives: a phone, a tablet or a desk. */
export type WidthClass = 'compact' | 'medium' | 'expanded'

const MEDIUM = '(min-width: 640px)'
const EXPANDED = '(min-width: 1024px)'

function read(): WidthClass {
  // A browser with no way to ask is taken as wide.
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'expanded'
  if (window.matchMedia(EXPANDED).matches) return 'expanded'
  return window.matchMedia(MEDIUM).matches ? 'medium' : 'compact'
}

/** The one place that asks the window its width: `compact` under 640 pixels, `medium` under 1024, else `expanded`. */
export function useWidthClass(): WidthClass {
  const [width, setWidth] = useState<WidthClass>(read)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const lists = [window.matchMedia(MEDIUM), window.matchMedia(EXPANDED)]
    const update = () => setWidth(read())
    update()
    for (const list of lists) list.addEventListener('change', update)
    return () => {
      for (const list of lists) list.removeEventListener('change', update)
    }
  }, [])
  return width
}

/** The window that leaves a page beside the guide (400 pixels) the room it has at `EXPANDED` with the guide closed. */
const EXPANDED_WITH_GUIDE = '(min-width: 1424px)'

/**
 * The room the page itself has. The guide's column is taken from the window, so a page beside it is `expanded`
 * only from `EXPANDED_WITH_GUIDE`; under that it lays out as on a tablet instead of squeezing two panes.
 */
export function usePageWidth(guideBeside: boolean): WidthClass {
  const width = useWidthClass()
  const [roomy, setRoomy] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(EXPANDED_WITH_GUIDE).matches,
  )
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const list = window.matchMedia(EXPANDED_WITH_GUIDE)
    const update = () => setRoomy(list.matches)
    update()
    list.addEventListener('change', update)
    return () => list.removeEventListener('change', update)
  }, [])
  return guideBeside && width === 'expanded' && !roomy ? 'medium' : width
}

/** What the shell decided, for the pages under it; they never ask the window themselves. */
export const WidthContext = createContext<WidthClass>('expanded')

export const useWidth = (): WidthClass => useContext(WidthContext)

/** Whether the page runs as an installed app; it lives here because this file is the one that asks the window. */
export function standaloneQuery(): MediaQueryList | undefined {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)')
    : undefined
}
