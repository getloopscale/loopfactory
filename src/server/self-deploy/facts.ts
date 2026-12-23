import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { desc, eq, inArray } from 'drizzle-orm'

import type { Database } from '../db'
import { selfDeployAttempt } from '../db/schema'
import type { GithubApi } from '../github/pulls'

import {
  deployable,
  ENDED_OUTCOMES,
  nextGate,
  SELF_DEPLOY_WINDOW,
  type Candidate,
  type DeployFacts,
  type SelfDeployMode,
} from './decide'
import { deployRemote } from './deploy'

/** Reads what `decide.ts` decides over, and decides nothing. Nothing it reads comes from an earlier pass's progress. */

/** A release of the factory: a plain `vMAJOR.MINOR.PATCH` tag, never `pre/...` or a suffixed version. */
const VERSION_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * The newest `SELF_DEPLOY_WINDOW` releases among `tags`, highest version first. The factory creates its version
 * tags itself, in increasing version, so version order is publication order.
 */
export function versionWindow(tags: string[]): string[] {
  const parsed = tags.flatMap((tag) => {
    const m = VERSION_TAG.exec(tag)
    return m ? [{ tag, version: m.slice(1).map(BigInt) }] : []
  })
  parsed.sort((a, b) =>
    Number(
      b.version[0] - a.version[0] || b.version[1] - a.version[1] || b.version[2] - a.version[2],
    ),
  )
  return [...new Set(parsed.map((r) => r.tag))].slice(0, SELF_DEPLOY_WINDOW)
}

export type DeploySource = {
  /** Tag names and peeled commits from the same advertisement. */
  tags(): Promise<ReadonlyMap<string, string>>
  /** Whether `ancestor` is in the history of `descendant`. */
  contains(repository: string, descendant: string, ancestor: string): Promise<boolean>
}

const git = promisify(execFile)

async function runGit(args: string[]) {
  try {
    const { stdout } = await git('git', args, {
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return stdout
  } catch (error) {
    // The command and stderr can include the remote URL. Keep them out of the attempt.
    throw new Error(
      `git ls-remote failed (${(error as NodeJS.ErrnoException).code ?? 'interrupted'})`,
    )
  }
}

/** Without --refs, ls-remote includes a second, peeled line for each annotated tag. */
export async function remoteTags(remote: string, run = runGit) {
  const output = await run(['ls-remote', '--tags', '--', remote, 'refs/tags/v*'])
  const tags = new Map<string, string>()
  const peeled = new Map<string, string>()
  for (const line of output.split('\n')) {
    if (!line) continue
    const match = /^([a-f0-9]{40})\trefs\/tags\/(v[^\s^]*)(\^\{\})?$/.exec(line)
    if (!match) throw new Error('invalid tag advertisement from git ls-remote')
    const [, sha, tag, annotated] = match
    const refs = annotated ? peeled : tags
    if (refs.has(tag)) throw new Error(`duplicate ref for ${tag}`)
    refs.set(tag, sha)
  }
  for (const [tag, sha] of peeled) {
    if (!tags.has(tag)) throw new Error(`missing tag for peeled ref ${tag}`)
    tags.set(tag, sha)
  }
  return tags
}

export function githubDeploySource(
  api: Pick<GithubApi, 'contains'>,
  token: (repository: string) => Promise<string>,
): DeploySource {
  return {
    tags: () => remoteTags(deployRemote(process.env)),
    contains: async (repository, descendant, ancestor) =>
      api.contains(repository, await token(repository), descendant, ancestor),
  }
}

/**
 * A read that failed: the pass records why and does nothing else. A refusal for the rate limit is one too: the
 * gate under `gated` has already recorded the budget, and the cron's `waitsForLimit` skips passes until the reset.
 */
class Unread extends Error {}
async function read<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Unread(`could not ${what}: ${detail}. The next pass reads again.`)
  }
}

/**
 * The newest `SELF_DEPLOY_WINDOW` releases of `repository` with the commit each tag points at now, the gates and
 * deploys recorded for those commits, and whether the releases the decision looks at hold the served commit: the
 * deploy candidates newest first, then the oldest pending tag if this pass would gate it.
 */
export async function deployFacts(
  db: Database,
  source: DeploySource,
  repository: string,
  env: { mode: SelfDeployMode; served: string | null },
  phase: 'before_gate' | 'after_gate' = 'before_gate',
): Promise<DeployFacts> {
  const [last] = await db
    .select({ id: selfDeployAttempt.id })
    .from(selfDeployAttempt)
    .orderBy(desc(selfDeployAttempt.id))
    .limit(1)
  const running = await db
    .select({ outcome: selfDeployAttempt.outcome })
    .from(selfDeployAttempt)
    .where(inArray(selfDeployAttempt.outcome, ['deploying', 'gating']))
  const facts: DeployFacts = {
    mode: env.mode,
    served: env.served,
    listed: false,
    releases: [],
    lastId: last?.id ?? 0,
    deploying: running.some((r) => r.outcome === 'deploying'),
    gating: running.some((r) => r.outcome === 'gating'),
  }
  if (facts.deploying || facts.gating) return facts
  const { served } = env
  if (!served) return { ...facts, unread: 'production does not say which commit it serves' }
  try {
    const tags = await read('list the version tags', () => source.tags())
    const published = versionWindow([...tags.keys()])
    facts.listed = published.length > 0
    const window: { tag: string; commit: string }[] = []
    for (const tag of published) {
      const commit = tags.get(tag)
      if (!commit) throw new Unread(`could not read the commit of ${tag} in the tag listing`)
      window.push({ tag, commit })
    }
    if (!window.length) return facts
    const rows = await db
      .select({
        tag: selfDeployAttempt.tag,
        commit: selfDeployAttempt.commitTarget,
        outcome: selfDeployAttempt.outcome,
      })
      .from(selfDeployAttempt)
      .where(
        inArray(
          selfDeployAttempt.tag,
          window.map((r) => r.tag),
        ),
      )
    facts.releases = window.map(({ tag, commit }): Candidate => {
      const of = rows.filter((r) => r.tag === tag)
      const at = of.filter((r) => r.commit === commit)
      const gate = at.some((r) => r.outcome === 'gate_failed')
        ? 'failed'
        : at.some((r) => r.outcome === 'gate_passed')
          ? 'passed'
          : null
      return {
        tag,
        commit,
        gate,
        moved: of.some((r) => r.outcome === 'gate_passed' && r.commit !== commit),
        attempted: at.some((r) => ENDED_OUTCOMES.includes(r.outcome)),
      }
    })
    const holds = new Map<string, boolean>()
    async function ask(candidate: Candidate, served: string) {
      const known = holds.get(candidate.commit)
      candidate.holds =
        known ??
        (await read(`compare ${candidate.tag} with the served commit`, () =>
          source.contains(repository, candidate.commit, served),
        ))
      holds.set(candidate.commit, candidate.holds)
      return candidate.holds
    }
    let chosen = false
    for (const candidate of deployable(facts)) if ((chosen = await ask(candidate, served))) break
    // Check ancestry before staging only for a possible deploy. A terminal attempt still
    // needs its first gate, and after a gate the next pending tag belongs to a later pass.
    if (phase === 'before_gate' && (!chosen || env.mode !== 'auto')) {
      const pending = nextGate(facts)
      if (pending && !pending.attempted && pending.commit !== served) await ask(pending, served)
    }
    return facts
  } catch (error) {
    if (error instanceof Unread) return { ...facts, releases: [], unread: error.message }
    throw error
  }
}

export async function newestAttempt(db: Database, tag: string) {
  const [row] = await db
    .select()
    .from(selfDeployAttempt)
    .where(eq(selfDeployAttempt.tag, tag))
    .orderBy(desc(selfDeployAttempt.id))
    .limit(1)
  return row
}
