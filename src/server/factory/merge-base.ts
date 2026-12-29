import type { SandboxBackend } from 'loopzero-agents/sandbox'

import { must } from './run-support'

/** What merging the integration branch into the work branch left: a merge, nothing to merge, or a conflict. */
export type BaseMerge = { merged: true } | { upToDate: true } | { conflicts: string[] }

/**
 * Merges `baseSha` (the head of the integration branch the run cloned) into the branch checked out, the
 * factory's own git step: no agent runs it. `git` is the command prefix that carries the commit identity. A
 * conflict is aborted, so the branch stays as it was, and its files are named; any other refusal throws
 * what git said.
 */
export async function mergeIntegration(
  backend: SandboxBackend,
  git: string,
  baseSha: string,
): Promise<BaseMerge> {
  const before = (await must(backend, `${git} rev-parse HEAD`)).stdout.trim()
  const merged = await backend.execute(`${git} merge --no-edit ${baseSha}`)
  if (merged.exitCode !== 0) {
    const unmerged = await must(backend, `${git} diff --name-only --diff-filter=U`)
    const conflicts = unmerged.stdout.split('\n').filter((file) => file !== '')
    if (conflicts.length === 0) {
      const said = (merged.stderr || merged.stdout).trim().slice(-500)
      throw new Error(`git merge of ${baseSha} exited ${merged.exitCode}: ${said}`)
    }
    const unresolved = await keepBothAdditions(backend, git, conflicts)
    if (unresolved.length === 0) {
      await must(backend, `${git} commit --no-edit`)
      return { merged: true }
    }
    await must(backend, `${git} merge --abort`)
    return { conflicts: unresolved }
  }
  const after = (await must(backend, `${git} rev-parse HEAD`)).stdout.trim()
  return after === before ? { upToDate: true } : { merged: true }
}

/** What `heldByBase` prints after a listing git finished. */
const LISTED = 'listed'

/**
 * Whether the integration branch at `baseSha` already holds the work checked out, so the work has no change of its
 * own (#1804): every commit of the work that is not a merge has an equivalent patch in `baseSha` (git would drop it
 * as already applied), or the work's tree is the tree of `baseSha`. A work branch already left at `baseSha` is held.
 */
export async function heldByBase(
  backend: SandboxBackend,
  git: string,
  baseSha: string,
): Promise<boolean> {
  // The work's commits with no equivalent patch in `baseSha`. Only a listing git finished counts: the marker after it
  // tells an empty answer from one that never ran.
  const own = await backend.execute(
    `${git} rev-list --no-merges --right-only --cherry-pick ${baseSha}...HEAD && echo ${LISTED}`,
  )
  if (own.exitCode === 0 && own.stdout.trim() === LISTED) return true
  const trees = await backend.execute(`${git} rev-parse ${baseSha}^{tree} HEAD^{tree}`)
  const [base, work, ...rest] = trees.stdout.split('\n').filter((line) => line !== '')
  return (
    trees.exitCode === 0 &&
    rest.length === 0 &&
    base !== undefined &&
    /^[0-9a-f]{40,64}$/.test(base) &&
    base === work
  )
}

/**
 * What rebasing the work branch onto the integration branch left: the rebased work (with the files a resolver
 * settled, none when git and `keepBothAdditions` did it all), nothing to rebase, or a conflict nobody resolved.
 */
export type BaseRebase =
  { rebased: true; resolved: string[] } | { upToDate: true } | { conflicts: string[] }

/**
 * Resolves the conflicts of one commit a rebase stopped on, in place: it stages each file and commits nothing.
 * `commit` is the work commit being replayed; `files` are the conflicts git and `keepBothAdditions` left.
 */
export type RebaseResolver = (stop: { commit: string; files: string[] }) => Promise<void>

/**
 * Rebases the work branch checked out onto `baseSha` (the head of the integration branch), for a repository whose
 * owner keeps the merge and merges with a rebase (#1611): the work's commits are replayed one by one on that head,
 * so the branch never holds a merge commit. Merge commits the branch already had are dropped, as `git rebase` does.
 * A commit that stops on a conflict is first resolved as a merge is (`keepBothAdditions`); what needs judgement goes
 * to `resolve`, commit by commit. A conflict left unresolved, or with no resolver, aborts the rebase, so the branch
 * stays as it was, and its files are named; any other refusal throws what git said.
 */
export async function rebaseIntegration(
  backend: SandboxBackend,
  git: string,
  baseSha: string,
  resolve?: RebaseResolver,
): Promise<BaseRebase> {
  const held = await backend.execute(`${git} merge-base --is-ancestor ${baseSha} HEAD`)
  if (held.exitCode === 0) return { upToDate: true }
  const resolved: string[] = []
  // No editor opens for a message: a replayed commit keeps its own.
  let step = await backend.execute(`${git} -c core.editor=true rebase ${baseSha}`)
  while (step.exitCode !== 0) {
    const conflicts = await unmergedFiles(backend, git)
    if (conflicts.length === 0) {
      const said = (step.stderr || step.stdout).trim().slice(-500)
      if (await rebasing(backend, git)) await backend.execute(`${git} rebase --abort`)
      throw new Error(`git rebase onto ${baseSha} exited ${step.exitCode}: ${said}`)
    }
    const unresolved = await keepBothAdditions(backend, git, conflicts)
    if (unresolved.length > 0) {
      if (!resolve) return abortRebase(backend, git, unresolved)
      const commit = (await must(backend, `${git} rev-parse REBASE_HEAD`)).stdout.trim()
      await resolve({ commit, files: unresolved })
      const left = await unmergedFiles(backend, git)
      if (left.length > 0) return abortRebase(backend, git, left)
      resolved.push(...unresolved)
    }
    // A resolution that leaves the commit empty (the base already had its change) drops it.
    const staged = await backend.execute(`${git} diff --cached --quiet`)
    step = await backend.execute(
      staged.exitCode === 0
        ? `${git} -c core.editor=true rebase --skip`
        : `${git} -c core.editor=true rebase --continue`,
    )
  }
  return { rebased: true, resolved: [...new Set(resolved)] }
}

async function unmergedFiles(backend: SandboxBackend, git: string): Promise<string[]> {
  const unmerged = await must(backend, `${git} diff --name-only --diff-filter=U`)
  return unmerged.stdout.split('\n').filter((file) => file !== '')
}

/** Whether a rebase is in progress in the checkout. */
async function rebasing(backend: SandboxBackend, git: string): Promise<boolean> {
  const dir = await backend.execute(
    `d=$(${git} rev-parse --absolute-git-dir) && { test -d "$d/rebase-merge" || test -d "$d/rebase-apply"; }`,
  )
  return dir.exitCode === 0
}

async function abortRebase(
  backend: SandboxBackend,
  git: string,
  conflicts: string[],
): Promise<{ conflicts: string[] }> {
  await must(backend, `${git} rebase --abort`)
  return { conflicts }
}

const SAFE_PATH = /^[\w./@+-]+$/

/** Whether every line of `ancestor` is in `side`, in order: the side only added lines. */
export function onlyAdds(ancestor: string[], side: string[]): boolean {
  let at = 0
  for (const line of side) if (at < ancestor.length && line === ancestor[at]) at += 1
  return at === ancestor.length
}

/**
 * Resolves, in the merge in progress, the conflicts that need no judgement: a Markdown file (a changelog's
 * `[Unreleased]` section, a list of error codes) whose two sides both only added lines to the common
 * ancestor, which keeps both additions. Any other conflict is left as git left it. Answers the files still in
 * conflict; the caller commits the merge only when none is.
 */
async function keepBothAdditions(
  backend: SandboxBackend,
  git: string,
  conflicts: string[],
): Promise<string[]> {
  // Nothing is written until every file is known to be resolvable: a merge that is left half resolved cannot
  // be aborted, and one conflict that needs judgement sends the whole merge to the agent anyway.
  for (const file of conflicts) {
    if (!(await onlyAppended(backend, git, file))) return conflicts
  }
  for (const file of conflicts) await keepBoth(backend, git, file)
  return []
}

/** Whether `file` is Markdown that both sides only added lines to, so keeping both sides loses nothing. */
async function onlyAppended(backend: SandboxBackend, git: string, file: string): Promise<boolean> {
  if (!SAFE_PATH.test(file) || !file.endsWith('.md')) return false
  const stage = async (n: number) => {
    const shown = await backend.execute(`${git} show :${n}:${file}`)
    return shown.exitCode === 0 ? shown.stdout : undefined
  }
  const [base, ours, theirs] = [await stage(1), await stage(2), await stage(3)]
  if (base === undefined || ours === undefined || theirs === undefined) return false
  const lines = (text: string) => text.split('\n')
  return onlyAdds(lines(base), lines(ours)) && onlyAdds(lines(base), lines(theirs))
}

/** Writes `file` with both sides' additions, in the mode git recorded for our side, and stages it. */
async function keepBoth(backend: SandboxBackend, git: string, file: string): Promise<void> {
  await must(
    backend,
    `dir=$(mktemp -d) && ` +
      `mode=$(${git} ls-files -u -- ${file} | grep -F ' 2' | head -n 1 | cut -d' ' -f1) && ` +
      `${git} show :2:${file} > $dir/2 && ${git} show :1:${file} > $dir/1 && ` +
      `${git} show :3:${file} > $dir/3 && git merge-file --union -p $dir/2 $dir/1 $dir/3 > $dir/0 && ` +
      `blob=$(${git} hash-object -w $dir/0) && ${git} update-index --cacheinfo $mode,$blob,${file} && ` +
      `${git} checkout-index -f -- ${file}; code=$?; rm -rf $dir; exit $code`,
  )
}

/** How a send-back for a conflict with the integration branch begins; the run finds its note by it. */
export const CONFLICT_NOTE_OPENING = 'The pull request conflicts with '

/**
 * The files `baseSha` would conflict in if merged into the checked-out branch, as git itself decides it
 * (`merge-tree`, which also reports renames and a directory against a file), and nothing is changed. A clean
 * merge lists none; a refusal that is not a conflict throws what git said.
 */
export async function conflictingFiles(
  backend: SandboxBackend,
  git: string,
  baseSha: string,
): Promise<string[]> {
  const tree = await backend.execute(
    `${git} merge-tree --write-tree --name-only --no-messages -z HEAD ${baseSha}`,
  )
  if (tree.exitCode === 0) return []
  if (tree.exitCode !== 1) {
    throw new Error(`git merge-tree exited ${tree.exitCode}: ${tree.stderr.trim().slice(-500)}`)
  }
  const [, ...names] = tree.stdout.split('\0')
  const files = [...new Set(names.filter((name) => name !== ''))]
  // git exits 1 for a conflict and also for a commit it cannot merge; only a conflict names files.
  if (files.length === 0) {
    throw new Error(`git merge-tree found no conflict to name: ${tree.stderr.trim().slice(-500)}`)
  }
  return files
}

const PATH_MAX = 200

/**
 * `note` with the files in conflict after it, never longer than `max`: a long path keeps its end, a list that
 * does not fit says how many more there are, and the instructions in `note` are never cut.
 */
export function withConflictFiles(note: string, files: string[], max = 4_000): string {
  if (files.length === 0) return note
  const head = `${note} Files in conflict:`
  const paths = files.map((file) =>
    file.length > PATH_MAX ? `…${file.slice(file.length - PATH_MAX + 1)}` : file,
  )
  let text = head
  let listed = 0
  for (const path of paths) {
    const more = paths.length - listed - 1
    const reserve = more > 0 ? ` and ${more} more`.length : 0
    const next = `${text}${listed === 0 ? ' ' : ', '}${path}`
    if (next.length + reserve > max) break
    text = next
    listed += 1
  }
  if (listed === 0) return note.length <= max ? note : note.slice(0, max)
  return listed < paths.length ? `${text} and ${paths.length - listed} more` : text
}

/**
 * What is wrong with a merge commit a merge agent left (#227), one sentence for each, naming the file. Nothing
 * may stay unmerged or hold a conflict marker, and the commit must have exactly the work commit and the head of
 * the integration branch as its parents, in that order. An empty list means the result may be reviewed.
 */
export async function resolutionProblems(
  backend: SandboxBackend,
  git: string,
  merge: { work: string; base: string },
): Promise<string[]> {
  const unmerged = await must(backend, `${git} diff --name-only --diff-filter=U`)
  const stillUnmerged = unmerged.stdout.split('\n').filter((f) => f !== '')
  // With a file unmerged there is no merge commit to read yet.
  if (stillUnmerged.length > 0) return stillUnmerged.map((file) => `${file} is still unmerged`)
  const problems: string[] = []
  const dirty = await must(backend, `${git} status --porcelain`)
  for (const line of dirty.stdout.split('\n').filter((l) => l !== '')) {
    problems.push(`${line.slice(3)} is not committed`)
  }
  const parents = (await must(backend, `${git} rev-list --parents -n 1 HEAD`)).stdout
    .trim()
    .split(/\s+/)
    .slice(1)
  if (parents.length !== 2 || parents[0] !== merge.work || parents[1] !== merge.base) {
    problems.push(
      `the commit is not a merge of ${merge.base.slice(0, 7)} into ${merge.work.slice(0, 7)}: its parents are ${parents.map((p) => p.slice(0, 7)).join(', ') || 'none'}`,
    )
  }
  // `git diff --check` names a conflict marker in a line the merge added, by file and line.
  const marked = await backend.execute(`${git} diff --check ${merge.work} HEAD`)
  for (const line of `${marked.stdout}\n${marked.stderr}`.split('\n')) {
    const found = /^(.+?):\d+: leftover conflict marker/.exec(line)
    if (found) problems.push(`${found[1]} still has a conflict marker`)
  }
  return [...new Set(problems)]
}

/**
 * What is wrong with work a rebase onto `base` left (#1611), one sentence for each: a rebase still in progress, a
 * file unmerged or uncommitted, a head that does not hold `base`, a merge commit between `base` and the head, or a
 * conflict marker a replayed commit added. An empty list means the result may be checked and reviewed.
 */
export async function rebaseProblems(
  backend: SandboxBackend,
  git: string,
  rebase: { base: string },
): Promise<string[]> {
  const problems: string[] = []
  if (await rebasing(backend, git)) problems.push('the rebase is still in progress')
  for (const file of await unmergedFiles(backend, git)) problems.push(`${file} is still unmerged`)
  const dirty = await must(backend, `${git} status --porcelain`)
  for (const line of dirty.stdout.split('\n').filter((l) => l !== '')) {
    problems.push(`${line.slice(3)} is not committed`)
  }
  const held = await backend.execute(`${git} merge-base --is-ancestor ${rebase.base} HEAD`)
  if (held.exitCode !== 0) problems.push(`the head does not hold ${rebase.base.slice(0, 7)}`)
  else {
    const merges = (await must(backend, `${git} rev-list --merges ${rebase.base}..HEAD`)).stdout
      .split('\n')
      .filter((sha) => sha !== '')
    for (const sha of merges) problems.push(`${sha.slice(0, 7)} is a merge commit`)
  }
  const marked = await backend.execute(`${git} diff --check ${rebase.base} HEAD`)
  for (const line of `${marked.stdout}\n${marked.stderr}`.split('\n')) {
    const found = /^(.+?):\d+: leftover conflict marker/.exec(line)
    if (found) problems.push(`${found[1]} still has a conflict marker`)
  }
  return [...new Set(problems)]
}
