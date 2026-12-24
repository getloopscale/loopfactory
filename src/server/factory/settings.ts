import { asc, eq, inArray, sql } from 'drizzle-orm'

import type { AgentRole, AgentSettingChange, AgentSettings, EngineOption } from '../../shared/panel'
import type { Database } from '../db'
import { agentSettingChange, repository, setting } from '../db/schema'

import {
  EFFORT_ENV,
  engineModels,
  isSafeName,
  lensHasOwnHarness,
  MODEL_ENV,
  optionsFor,
  securityEffort,
  tagged,
  untag,
} from './engine-models'
import { withProviderKeys } from './provider-keys'
import { withClaudeToken } from './claude-token'
import {
  canStart,
  DEFAULT_HARNESS,
  defaultPlannerName,
  defaultReviewerName,
  harnessRegistry,
} from './harness-registry'

/** The environment variable each role has always been read from, which is also what a setting overrides. */
export const ROLE_ENV: Record<AgentRole, string> = {
  builder: 'FACTORY_HARNESS',
  planner: 'FACTORY_PLANNER',
  reviewer: 'FACTORY_REVIEWER',
  merger: 'FACTORY_MERGER',
  security: 'FACTORY_SECURITY',
  lens: 'FACTORY_LENS',
}

const ROLES = Object.keys(ROLE_ENV) as AgentRole[]
const ENGINE_KEY = (role: AgentRole) => `agent.${role}`
const MODEL_KEY = (role: AgentRole) => `agent.${role}.model`
const EFFORT_KEY = (role: AgentRole) => `agent.${role}.effort`

type Write = {
  key: string
  value: string | null
  role: AgentRole
  field: AgentSettingChange['field']
}

/** The advisory lock that serializes saves of the agent settings. */
export const SETTINGS_LOCK = 81_001

export type Chosen = Record<AgentRole, string | null>
type Stored = { engine: Chosen; model: Chosen; effort: Chosen }

const nobody = (): Chosen => ({
  builder: null,
  planner: null,
  reviewer: null,
  merger: null,
  security: null,
  lens: null,
})

/** What the owner saved, the model and the effort still tagged with the agent they were chosen for. */
async function loadStored(db: Pick<Database, 'select'>): Promise<Stored> {
  const keys = ROLES.flatMap((role) => [ENGINE_KEY(role), MODEL_KEY(role), EFFORT_KEY(role)])
  const rows = await db.select().from(setting).where(inArray(setting.key, keys))
  const stored: Stored = { engine: nobody(), model: nobody(), effort: nobody() }
  for (const row of rows) {
    for (const role of ROLES) {
      if (row.key === ENGINE_KEY(role)) stored.engine[role] = row.value
      if (row.key === MODEL_KEY(role)) stored.model[role] = row.value
      if (row.key === EFFORT_KEY(role)) stored.effort[role] = row.value
    }
  }
  return stored
}

/** The agent the owner chose in the panel for each role, a null for each they did not. */
export async function loadChosen(db: Database): Promise<Chosen> {
  return (await loadStored(db)).engine
}

/**
 * The environment a run reads, with what the owner chose in the panel laid over it. Everything that reads
 * `FACTORY_HARNESS`, `FACTORY_PLANNER`, `FACTORY_REVIEWER` or the model and effort of a role through an `env`
 * argument then sees the choice, and nothing else has to know where it came from.
 */
export async function effectiveEnv(
  db: Database,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  return withStored(await loadStored(db), env)
}

function withStored(stored: Stored, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const overlay: NodeJS.ProcessEnv = {}
  for (const role of ROLES) {
    if (stored.engine[role]) overlay[ROLE_ENV[role]] = stored.engine[role]
    if (stored.model[role]) overlay[MODEL_ENV[role]] = stored.model[role]
    if (stored.effort[role]) overlay[EFFORT_ENV[role]] = stored.effort[role]
  }
  return { ...withProviderKeys(withClaudeToken(env)), ...overlay }
}

/**
 * The role's agent as the factory resolves it: the choice, else the environment, else the default. The planner's
 * default is `DEFAULT_PLANNER` when it can start, else the builder; the reviewer's is another agent than the builder
 * when one can start (`defaultReviewerName`), else the builder; the lens's is the reviewer.
 */
export function effectiveOf(
  env: NodeJS.ProcessEnv,
  ready: (name: string) => boolean = (name) =>
    canStart(harnessRegistry(withClaudeToken(env)), name),
): Record<AgentRole, string> {
  const builder = env.FACTORY_HARNESS || DEFAULT_HARNESS
  const reviewer = env.FACTORY_REVIEWER || defaultReviewerName(builder, ready)
  return {
    builder,
    planner: env.FACTORY_PLANNER || defaultPlannerName(builder, ready),
    reviewer,
    merger: env.FACTORY_MERGER || builder,
    security: env.FACTORY_SECURITY || builder,
    // The lens follows the reviewer, not the builder: with nothing chosen it is the reviewer's agent (#701).
    lens: env.FACTORY_LENS || reviewer,
  }
}

/**
 * The options of the harness Run.open uses without repository or label overrides.
 * A reused harness keeps both its model and its effort, even if the role has saved choices.
 */
export function effectiveOptions(env: NodeJS.ProcessEnv, engines: Record<AgentRole, string>) {
  const own = (role: AgentRole) => optionsFor(env, role, engines[role])
  const builder = own('builder')
  const reviewer =
    !env.FACTORY_REVIEWER && engines.reviewer === engines.builder ? builder : own('reviewer')
  return {
    builder,
    planner: engines.planner === engines.builder ? builder : own('planner'),
    merger: env.FACTORY_MERGER ? own('merger') : builder,
    reviewer,
    lens: lensHasOwnHarness(env, engines.lens) ? own('lens') : reviewer,
    security: own('security'),
  }
}

/** Every agent the factory can run, and for each whether it could start now: a missing credential is said. */
export function engineOptions(env: NodeJS.ProcessEnv): EngineOption[] {
  return Object.entries(harnessRegistry(withClaudeToken(env))).map(([id, build]) => {
    try {
      build()
      return { id, ready: true }
    } catch (error) {
      return { id, ready: false, problem: error instanceof Error ? error.message : String(error) }
    }
  })
}

export class SettingRefused extends Error {}

export type AgentSettingsPatch = Partial<Record<AgentRole, string | null>> & {
  /** The model for a role, from the list of the agent that role ends up using; null for the agent's default. */
  models?: Partial<Record<AgentRole, string | null>>
  /** The effort for a role, from the levels of that agent (and model); null for the agent's default. */
  efforts?: Partial<Record<AgentRole, string | null>>
}

const known = (what: 'model' | 'effort', value: string, list: string[], agent: string) => {
  if (!list.includes(value)) {
    throw new SettingRefused(
      `"${value}" is not ${what === 'effort' ? 'an' : 'a'} ${what} ${agent} offers${list.length > 0 ? ` (${list.join(', ')})` : ' (it lists none)'}`,
    )
  }
}

/**
 * What saving the patch writes, given what is stored now: the agent each role will use once it is saved is
 * the list a model and an effort come from. Throws a `SettingRefused` for what the agent does not offer.
 */
function planWrites(
  stored: Stored,
  patch: AgentSettingsPatch,
  env: NodeJS.ProcessEnv,
  read?: (path: string) => string,
): Write[] {
  const before = effectiveOf(withStored(stored, env))
  const overlay: NodeJS.ProcessEnv = {}
  for (const role of ROLES) {
    const engine = patch[role] === undefined ? stored.engine[role] : patch[role]
    if (engine) overlay[ROLE_ENV[role]] = engine
  }
  const after = effectiveOf({ ...env, ...overlay })
  // A directly changed engine keeps its own tagged settings for a future switch back.
  // Followers must not silently lose an active override as a side effect.
  const lost = ROLES.flatMap((role) => {
    if (
      (patch[role] !== undefined && patch[role] !== stored.engine[role]) ||
      before[role] === after[role] ||
      patch.models?.[role] !== undefined
    )
      return []
    const model = untag(stored.model[role] ?? undefined, before[role])
    return model ? [`${role} (${model} on ${before[role]} → ${after[role]})`] : []
  })
  if (lost.length) {
    throw new SettingRefused(
      `This change would discard the model for ${lost.join(', ')}. Set a replacement or explicitly clear each affected model.`,
    )
  }
  const catalog = engineModels(env, read)

  const writes: Write[] = []
  for (const role of ROLES) {
    const engine = after[role]
    const offered = catalog[engine] ?? { models: [], efforts: [] }
    const model = patch.models?.[role]
    const effort = patch.efforts?.[role]
    if (model != null) {
      if (!isSafeName(model)) throw new SettingRefused(`"${model}" is not a plain model name`)
      known(
        'model',
        model,
        offered.models.map((m) => m.id),
        engine,
      )
    }
    if (effort) {
      const chosenModel = model ?? untag(stored.model[role] ?? undefined, engine)
      const levels = offered.models.find((m) => m.id === chosenModel)?.efforts ?? offered.efforts
      known('effort', effort, levels, engine)
      // The security role runs at the highest effort its model offers, and nothing lower is saved (#241).
      if (role === 'security' && effort !== securityEffort(levels)) {
        throw new SettingRefused(
          `the security role always runs at the highest effort (${securityEffort(levels) ?? 'none known'}), so "${effort}" is refused`,
        )
      }
    }
    if (patch[role] !== undefined)
      writes.push({ key: ENGINE_KEY(role), value: patch[role] ?? null, role, field: 'engine' })
    if (model !== undefined)
      writes.push({
        key: MODEL_KEY(role),
        value: model ? tagged(engine, model) : null,
        role,
        field: 'model',
      })
    if (effort !== undefined && role !== 'security')
      writes.push({
        key: EFFORT_KEY(role),
        value: effort ? tagged(engine, effort) : null,
        role,
        field: 'effort',
      })
  }
  return writes
}

/**
 * Saves the choice of agent, model and effort for one or more roles; a null goes back to the default. An
 * agent the factory does not know, or one that could not start because its credential is missing, is
 * refused, and so is a model or an effort the agent chosen does not offer: a choice that breaks every run is
 * worse than no choice. Nothing is saved unless all of it is valid.
 */
export async function saveChosen(
  db: Database,
  patch: AgentSettingsPatch,
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): Promise<Chosen> {
  const options = engineOptions(env)
  for (const role of ROLES) {
    const value = patch[role]
    if (value === undefined || value === null) continue
    const option = options.find((o) => o.id === value)
    if (!option) {
      throw new SettingRefused(
        `"${value}" is not an agent the factory knows (known: ${options.map((o) => o.id).join(', ')})`,
      )
    }
    if (!option.ready) throw new SettingRefused(`${value} cannot start: ${option.problem}`)
  }

  // One save at a time: what is stored is read and the writes are derived and checked only once the lock is
  // held, so a save that changed the agent a moment ago is what this one is checked against. The writes and
  // their history commit together, so a refusal or a failed write leaves no change on record.
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SETTINGS_LOCK})`)
    // The time is read now that the lock is held: `now()` is fixed when the transaction starts, so a save that
    // waited here would otherwise be dated before the change it follows.
    // The driver hands a raw query's timestamp over as text: only a column Drizzle maps comes back a Date.
    const [clock] = (await tx.execute(sql`select clock_timestamp() as at`)).rows as {
      at: Date | string
    }[]
    const at = new Date(clock.at)
    if (Number.isNaN(at.getTime())) {
      throw new Error(`the database gave a time that cannot be read: ${String(clock.at)}`)
    }
    const current = await loadStored(tx)
    const writes = planWrites(current, patch, env, read)
    for (const { key, value, role, field } of writes) {
      const before = current[field][role]
      if (before !== value) {
        await tx
          .insert(agentSettingChange)
          .values({ role, field, oldValue: before, newValue: value, at })
      }
      if (value === null) await tx.delete(setting).where(eq(setting.key, key))
      else {
        await tx
          .insert(setting)
          .values({ key, value, updatedAt: at })
          .onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: at } })
      }
    }
  })
  return loadChosen(db)
}

/** What the page needs to show and change the choice. */
export async function agentSettings(
  db: Database,
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): Promise<AgentSettings> {
  return (await agentSettingsSnapshot(db, env, read)).settings
}

/** Server only. The catalog and settings must describe the same saved choices. */
export async function agentSettingsSnapshot(
  db: Database,
  env: NodeJS.ProcessEnv,
  read?: (path: string) => string,
) {
  const stored = await loadStored(db)
  const resolved = withStored(stored, env)
  const effective = effectiveOf(resolved)
  const options = effectiveOptions(resolved, effective)
  const effectiveModel = nobody()
  for (const role of ROLES) {
    effectiveModel[role] = options[role].model ?? null
  }
  const own = await db.select().from(repository).where(eq(repository.enabled, true))
  const fit = (chosen: Chosen) =>
    Object.fromEntries(
      ROLES.map((role) => [role, untag(chosen[role] ?? undefined, effective[role]) ?? null]),
    ) as Chosen
  const settings: AgentSettings = {
    options: engineOptions(env),
    chosen: stored.engine,
    effective,
    effectiveModel,
    chosenModel: fit(stored.model),
    chosenEffort: fit(stored.effort),
    engines: engineModels(resolved, read),
    repositoriesWithOwn: own
      .filter((r) => r.harness || r.reviewer)
      .map((r) => ({ repository: r.fullName, builder: r.harness, reviewer: r.reviewer })),
  }
  return { settings, resolved }
}

/** Every change of the agent settings, oldest first, each with when it was made. */
export async function listSettingChanges(db: Database): Promise<AgentSettingChange[]> {
  const rows = await db.select().from(agentSettingChange).orderBy(asc(agentSettingChange.id))
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    field: r.field,
    oldValue: r.oldValue,
    newValue: r.newValue,
    actor: r.actor,
    at: r.at.toISOString(),
  }))
}
