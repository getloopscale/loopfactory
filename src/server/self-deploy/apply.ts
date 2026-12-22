import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  decideSelfDeploy,
  type HoldCode,
  type SelfDeployDecision,
  type SelfDeployFacts,
  type SelfDeployMode,
  type SelfDeployOutcome,
} from './decide'
import { readResult, type DeployPlan, type DeployResult } from './deploy'

/**
 * The only module of self-deploy with side effects (#1188): it records each decision, launches the deploy in a
 * transient unit of its own in `auto`, and records how a launched deploy ended once its unit wrote the result. In
 * `trial` it records what it would deploy and launches nothing.
 */

/** An attempt whose unit has written nothing for this long is recorded as failed. */
export const ATTEMPT_LIMIT_MS = 2 * 3_600_000

export type SelfDeployRow = {
  id: number
  tag: string | null
  sha: string | null
  beforeSha: string | null
  afterSha: string | null
  mode: 'trial' | 'auto'
  outcome: SelfDeployOutcome
  code: HoldCode | null
  reason: string
  createdAt: Date
  endedAt: Date | null
}

export type NewSelfDeployRow = Omit<SelfDeployRow, 'id' | 'createdAt' | 'endedAt' | 'afterSha'>

export type SelfDeployStore = {
  /** The newest row. */
  latest(): Promise<SelfDeployRow | undefined>
  /** The attempts that have not ended. */
  started(): Promise<SelfDeployRow[]>
  /** Inserts a row and returns its id; undefined when an index refused it (another pass got there first). */
  insert(row: NewSelfDeployRow): Promise<number | undefined>
  end(id: number, result: Omit<DeployResult, 'attemptId'>, at: Date): Promise<void>
}

export type SelfDeployDeps = {
  store: SelfDeployStore
  readFacts: () => Promise<SelfDeployFacts>
  /** The result the unit of an attempt wrote, or nothing yet. */
  readResult: (attemptId: number) => DeployResult | undefined
  /** Starts the transient unit that runs `plan`; throws when systemd refused it. */
  launch: (plan: DeployPlan) => Promise<void>
  /** The rest of a plan, from the host's configuration. */
  planFor: (attemptId: number, decision: { tag: string; sha: string; before: string }) => DeployPlan
  now?: () => Date
}

export type SelfDeployPass = {
  ended: { id: number; outcome: DeployResult['outcome'] }[]
  decision?: SelfDeployDecision
  recorded?: number
  launched?: number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Records how each launched deploy ended, from what its unit wrote, or fails one that never wrote. */
async function finishAttempts(deps: SelfDeployDeps, now: Date) {
  const ended: SelfDeployPass['ended'] = []
  for (const row of await deps.store.started()) {
    const result = deps.readResult(row.id)
    if (result) {
      await deps.store.end(row.id, result, now)
      ended.push({ id: row.id, outcome: result.outcome })
    } else if (now.getTime() - row.createdAt.getTime() > ATTEMPT_LIMIT_MS) {
      await deps.store.end(
        row.id,
        {
          outcome: 'failed',
          after: null,
          reason: `the deploy of ${row.tag} wrote no result in ${ATTEMPT_LIMIT_MS / 3_600_000} hours`,
        },
        now,
      )
      ended.push({ id: row.id, outcome: 'failed' })
    }
  }
  return ended
}

/** A decision that deploys nothing is recorded only when it differs from the newest row, not on every pass. */
const sameAsLatest = (
  latest: SelfDeployRow | undefined,
  row: Pick<NewSelfDeployRow, 'tag' | 'outcome' | 'code' | 'mode'>,
) =>
  latest !== undefined &&
  latest.tag === row.tag &&
  latest.outcome === row.outcome &&
  latest.code === row.code &&
  latest.mode === row.mode

export async function selfDeployPass(
  mode: SelfDeployMode,
  deps: SelfDeployDeps,
): Promise<SelfDeployPass> {
  if (mode === 'off') return { ended: [] }
  const now = (deps.now ?? (() => new Date()))()
  const ended = await finishAttempts(deps, now)
  const facts = await deps.readFacts()
  const decision = decideSelfDeploy(facts)
  const latest = await deps.store.latest()

  if (decision.kind === 'hold' || mode === 'trial') {
    const row: NewSelfDeployRow =
      decision.kind === 'hold'
        ? {
            tag: decision.tag,
            sha: decision.sha,
            beforeSha: facts.served,
            mode,
            outcome: 'held',
            code: decision.code,
            reason: decision.reason,
          }
        : {
            tag: decision.tag,
            sha: decision.sha,
            beforeSha: decision.before,
            mode,
            outcome: 'trial',
            code: null,
            reason: `would deploy: ${decision.reason}`,
          }
    if (sameAsLatest(latest, row)) return { ended, decision }
    return { ended, decision, recorded: await deps.store.insert(row) }
  }

  const id = await deps.store.insert({
    tag: decision.tag,
    sha: decision.sha,
    beforeSha: decision.before,
    mode,
    outcome: 'started',
    code: null,
    reason: decision.reason,
  })
  if (id === undefined) return { ended, decision }
  try {
    await deps.launch(deps.planFor(id, decision))
  } catch (error) {
    await deps.store.end(
      id,
      {
        outcome: 'failed',
        after: decision.before,
        reason: `the deploy unit did not start: ${message(error)}`,
      },
      now,
    )
    return { ended, decision, recorded: id }
  }
  return { ended, decision, recorded: id, launched: id }
}

/** A systemd unit name for a tag: what systemd refuses in a name becomes `-`. */
export const unitFor = (tag: string) =>
  `aifactory-self-deploy-${tag.replace(/[^A-Za-z0-9:_.-]/g, '-')}`

/** Where the plan and the result of an attempt are kept: outside the checkout and outside the database. */
export const planFile = (stateDir: string, attemptId: number) =>
  join(stateDir, `${attemptId}.plan.json`)
export const resultFile = (stateDir: string, attemptId: number) =>
  join(stateDir, `${attemptId}.result.json`)

/**
 * The command that starts the deploy as a transient user unit (`systemd-run --user`), so the restart of
 * `aifactory.service` and the workers does not stop it. Only `PATH` and `HOME` are passed on the command line; the
 * deploy reads the rest from the checkout's `.env.local`, as the services do, so no secret is in the unit's
 * arguments.
 */
export function launchCommand(
  plan: DeployPlan,
  planPath: string,
  env: NodeJS.ProcessEnv,
  node = process.execPath,
): [string, ...string[]] {
  return [
    'systemd-run',
    '--user',
    `--unit=${unitFor(plan.tag)}`,
    '--collect',
    '--no-block',
    `--working-directory=${plan.root}`,
    `--setenv=PATH=${env.PATH ?? ''}`,
    `--setenv=HOME=${env.HOME ?? ''}`,
    node,
    '--import',
    'tsx',
    join(plan.root, 'src', 'server', 'self-deploy', 'run-deploy.ts'),
    planPath,
  ]
}

/** Where plans and results are kept: `FACTORY_SELF_DEPLOY_STATE_DIR`, or the user's state directory. */
export const stateDirOf = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_SELF_DEPLOY_STATE_DIR?.trim() ||
  join(env.HOME || homedir(), '.local', 'state', 'aifactory', 'self-deploy')

type Exec = (command: string, args: string[]) => Promise<void>

const exec: Exec = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 60_000 }, (error, _stdout, stderr) =>
      error ? reject(new Error(String(stderr).trim() || error.message)) : resolve(),
    )
  })

/**
 * What a pass needs on the production host: the checkout is `root` (the server's own), the tag is fetched from
 * `FACTORY_SELF_DEPLOY_REMOTE` (default `origin`), and plans and results go to `stateDirOf(env)`.
 */
export function hostDeps(
  env: NodeJS.ProcessEnv,
  root: string,
  run: Exec = exec,
): Pick<SelfDeployDeps, 'readResult' | 'launch' | 'planFor'> {
  const stateDir = stateDirOf(env)
  return {
    readResult: (attemptId) => readResult(resultFile(stateDir, attemptId), attemptId),
    planFor: (attemptId, decision) => ({
      attemptId,
      tag: decision.tag,
      sha: decision.sha,
      before: decision.before,
      root,
      remote: env.FACTORY_SELF_DEPLOY_REMOTE?.trim() || 'origin',
      resultFile: resultFile(stateDir, attemptId),
    }),
    launch: async (plan) => {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      const path = planFile(stateDir, plan.attemptId)
      writeFileSync(path, JSON.stringify(plan) + '\n', { mode: 0o600 })
      const [command, ...args] = launchCommand(plan, path, env)
      await run(command, args)
    },
  }
}
