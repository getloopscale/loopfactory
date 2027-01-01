import { and, desc, eq, inArray, isNotNull, max, sql } from 'drizzle-orm'

import type { Database } from '../db'
import {
  agentRun,
  configurationWatch,
  configurationWatchMonitor,
  repository,
  stageEvent,
  task,
} from '../db/schema'
import {
  ACTIONS_PERMISSION,
  APP_PERMISSIONS,
  STATUSES_PERMISSION,
  WORKFLOWS_PERMISSION,
  type AppAccess,
  type AppEvents,
  type GithubApp,
} from '../github/app'
import type { GithubApi } from '../github/pulls'
import type { LoopTraceMonitors } from '../trace/monitors'
import { FACTORY_LABEL } from '../ingest/decide'

import { NEEDS_APPROVAL } from './run-types'
import { integrationBranch, PRE_RELEASE_BRANCH } from './branches'
import { usesChangesets, withChangesetCheck } from './changesets'
import type { SandboxProviderName } from '../../shared/panel'
import type { DoctorTried, RecipeWhy } from '../../shared/doctor-say'
import {
  AGENT_GUIDES,
  fileTried,
  GO_MANIFESTS,
  LOCKFILES,
  manifestVersion,
  sandboxProviderRefused,
  readOf,
  runsOnTag,
  triedOf,
  triedText,
  unread,
  type AccessFacts,
  type DoctorFacts,
  type ProviderChecksFacts,
  type PublishFacts,
  type Read,
  type RecentChecks,
  type SandboxFacts,
  type WatchMonitorFacts,
} from './doctor'
import { DEFAULT_CHECKS } from './evidence'
import {
  parseRecipe,
  pendingEgress,
  RECIPE_PATH,
  RecipeError,
  withRecipe,
  type Recipe,
} from './recipe'
import { E2B_SANDBOX_LIMIT, atWork } from './sandbox-reaper'
import { readReaperFacts } from './sandbox-reaper-facts'
import type { IsolatedSandboxProvider } from './sandbox'
import { openRouterFacts } from './openrouter-health'
import { loopTraceFacts } from './looptrace-health'
import { trustEventsFacts, trustFacts } from './trust-health'
import { readGuardUnreached } from '../trust/guard-store'
import { loadRepoConfig, type RepoConfig } from './repo-config'
import { ownMessage as message } from './error-message'

/**
 * Reads what the doctor decides over: the repository on GitHub, the App, and the failed runs in the
 * database. It decides nothing. A read that fails becomes a fact that was not read, with what was being
 * done and what came back, so the item that needs it says `unknown` rather than guessing.
 *
 * It asks GitHub only for what the App may read: the repository, its branches, labels, files, commits,
 * pull requests and their check runs. Whether a workflow is enabled is behind a permission the App does
 * not have, so a silent CI is read from the check runs of recent commits.
 */
export type DoctorSources = {
  openRouter?: typeof openRouterFacts
  /** LoopTrace's version and readiness behind the Console; the shared cached read when unset. */
  loopTrace?: typeof loopTraceFacts
  /** The trust layer's version behind the Console; the shared cached read when unset. */
  trust?: typeof trustFacts
  /** The trust layer's enforcement log of the last day, by policy; the shared cached read when unset. */
  trustEvents?: typeof trustEventsFacts
  db: Database
  provider?: SandboxProviderName
  /** The sandbox provider, when it can list what the account has up. */
  sandboxes?: Pick<
    IsolatedSandboxProvider,
    'listSandboxes' | 'maxSandboxes' | 'imageAvailable' | 'name'
  >
  github: Pick<GithubApp, 'installationToken'> & AppEvents & AppAccess
  api: Pick<
    GithubApi,
    | 'repositorySettings'
    | 'labelExists'
    | 'recentCommits'
    | 'recentPullRequestHeads'
    | 'requiredChecks'
    | 'mergeQueue'
    | 'checkReports'
    | 'branchHead'
    | 'listDirectory'
    | 'readFile'
    | 'versionTags'
  >
  /** LoopTrace's monitors, when tracing is configured: the deliveries of the open watches' monitors (#1887). */
  monitors?: Pick<LoopTraceMonitors, 'deliveries'>
}

/** How many commits of the integration branch, and how many pull requests into it, are looked at. */
const RECENT = 5
const WORKFLOWS = '.github/workflows'
/** The most workflow files read to find one that runs on a tag. */
const MAX_WORKFLOWS = 20

async function attempt<T>(what: DoctorTried, work: () => Promise<T>): Promise<Read<T>> {
  try {
    return readOf(await work())
  } catch (error) {
    return unread(triedText(what), message(error), what)
  }
}

/** A fact that is read from another: when the other was not read, neither is this one, for the same reason. */
const after = async <A, T>(
  needed: Read<A>,
  what: DoctorTried,
  work: (value: A) => Promise<T>,
): Promise<Read<T>> => (needed.read ? attempt(what, () => work(needed.value)) : needed)

/** A fact made of another with no further reading. */
const mapRead = <A, T>(read: Read<A>, map: (value: A) => T): Read<T> =>
  read.read ? readOf(map(read.value)) : read

/** One repository, and the token to read it with. */
type Reader = {
  api: DoctorSources['api']
  name: string
  token: string
  config: RepoConfig
  integration: string
}

export async function readAccess(github: AppAccess, name: string): Promise<AccessFacts> {
  const granted = await github.installationPermissions(name)
  return {
    reachable: granted !== undefined,
    granted: granted ?? {},
    needed: {
      ...APP_PERMISSIONS,
      ...WORKFLOWS_PERMISSION,
      ...ACTIONS_PERMISSION,
      ...STATUSES_PERMISSION,
    },
  }
}

/** The latest run the sandbox provider refused, among the last failures, and when a sandbox last started. */
async function readSlots(
  db: Database,
  provider: DoctorSources['sandboxes'],
): Promise<SandboxFacts['slots']> {
  if (!provider?.listSandboxes) return undefined
  const list = provider.listSandboxes.bind(provider)
  return attempt(triedOf('sandboxes'), async () => {
    const listing = await list()
    return {
      up: listing.length,
      limit: provider.maxSandboxes ?? E2B_SANDBOX_LIMIT,
      atWork: atWork(listing, await readReaperFacts(db, listing)),
    }
  })
}

/**
 * Whether the provider has the template of the repository's image, the default one included: without it no run
 * starts, and each task fails while preparing its environment (#2032). Nothing to read from a provider that cannot say.
 */
export async function readImage(
  provider: DoctorSources['sandboxes'],
  image: RepoConfig['sandboxImage'],
): Promise<SandboxFacts['image']> {
  if (!provider?.imageAvailable) return undefined
  const check = provider.imageAvailable.bind(provider)
  const name = image ?? 'default'
  return attempt(triedOf('image'), async () => ({
    name,
    provider: provider.name ?? 'the sandbox',
    available: await check(name),
  }))
}

async function readSandbox(
  db: Database,
  name: string,
  provider?: DoctorSources['sandboxes'],
  image?: RepoConfig['sandboxImage'],
): Promise<SandboxFacts> {
  const ofTheRepository = sql`lower(${task.repository}) = lower(${name})`
  const failures = await db
    .select({ taskId: stageEvent.taskId, detail: stageEvent.detail, at: stageEvent.at })
    .from(stageEvent)
    .innerJoin(task, eq(task.id, stageEvent.taskId))
    .where(and(ofTheRepository, eq(stageEvent.stage, 'failed')))
    .orderBy(desc(stageEvent.at))
    .limit(20)
  const refused = failures.find((f) =>
    sandboxProviderRefused(f.detail as Record<string, unknown> | null),
  )
  // A run that reached the plan or the build had a sandbox.
  const [started] = await db
    .select({ at: max(stageEvent.at) })
    .from(stageEvent)
    .innerJoin(task, eq(task.id, stageEvent.taskId))
    .where(and(ofTheRepository, inArray(stageEvent.stage, ['plan', 'build'])))
  return {
    refusal: refused && {
      taskId: refused.taskId,
      at: refused.at.toISOString(),
      error: String((refused.detail as { error: unknown }).error),
    },
    lastStartedAt: started?.at?.toISOString(),
    slots: await readSlots(db, provider),
    image: await readImage(provider, image),
  }
}

export async function readBranches(
  {
    api,
    name,
    token,
    integration,
    config,
  }: Omit<Reader, 'api'> & { api: Pick<GithubApi, 'branchHead'> },
  settings: Read<{ defaultBranch: string }>,
): Promise<DoctorFacts['branches']> {
  const target =
    config.releaseBranch === undefined
      ? mapRead(settings, (s) => s.defaultBranch)
      : readOf(config.releaseBranch)
  return after(target, triedOf('branches', { repo: name }), async (release) => {
    const names = { integration, preRelease: PRE_RELEASE_BRANCH, release }
    const missing: string[] = []
    for (const branch of Object.values(names)) {
      if ((await api.branchHead(name, token, branch)) === undefined) missing.push(branch)
    }
    return { names, missing }
  })
}

async function readRecent({ api, name, token, integration }: Reader): Promise<RecentChecks> {
  const [commits, heads] = await Promise.all([
    api.recentCommits(name, token, integration, RECENT),
    api.recentPullRequestHeads(name, token, integration, RECENT),
  ])
  const shas = [...new Set([...commits, ...heads])].filter((sha) => sha !== '')
  return {
    commits: await Promise.all(
      shas.map(async (sha) => ({
        sha,
        checks: (await api.checkReports(name, token, sha)).map((report) => report.name),
      })),
    ),
    pullRequests: heads.length,
  }
}

async function tagWorkflows({ api, name, token }: Reader, ref: string): Promise<string[]> {
  const files = (await api.listDirectory(name, token, WORKFLOWS, ref)) ?? []
  const found: string[] = []
  for (const file of files.filter((f) => /\.ya?ml$/.test(f)).slice(0, MAX_WORKFLOWS)) {
    const path = `${WORKFLOWS}/${file}`
    const text = await api.readFile(name, token, path, ref)
    if (text !== undefined && runsOnTag(text)) found.push(path)
  }
  return found
}

/** How the repository publishes, read on the pre-release branch, or on the release branch while that is missing. */
async function readPublish(reader: Reader, defaultBranch: string): Promise<PublishFacts> {
  const { api, name, token, config } = reader
  const preRelease = await api.branchHead(name, token, PRE_RELEASE_BRANCH)
  const ref =
    preRelease === undefined ? (config.releaseBranch ?? defaultBranch) : PRE_RELEASE_BRANCH
  const changesets = usesChangesets(await api.listDirectory(name, token, '.changeset', ref))
  const manifest = await api.readFile(name, token, 'package.json', ref)
  return {
    ref,
    changesets,
    // With changesets the mode is decided, and no workflow has to be read.
    tagWorkflows: changesets ? [] : await tagWorkflows(reader, ref),
    manifestVersion: manifest === undefined ? undefined : manifestVersion(manifest),
    versionTags: await api.versionTags(name, token),
  }
}

/** The recipe on the default branch, or why it cannot be used: the reason a run would stop with. */
async function readRecipe(
  { api, name, token }: Reader,
  defaultBranch: string,
): Promise<{ recipe?: Recipe; problem?: string; why?: RecipeWhy }> {
  const text = await api.readFile(name, token, RECIPE_PATH, defaultBranch)
  if (text === undefined) return {}
  try {
    return { recipe: parseRecipe(name, text) }
  } catch (error) {
    if (!(error instanceof RecipeError)) throw error
    return { problem: error.message, why: error.why }
  }
}

/** The names of the checks a run of the repository makes: the owner's, the recipe's or the default. */
function factoryCheckNames(reader: Reader, recipe: Recipe | undefined, changesets: boolean) {
  const checks = withRecipe(reader.config, recipe).checks ?? DEFAULT_CHECKS
  return withChangesetCheck(checks, changesets, reader.integration).map((check) => check.name)
}

type RepositoryFacts = Omit<
  DoctorFacts,
  | 'repo'
  | 'integration'
  | 'access'
  | 'events'
  | 'sandbox'
  | 'provider'
  | 'providerProofs'
  | 'openRouter'
  | 'loopTrace'
  | 'trust'
  | 'trustEvents'
  | 'trustGuard'
  | 'securityPass'
  | 'watchMonitors'
  | keyof Awaited<ReturnType<typeof readCodebase>>
>

/**
 * The monitor of each open configuration watch of the repository and its deliveries, newest first. With open
 * monitors and no LoopTrace to ask, nothing was read.
 */
export function readWatchMonitors(
  db: Database,
  name: string,
  monitors: DoctorSources['monitors'],
): Promise<Read<WatchMonitorFacts>> {
  return attempt(triedOf('monitor_deliveries', { repo: name }), async () => {
    const open = await db
      .select({
        watchId: configurationWatchMonitor.watchId,
        monitorId: configurationWatchMonitor.monitorId,
      })
      .from(configurationWatchMonitor)
      .innerJoin(configurationWatch, eq(configurationWatch.id, configurationWatchMonitor.watchId))
      .where(
        and(
          eq(configurationWatch.status, 'watching'),
          isNotNull(configurationWatchMonitor.monitorId),
          sql`lower(${configurationWatch.repository}) = lower(${name})`,
        ),
      )
      .orderBy(configurationWatchMonitor.watchId)
    if (open.length === 0) return { monitors: [] }
    if (!monitors) throw new Error('LoopTrace is not configured: FACTORY_TRACE_BASE_URL is not set')
    return {
      monitors: await Promise.all(
        open.map(async (w) => ({
          watchId: w.watchId,
          monitorId: w.monitorId!,
          deliveries: (await monitors.deliveries(w.monitorId!))
            .map(({ status, attempts, lastResponseStatus, lastError, createdAt }) => ({
              status,
              attempts,
              createdAt,
              ...(lastResponseStatus === undefined ? {} : { lastResponseStatus }),
              ...(lastError === undefined ? {} : { lastError }),
            }))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        })),
      ),
    }
  })
}

export function readSecurityPass(db: Database, name: string) {
  return attempt(triedOf('security_pass', { repo: name }), async () => {
    const [pass] = await db
      .select({ model: agentRun.model })
      .from(agentRun)
      .innerJoin(task, eq(task.id, agentRun.taskId))
      .where(and(eq(agentRun.role, 'security'), sql`lower(${task.repository}) = lower(${name})`))
      .orderBy(desc(agentRun.at), desc(agentRun.id))
      .limit(1)
    return pass
  })
}

/** What the proofs of the repository's checks found on each sandbox provider. */
async function readProviderProofs(db: Database, name: string): Promise<ProviderChecksFacts> {
  const [row] = await db
    .select({
      proofs: repository.checksProofByProvider,
      latest: repository.checksProof,
      proven: repository.checksProven,
      provenSha: repository.checksProvenSha,
      checks: repository.checks,
    })
    .from(repository)
    .where(sql`lower(${repository.fullName}) = lower(${name})`)
  return row ?? { proofs: {}, latest: null, checks: null, proven: [], provenSha: null }
}

/** The merge queues the rulesets of the integration and pre-release branches require, each branch read once. */
export function readMergeQueues(
  reader: Pick<Reader, 'api' | 'name' | 'token' | 'integration'>,
): Promise<DoctorFacts['mergeQueues']> {
  const { api, name, token, integration } = reader
  const branches = [...new Set([integration, PRE_RELEASE_BRANCH])]
  return attempt(
    triedOf('merge_queue', { repo: name, branches: branches.join(', ') }),
    async () => {
      const found = await Promise.all(
        branches.map(async (branch) => ({
          branch,
          queue: await api.mergeQueue(name, token, branch),
        })),
      )
      return {
        integration,
        preRelease: PRE_RELEASE_BRANCH,
        queued: found.flatMap(({ branch, queue }) =>
          queue ? [{ branch, mergeMethod: queue.mergeMethod }] : [],
        ),
      }
    },
  )
}

async function readRepository(reader: Reader): Promise<RepositoryFacts> {
  const { api, name, token, config, integration } = reader
  const settings = await attempt(triedOf('settings', { repo: name }), () =>
    api.repositorySettings(name, token),
  )
  const [branches, label, required, mergeQueues, recent, publish, recipe] = await Promise.all([
    readBranches(reader, settings),
    attempt(triedOf('labels', { repo: name }), () =>
      Promise.all(
        [FACTORY_LABEL, NEEDS_APPROVAL].map(async (label) => ({
          name: label,
          exists: await api.labelExists(name, token, label),
        })),
      ),
    ),
    attempt(triedOf('required', { repo: name, integration }), () =>
      api.requiredChecks(name, token, integration),
    ),
    readMergeQueues(reader),
    attempt(triedOf('recent', { repo: name, integration }), () => readRecent(reader)),
    after(settings, triedOf('publish', { repo: name }), (s) =>
      readPublish(reader, s.defaultBranch),
    ),
    after(settings, triedOf('recipe', { repo: name, path: RECIPE_PATH }), async (s) => ({
      ...(await readRecipe(reader, s.defaultBranch)),
      url: `https://github.com/${name}/blob/${s.defaultBranch}/${RECIPE_PATH}`,
    })),
  ])
  return {
    settings,
    branches,
    label,
    required,
    mergeQueues,
    recent,
    publish,
    recipe: mapRead(recipe, ({ recipe: read, problem, why, url }) => ({
      problem,
      why,
      pending: pendingEgress(config, read),
      url,
    })),
    factoryChecks: recipe.read
      ? mapRead(publish, (p) => factoryCheckNames(reader, recipe.value.recipe, p.changesets))
      : recipe,
  }
}

/**
 * The first of `paths` that is on `ref`, or undefined when none is. A path that could not be read does not
 * hide one that was found; with none found, the first that failed is what was not read.
 */
export async function firstFile(
  reader: Pick<Reader, 'api' | 'name' | 'token'>,
  paths: readonly string[],
  ref: string,
): Promise<Read<string | undefined>> {
  let failed: Read<never> | undefined
  for (const path of paths) {
    const found = await attempt(fileTried(reader.name, path, ref), () =>
      reader.api.readFile(reader.name, reader.token, path, ref),
    )
    if (!found.read) failed ??= found
    else if (found.value !== undefined) return readOf(path)
  }
  return failed ?? readOf(undefined)
}

/** What the code of the repository gives an agent, read on the integration branch. */
export async function readCodebase(reader: Reader) {
  const { api, name, token, integration: ref } = reader
  const [guide, manifest, lockfile, goModule, recipeText] = await Promise.all([
    firstFile(reader, AGENT_GUIDES, ref),
    attempt(fileTried(name, 'package.json', ref), () =>
      api.readFile(name, token, 'package.json', ref),
    ),
    firstFile(reader, LOCKFILES, ref),
    firstFile(reader, GO_MANIFESTS, ref),
    attempt(fileTried(name, RECIPE_PATH, ref), () => api.readFile(name, token, RECIPE_PATH, ref)),
  ])
  const recipeChecks: Read<boolean> = !recipeText.read
    ? recipeText
    : recipeText.value === undefined
      ? readOf(false)
      : recipeDeclaresChecks(name, recipeText.value, ref)
  return {
    guide,
    manifest,
    lockfile,
    goModule,
    recipeChecks,
    savedChecks: (reader.config.checks ?? []).length > 0,
    image: reader.config.sandboxImage ?? 'default',
  }
}

/** Whether a recipe text declares checks; a recipe that cannot be used is a file that was not read. */
function recipeDeclaresChecks(name: string, text: string, ref: string): Read<boolean> {
  try {
    return readOf((parseRecipe(name, text).checks ?? []).length > 0)
  } catch (error) {
    if (!(error instanceof RecipeError)) throw error
    return unread(
      triedText(fileTried(name, RECIPE_PATH, ref)),
      error.message,
      fileTried(name, RECIPE_PATH, ref),
    )
  }
}

/** The last time the trust layer's guard was not reached, with how long ago (#1956). */
async function readTrustGuard(db: Database) {
  const failure = await readGuardUnreached(db)
  if (!failure) return undefined
  return { ...failure, ageMs: Date.now() - Date.parse(failure.at) }
}

/** Everything the doctor decides over for one repository, each fact read or said not to be. */
export async function collectFacts(sources: DoctorSources, name: string): Promise<DoctorFacts> {
  const { db, github, api } = sources
  const config = await loadRepoConfig(db, name)
  const integration = integrationBranch(config)
  const [
    access,
    events,
    sandbox,
    providerProofs,
    securityPass,
    openRouter,
    loopTrace,
    trust,
    trustEvents,
    trustGuard,
    token,
    watchMonitors,
  ] = await Promise.all([
    attempt(triedOf('installation', { repo: name }), () => readAccess(github, name)),
    attempt(triedOf('events'), () => github.subscriptions()),
    attempt(triedOf('runs', { repo: name }), () =>
      readSandbox(db, name, sources.sandboxes, config.sandboxImage),
    ),
    attempt(triedOf('proofs', { repo: name }), () => readProviderProofs(db, name)),
    readSecurityPass(db, name),
    (sources.openRouter ?? openRouterFacts)(),
    (sources.loopTrace ?? loopTraceFacts)(),
    (sources.trust ?? trustFacts)(),
    (sources.trustEvents ?? trustEventsFacts)(),
    attempt(triedOf('trust_guard'), () => readTrustGuard(db)),
    attempt(
      triedOf('token', { repo: name }),
      async () => (await github.installationToken(name)).token,
    ),
    readWatchMonitors(db, name, sources.monitors),
  ])
  const local = {
    repo: name,
    integration,
    access,
    events,
    sandbox,
    providerProofs,
    securityPass,
    openRouter,
    watchMonitors,
    loopTrace,
    trust,
    trustEvents,
    trustGuard,
    provider: sources.provider,
  }
  if (!token.read) {
    return {
      ...local,
      guide: token,
      manifest: token,
      lockfile: token,
      goModule: token,
      recipeChecks: token,
      savedChecks: (config.checks ?? []).length > 0,
      image: config.sandboxImage ?? 'default',
      settings: token,
      branches: token,
      label: token,
      required: token,
      mergeQueues: token,
      recent: token,
      factoryChecks: token,
      publish: token,
      recipe: token,
    }
  }
  const reader = { api, name, token: token.value, config, integration }
  const [repository, codebase] = await Promise.all([readRepository(reader), readCodebase(reader)])
  return { ...local, ...repository, ...codebase }
}
