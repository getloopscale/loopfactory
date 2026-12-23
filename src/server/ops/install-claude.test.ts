import { describe, expect, it, vi } from 'vitest'

import { CLAUDE_CODE_VERSION } from '../factory/harness-claude'
import { installClaude } from './install-claude'

describe('deploying Claude Code on the host', () => {
  const prefix = '/home/service/.local'

  it('skips installation at the pinned version', () => {
    const readVersion = vi.fn(() => `${CLAUDE_CODE_VERSION} (Claude Code)\n`)
    const install = vi.fn()
    installClaude(prefix, readVersion, install)
    expect(readVersion).toHaveBeenCalledWith(`${prefix}/bin/claude`)
    expect(install).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', undefined],
    ['the installed version differs', '1.0.0 (Claude Code)'],
  ])('installs the pinned Claude Code CLI when %s', (_, reported) => {
    const install = vi.fn()
    installClaude(prefix, () => reported, install)
    expect(install).toHaveBeenCalledWith([
      'i',
      '-g',
      '--prefix',
      prefix,
      `@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`,
    ])
  })
})
