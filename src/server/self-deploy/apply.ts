import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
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
import { stateDirOf } from './gate'

/**
 * The only module of self-deploy with side effects (#1188): it records each decision, launches the deploy in a
 * transient unit of its own in `auto`, and records how a launched deploy ended once its unit wrote the result. In
 * `trial` it records what it would deploy and launches nothing.
 */

/**
 * How long the unit of a deploy may live at all (`RuntimeMaxSec`): draining a worker's run (up to its stop timeout of
 * 243 minutes), the build, the backup and a rollback fit well inside it. systemd stops a unit past it, and only then
 * does the cron record the attempt as failed.
 */
export const UNIT_LIMIT_SECONDS = 8 * 3_600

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
  /** Whether the unit of a tag's deploy is still loaded and running; null when systemd could not say. */
  unitRunning: (tag: string) => Promise<boolean | null>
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

/**
 * Records how each launched deploy ended, from what its unit wrote. An attempt keeps its place (the one `started`
 * row) for as long as its unit runs, or systemd cannot say whether it does: a second deploy must never start on the
 * checkout while the first one, or its rollback, still works on it. Only a unit that stopped without a result is a
 * failed attempt.
 */
async function finishAttempts(deps: SelfDeployDeps, now: Date) {
  const ended: SelfDeployPass['ended'] = []
  for (const row of await deps.store.started()) {
    let result = deps.readResult(row.id)
    if (!result) {
      if (!row.tag || (await deps.unitRunning(row.tag)) !== false) continue
      // The unit may have written its result and stopped between the two reads.
      result = deps.readResult(row.id) ?? {
        attemptId: row.id,
        outcome: 'failed',
        after: null,
        reason: `the deploy unit of ${row.tag} stopped without writing a result; production may need a person`,
      }
    }
    await deps.store.end(row.id, result, now)
    ended.push({ id: row.id, outcome: result.outcome })
  }
  return ended
}

/**
 * A decision that deploys nothing is recorded only when it is the same as the newest row in every word the history
 * shows: a round that moved from none to running to found, a commit or a reason that changed, is a new row.
 */
const sameAsLatest = (latest: SelfDeployRow | undefined, row: NewSelfDeployRow) =>
  latest !== undefined &&
  latest.tag === row.tag &&
  latest.sha === row.sha &&
  latest.beforeSha === row.beforeSha &&
  latest.outcome === row.outcome &&
  latest.code === row.code &&
  latest.mode === row.mode &&
  latest.reason === row.reason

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
    // systemd-run may have started the unit and failed only to say so (a timeout): the attempt keeps its place
    // until systemd says no unit of it runs, and then the next pass ends it from its result or its absence.
    if ((await deps.unitRunning(decision.tag)) !== false) return { ended, decision, recorded: id }
    // The unit may have run to its end before systemd said it stopped: what it wrote is how the attempt ended.
    const result = deps.readResult(id)
    if (result) {
      await deps.store.end(id, result, now)
      return { ended: [...ended, { id, outcome: result.outcome }], decision, recorded: id }
    }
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
 * deploy reads the rest from the service's own environment and the checkout's `.env.local` (`resolveProduction`), so
 * no secret is in the unit's arguments. systemd stops it past `UNIT_LIMIT_SECONDS`.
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
    `--property=RuntimeMaxSec=${UNIT_LIMIT_SECONDS}`,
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

type Exec = (command: string, args: string[]) => Promise<void>
/** What `systemctl --user is-active <unit>` printed, or null when it could not run. */
type UnitState = (unit: string) => Promise<string | null>

const unitState: UnitState = (unit) =>
  new Promise((resolve) => {
    execFile('systemctl', ['--user', 'is-active', unit], { timeout: 30_000 }, (error, stdout) => {
      // is-active exits 3 for a unit that is inactive, failed or unknown; it still says which.
      const state = String(stdout).trim()
      resolve(error && typeof error.code !== 'number' ? null : state || null)
    })
  })

/** Whether a unit in `state` may still work on the checkout: only `inactive` and `failed` (or unknown) are done. */
export const stillRunning = (state: string | null): boolean | null =>
  state === null ? null : state === 'inactive' || state === 'failed' ? false : true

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
  { root, repository }: { root: string; repository: string },
  run: Exec = exec,
  state: UnitState = unitState,
): Pick<SelfDeployDeps, 'readResult' | 'launch' | 'planFor' | 'unitRunning'> {
  const stateDir = stateDirOf(env)
  return {
    readResult: (attemptId) => readResult(resultFile(stateDir, attemptId), attemptId),
    unitRunning: async (tag) => stillRunning(await state(`${unitFor(tag)}.service`)),
    planFor: (attemptId, decision) => ({
      attemptId,
      repository,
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
