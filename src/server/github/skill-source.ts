import { gated } from './rate-limit'
import type { FetchLike, GithubApp } from './app'
import {
  INVALID_CHECKOUT_FILE,
  MAX_BYTES,
  MAX_FILES,
  regularSkillBlob,
} from '../factory/skill-source'

/** A ref is read once. Every subsequent tree and file read is by immutable object id. */
export function skillReader(app: Pick<GithubApp, 'installationToken'>, request: FetchLike = fetch) {
  const read = gated(request)
  async function get(repo: string, path: string) {
    const { token } = await app.installationToken(repo)
    const response = await read('https://api.github.com/repos/' + repo + path, {
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
    })
    if (!response.ok)
      throw new Error('GitHub could not read the skill source (' + response.status + ')')
    return response.json()
  }
  return {
    async resolve(repo: string, ref: string): Promise<string> {
      const { sha } = await get(repo, '/commits/' + encodeURIComponent(ref))
      if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid source commit')
      return sha
    },
    async files(
      repo: string,
      sha: string,
      roots: string[],
      origin: 'registered' | 'checkout' = 'registered',
    ): Promise<Record<string, string>> {
      const { tree, truncated } = await get(repo, '/git/trees/' + sha + '?recursive=1')
      if (truncated) throw new Error('Incomplete GitHub tree')
      const files: Record<string, string> = {}
      let bytes = 0
      for (const item of tree) {
        if (
          item.type === 'tree' ||
          !roots.some((root) => !root || item.path.startsWith(root + '/'))
        )
          continue
        if (Object.keys(files).length >= MAX_FILES)
          throw new Error('Skill source exceeds the file or byte limit')
        if (!regularSkillBlob(item.type, item.mode, item.path)) {
          if (origin === 'registered') throw new Error('Invalid file in skill source')
          files[item.path] = INVALID_CHECKOUT_FILE
          continue
        }
        if (!Number.isSafeInteger(item.size) || item.size < 0 || !/^[a-f0-9]{40}$/.test(item.sha))
          throw new Error('Invalid file in skill source')
        if ((bytes += item.size) > MAX_BYTES)
          throw new Error('Skill source exceeds the file or byte limit')
        const blob = await get(repo, '/git/blobs/' + item.sha)
        const body = Buffer.from(blob.content, 'base64')
        if (blob.encoding !== 'base64' || body.length !== item.size)
          throw new Error('Incomplete skill file')
        files[item.path] = body.toString()
      }
      return files
    },
  }
}
export type SkillReader = ReturnType<typeof skillReader>
