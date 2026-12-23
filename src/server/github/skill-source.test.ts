import { it, expect } from 'vitest'
import { skillReader } from './skill-source'
const sha = 'a'.repeat(40)
const blob = 'b'.repeat(40)
const app = { installationToken: async () => ({ token: 'fake', expiresAt: new Date() }) }
it.each(['feature/branch', 'v1.0', sha])(
  'resolves %s once then reads objects by SHA',
  async (ref) => {
    const urls: string[] = []
    const reader = skillReader(app, async (url) => {
      urls.push(url)
      return Response.json(
        url.includes('/commits/')
          ? { sha }
          : url.includes('/trees/')
            ? {
                tree: [
                  { path: 'skills/x/SKILL.md', mode: '100644', type: 'blob', size: 1, sha: blob },
                ],
              }
            : { encoding: 'base64', content: 'eA==' },
      )
    })
    const commit = await reader.resolve('o/r', ref)
    expect(await reader.files('o/r', commit, ['skills'])).toEqual({ 'skills/x/SKILL.md': 'x' })
    expect(urls.map((url) => url.split('/o/r/')[1])).toEqual([
      'commits/' + encodeURIComponent(ref),
      'git/trees/' + sha + '?recursive=1',
      'git/blobs/' + blob,
    ])
  },
)
it('refuses partial trees and failed ref reads', async () => {
  const reader = skillReader(app, async (url) =>
    url.includes('trees')
      ? Response.json({ truncated: true })
      : new Response(null, { status: 404 }),
  )
  await expect(reader.files('o/r', sha, ['skills'])).rejects.toThrow(/Incomplete/)
  await expect(reader.resolve('o/r', 'gone')).rejects.toThrow(/404/)
})
