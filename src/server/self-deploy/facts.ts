import { desc, inArray, sql } from 'drizzle-orm'
import type { Database } from '../db'
import { repository as repositories, selfDeployAttempt } from '../db/schema'
import { ENDED_OUTCOMES, type DeployFacts, type SelfDeployMode } from './decide'
import type { Version } from './tags'

export type DeploySource = {
  tags(): Promise<Version[]>
  releaseHead(repository: string, configured: string | null): Promise<string | undefined>
  contains(repository: string, descendant: string, ancestor: string): Promise<boolean>
}

export async function deployFacts(
  db: Database,
  source: DeploySource,
  repository: string,
  env: { mode: SelfDeployMode; served: string | null; servedError?: string },
): Promise<DeployFacts> {
  const { mode, served } = env
  if (!served || !/^[0-9a-f]{40}$/.test(served))
    throw new Error(env.servedError ?? 'Production did not report its served commit')
  const versions = await source.tags()
  const [saved] = await db
    .select({ releaseBranch: repositories.releaseBranch })
    .from(repositories)
    .where(sql`lower(${repositories.fullName}) = lower(${repository})`)
  // Pin one branch snapshot for this pass. An earlier gate cannot authorize a later deployment.
  let head: string | undefined
  const onBranch = async (commit: string) => {
    head ??= await source.releaseHead(repository, saved?.releaseBranch ?? null)
    if (!head || !/^[0-9a-f]{40}$/.test(head))
      throw new Error('Cannot read the release branch head of ' + repository)
    return head === commit || source.contains(repository, head, commit)
  }
  const rows = await db
    .select()
    .from(selfDeployAttempt)
    .where(
      inArray(
        selfDeployAttempt.tag,
        versions.map((v) => v.tag),
      ),
    )
    .orderBy(desc(selfDeployAttempt.id))
  const releases: DeployFacts['releases'] = []
  for (const version of versions) {
    const matching = rows.filter(
      (row) => row.tag === version.tag && row.commitTarget === version.commit,
    )
    const outcome = matching.find(
      (row) => row.outcome === 'gate_passed' || row.outcome === 'gate_failed',
    )?.outcome
    const gate = outcome === 'gate_passed' || outcome === 'gate_failed' ? outcome : undefined
    const attempted = matching.some((row) => ENDED_OUTCOMES.includes(row.outcome))
    const holdsServed =
      version.commit !== served &&
      !attempted &&
      gate !== 'gate_failed' &&
      (await source.contains(repository, version.commit, served))
    const onReleaseBranch = holdsServed && (await onBranch(version.commit))
    releases.push({ ...version, gate, attempted, holdsServed, onReleaseBranch })
  }
  return { mode, served, releases }
}
