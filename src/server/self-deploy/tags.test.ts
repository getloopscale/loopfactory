import { expect, it } from 'vitest'
import { versionWindow } from './tags'

const sha = 'a'.repeat(40)
const ref = (tag: string, commit = sha) => commit + '\trefs/tags/' + tag
it('orders plain semver numerically and prefers the peeled commit regardless of line order', () => {
  const peeled = 'b'.repeat(40)
  expect(
    versionWindow(
      [
        ref('v0.26.9'),
        ref('pre/x'),
        ref('v1.0.0-rc.1'),
        ref('v1.0.0+build'),
        ref('v01.2.3'),
        ref('v0.27.0^{}', peeled),
        ref('v0.26.10'),
        ref('v0.27.0'),
      ].join('\n'),
    ),
  ).toEqual([
    { tag: 'v0.27.0', commit: peeled },
    { tag: 'v0.26.10', commit: sha },
    { tag: 'v0.26.9', commit: sha },
  ])
})
it('excludes the eleventh version from both gate and deploy selection', () => {
  const tags = versionWindow(Array.from({ length: 11 }, (_, i) => ref('v1.0.' + i)).join('\n'))
  expect(tags).toHaveLength(10)
  expect(tags.at(-1)?.tag).toBe('v1.0.1')
})
it('rejects malformed or incomplete tag reads', () => {
  expect(() => versionWindow('bad')).toThrow()
  expect(() => versionWindow(ref('v1.0.0^{}'))).toThrow()
})
