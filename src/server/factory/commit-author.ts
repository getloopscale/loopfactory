import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import { must } from './run-support'

/**
 * The author a repository wants on every commit the factory makes there (#1551), the owner say. The App's bot
 * stays committer: GitHub takes any author on a push, and records the commit as authored by this person and
 * committed by the App. The factory does not sign, so GitHub shows no Verified badge, as on its other commits.
 */
export type CommitAuthor = { name: string; email: string }

const EMAIL = /^[^\s@<>"\\]+@[^\s@<>"\\]+\.[^\s@<>"\\]+$/
const NOT_IN_NAME = /[\u0000-\u001f\u007f<>"\\]/

/** Why `author` cannot be a commit author, or nothing when it can. The panel shows the message as it is. */
export function commitAuthorProblem(author: CommitAuthor): string | undefined {
  const name = author.name.trim()
  if (name === '' || name.length > 100 || NOT_IN_NAME.test(author.name)) {
    return 'the commit author name must be one line of at most 100 characters, without < > " or \\'
  }
  if (author.email.length > 254 || !EMAIL.test(author.email)) {
    return `"${author.email}" is not an email address`
  }
  return undefined
}

const SHA = /^[0-9a-f]{7,64}$/

/**
 * Gives every outgoing commit `author`: what HEAD holds and none of `exclude` (the head GitHub has, the base, the
 * integration heads the run merged) nor any remote-tracking ref does. A commit already by `author` whose parents
 * stayed is kept as it is; any other is made again with the same tree, message, author date and parents (the
 * rewritten ones in place of theirs), so a merge the agent made by itself leaves with the right author too. The
 * committer is whatever `git` carries. Answers how many commits were made again. It runs after the agent's pass,
 * and the author is on this command line only, never anywhere the agent reads or writes.
 */
export async function rewriteAuthors(
  backend: SandboxBackend,
  git: string,
  author: CommitAuthor,
  exclude: string[],
): Promise<number> {
  const known: string[] = []
  for (const sha of new Set(exclude)) {
    if (!SHA.test(sha)) continue
    const there = await backend.execute(`${git} cat-file -e ${sha}^{commit}`)
    if (there.exitCode === 0) known.push(sha)
  }
  const listed = await must(
    backend,
    `${git} rev-list --reverse --topo-order --parents HEAD --not --remotes ${known.join(' ')}`,
  )
  const rewritten = new Map<string, string>()
  for (const line of listed.stdout.split('\n')) {
    const [sha, ...parents] = line.trim().split(' ').filter(Boolean)
    if (!sha) continue
    const shown = await must(
      backend,
      `${git} log -1 --date=raw --format=%an%x00%ae%x00%ad%x00%T ${sha}`,
    )
    const [name, email, date, tree] = shown.stdout.replace(/\n$/, '').split('\0')
    const mapped = parents.map((parent) => rewritten.get(parent) ?? parent)
    const moved = mapped.some((parent, i) => parent !== parents[i])
    if (!moved && name === author.name && email === author.email) continue
    const env = [
      `GIT_AUTHOR_NAME=${shellEscapePosix(author.name)}`,
      `GIT_AUTHOR_EMAIL=${shellEscapePosix(author.email)}`,
      `GIT_AUTHOR_DATE=${shellEscapePosix(date ?? '')}`,
    ].join(' ')
    const made = await must(
      backend,
      `${git} cat-file commit ${sha} | sed '1,/^$/d' | ${env} ${git} commit-tree ${tree} ${mapped.map((parent) => `-p ${parent}`).join(' ')}`,
    )
    rewritten.set(sha, made.stdout.trim())
  }
  if (rewritten.size === 0) return 0
  const head = (await must(backend, `${git} rev-parse HEAD`)).stdout.trim()
  const next = rewritten.get(head)
  if (!next) throw new Error(`the commits before ${head} were rewritten but not ${head} itself`)
  await must(backend, `${git} update-ref HEAD ${next} ${head}`)
  return rewritten.size
}
