import { contrastRatio } from 'loopzero-ui'
import { describe, expect, it } from 'vitest'

import { loopscale } from './theme'

type Scale = Record<string, string>
const scales: Record<'light' | 'dark', Scale> = {
  light: loopscale.light as unknown as Scale,
  dark: loopscale.dark as unknown as Scale,
}

// The text the panel writes by hand, on the surfaces it writes it on. Body text needs 4.5.
const TEXT: [string, string][] = [
  ['foreground', 'background'],
  ['foreground', 'card'],
  ['foreground', 'muted'],
  ['muted-foreground', 'background'],
  ['muted-foreground', 'card'],
  ['destructive', 'background'],
  ['destructive', 'card'],
  // The setup count on the menu: a warning is text on a muted pill, a missing item is a filled pill.
  ['destructive-foreground', 'destructive'],
]
// Text on a filled control (a primary button, a nav tab) needs 3, as the library's own audit says.
const FILLED: [string, string][] = [['primary-foreground', 'primary']]

describe.each(['light', 'dark'] as const)('the panel palette in %s mode', (mode) => {
  const ratio = (a: string, b: string) => contrastRatio(scales[mode][a], scales[mode][b])!

  it.each(TEXT)('reads %s on %s at 4.5 or better', (foreground, background) => {
    expect(ratio(foreground, background)).toBeGreaterThanOrEqual(4.5)
  })

  it.each(FILLED)('reads %s on %s at 3 or better', (foreground, background) => {
    expect(ratio(foreground, background)).toBeGreaterThanOrEqual(3)
  })
})
