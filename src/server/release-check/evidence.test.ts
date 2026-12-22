import { describe, expect, it } from 'vitest'

import { evidenceOf, evidenceView, isPng, SHOT_BYTES_MAX, unnamedShots } from './evidence'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const piece = { did: 'Opened it.', saw: 'An error.', url: 'https://s.example/x', shot: '01.png' }

describe('a screenshot the panel may serve', () => {
  it('is a PNG by its signature', () => {
    expect(isPng(PNG)).toBe(true)
  })

  it.each([
    ['another kind of file', Buffer.from('<html>not an image</html>')],
    ['the signature and nothing else', PNG.subarray(0, 8)],
    ['a PNG past the size kept', Buffer.concat([PNG, Buffer.alloc(SHOT_BYTES_MAX)])],
  ])('is not %s', (_name, bytes) => {
    expect(isPng(bytes)).toBe(false)
  })
})

describe('the evidence an agent answered', () => {
  it('names the kept screenshot of each piece by its row', () => {
    expect(evidenceOf('journey:release', 'step', [piece], new Map([['01.png', 7]]))).toEqual([
      {
        kind: 'step',
        by: 'journey:release',
        did: 'Opened it.',
        saw: 'An error.',
        url: 'https://s.example/x',
        shotId: 7,
      },
    ])
  })

  it('keeps a piece whose screenshot was not kept, without inventing one', () => {
    const [stored] = evidenceOf('explorer', 'step', [piece], new Map())

    expect(stored).not.toHaveProperty('shotId')
    expect(stored.saw).toBe('An error.')
  })

  it('leaves out what the agent did not say', () => {
    const only = { did: '', saw: 'An error.', url: '', shot: '' }

    expect(evidenceOf('reproduce:3', 'second_pass', [only], new Map())).toEqual([
      { kind: 'second_pass', by: 'reproduce:3', saw: 'An error.' },
    ])
  })

  it('redacts a secret an agent quoted', () => {
    const leaked = { ...piece, saw: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' }

    const [stored] = evidenceOf('explorer', 'step', [leaked], new Map())

    expect(stored.saw).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
  })
})

describe('the screenshots no piece names', () => {
  it('become pieces of their own, and the named ones do not repeat', () => {
    const kept = new Map([
      ['01.png', 7],
      ['02-extra.png', 8],
    ])

    expect(unnamedShots('journey:release', 'step', kept, [piece])).toEqual([
      { kind: 'step', by: 'journey:release', saw: 'Screenshot 02-extra.png', shotId: 8 },
    ])
  })
})

describe('what the panel shows of stored evidence', () => {
  it('shows a piece with every field it has, and null for the ones it lacks', () => {
    expect(
      evidenceView([
        { kind: 'step', by: 'explorer', did: 'x', saw: 'y', url: 'https://s.example', shotId: 4 },
        { kind: 'second_pass', by: 'reproduce:1', saw: 'the same' },
      ]),
    ).toEqual([
      { kind: 'step', by: 'explorer', did: 'x', saw: 'y', url: 'https://s.example', shotId: 4 },
      {
        kind: 'second_pass',
        by: 'reproduce:1',
        did: null,
        saw: 'the same',
        url: null,
        shotId: null,
      },
    ])
  })

  it('reads what a round stored before a pass was named', () => {
    expect(evidenceView([{ kind: 'second_pass', observed: 'the same failure' }])).toEqual([
      {
        kind: 'second_pass',
        by: null,
        did: null,
        saw: 'the same failure',
        url: null,
        shotId: null,
      },
    ])
  })

  it('leaves out an entry that says nothing, and never takes a screenshot that is not a row', () => {
    expect(evidenceView([{ kind: 'step' }, { saw: 'x', shotId: '9' }])).toEqual([
      { kind: 'step', by: null, did: null, saw: 'x', url: null, shotId: null },
    ])
  })
})
