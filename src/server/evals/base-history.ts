import type { SandboxBackend } from 'loopzero-agents/sandbox'

import { StageFailure } from '../factory/run-support'

/** How long the rewrite and prune of a clone's history may take: a gc of a large repository outlasts the sandbox's
 * default command limit. */
export const HISTORY_MS = 10 * 60_000

/**
 * Leaves a case's clone with the history of its base and nothing after it. The clone is of the repository as it is
 * today, so its branches and tags hold work merged after the base, the case's own answer among them: the agents of a
 * case read `origin/main` or a tag and find the issue already resolved, which no task saw when it ran. Every ref but
 * the case's branch is moved to where it meets the base (a tag that is not in the base is deleted, since a tag that
 * moves names another release), a ref that never meets it is deleted, and the commits no ref reaches any more are
 * pruned, so neither `git log --all` nor a reflog brings them back. A symbolic ref follows the ref it names.
 */
export async function keepOnlyBaseHistory(
  backend: SandboxBackend,
  repoDir: string,
  baseSha: string,
  branch: string,
): Promise<void> {
  const git = `git -C ${repoDir}`
  const script = [
    `${git} for-each-ref --format='%(refname) %(symref)' | while read -r ref target; do`,
    `  [ "$ref" = "refs/heads/${branch}" ] && continue`,
    '  [ -n "$target" ] && continue',
    '  case "$ref" in',
    `    refs/tags/*) ${git} merge-base --is-ancestor "$ref" ${baseSha} || ${git} update-ref -d "$ref" || exit 1 ;;`,
    `    *) met=$(${git} merge-base "$ref" ${baseSha} || true)`,
    `       if [ -n "$met" ]; then ${git} update-ref "$ref" "$met" || exit 1; else ${git} update-ref -d "$ref" || exit 1; fi ;;`,
    '  esac',
    'done',
    `${git} reflog expire --expire=now --all`,
    `${git} gc --prune=now --quiet`,
  ].join('\n')
  const command = `set -e\n${script}`
  const result = await backend.execute(command, { timeoutMs: HISTORY_MS })
  if (result.exitCode !== 0) {
    const output = (result.stderr || result.stdout).trim().slice(-500)
    throw new StageFailure(`\`${command}\` exited ${result.exitCode}: ${output}`)
  }
}
