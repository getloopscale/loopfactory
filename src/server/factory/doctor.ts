import { parseDocument } from 'yaml'

import {
  OPENROUTER_CREDITS,
  retryableFailure,
  SANDBOX_PROVIDER_BLOCKED,
  SANDBOX_TEMPLATE_MISSING,
  type DoctorItem,
  type DoctorFamily,
  type DoctorItemId,
  type ProviderProofs,
  type PublishMode,
  type SandboxProviderName,
  type StoredProof,
  SANDBOX_PROVIDERS,
} from '../../shared/panel'
import {
  DOCTOR_SAY_EN,
  DOCTOR_TRIED_EN,
  type DoctorSayCode,
  type DoctorFailure,
  type DoctorSayValues,
  type DoctorTried,
  type RecipeWhy,
} from '../../shared/doctor-say'
import type { RepositorySettings } from '../github/pulls'
import { missingRoutedEvents } from '../ingest/decide'

import { highestVersion, nextVersion } from './release'
import type { SandboxImage } from './sandbox'

/**
 * The repository doctor: what stands between a repository and a delivered pull request, found before a
 * task fails on it. Everything here decides over facts somebody else read (`doctor-facts.ts`), one small
 * function for each diagnosis. A fact that could not be read makes its item `unknown`, with what was
 * tried: the doctor never calls fine what it did not see.
 */

/** Something the collector tried to read and could not, with what was being done and what came back. */
export type Unread = { read: false; tried: string; error: string; what?: DoctorTried }
/** A fact as the collector hands it over: read, or not. */
export type Read<T> = { read: true; value: T } | Unread

export const readOf = <T>(value: T): Read<T> => ({ read: true, value })
export const unread = (tried: string, error: string, what?: DoctorTried): Unread => ({
  read: false,
  tried,
  error,
  ...(what ? { what } : {}),
})

const GITHUB_STATUS = /^GitHub answered (\d{3})(?: [^:]*)?(?:: ([\s\S]*))?$/
/** What `installationToken` throws when the App is not installed on a repository (github/app.ts). */
const NOT_INSTALLED = /the GitHub App is not installed on (\S+)/
const NETWORK = /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|timed out/i

/** How a read failed, from what its error says; the raw error stays with the item for diagnosis. */
export function failureOf(error: string): DoctorFailure {
  const answered = GITHUB_STATUS.exec(error)
  if (answered)
    return { kind: 'github_status', status: answered[1], detail: (answered[2] ?? '').trim() }
  const missing = NOT_INSTALLED.exec(error)
  if (missing) return { kind: 'app_not_installed', repo: missing[1] }
  return NETWORK.test(error) ? { kind: 'network' } : { kind: 'other' }
}

/** Something to read, named by a code so the panel can say it in the owner's language. */
export const triedOf = (code: DoctorTried['code'], values: DoctorSayValues = {}): DoctorTried => ({
  code,
  values,
})
/** What was tried, in English: what the API says in `cause`. */
export const triedText = (what: DoctorTried) => DOCTOR_TRIED_EN[what.code](what.values)

/** The check run the factory reports on a commit it verified. */
export const FACTORY_CHECK_RUN = 'loopfactory/verify'

/** Every diagnosis, in the order the report lists them. */
export const DOCTOR_ITEMS = [
  'issues_disabled',
  'app_access',
  'app_events',
  'branches',
  'label',
  'auto_merge',
  'merge_queue',
  'ci_silent',
  'checks_parity',
  'publish_mode',
  'recipe',
  'sandbox',
  'provider_checks',
  'security_model',
  'assistant_provider',
  'looptrace',
  'trust',
  'trust_events',
  'trust_guard',
  'agent_guide',
  'lockfile',
  'test_entry',
  'watch_monitor',
] as const satisfies readonly DoctorItemId[]

/** What LoopTrace behind the Console says it is, whether it is ready, and the version the recorded copy came from. */
export type LoopTraceFacts = {
  name: string
  version: string
  gitSha: string
  buildTime: string
  ready: boolean
  recorded: { version: string; gitSha: string }
}

/** Which build of the LoopScale trust layer answered behind the Console (#1955). */
export type TrustFacts = { name: string; build: string; gitSha: string }

/** How many enforcement events the trust layer logged in the last day, per policy (#1960). */
export type TrustEventsFacts = { counts: Record<string, number> }
/** The last time the trust layer's guard was not reached (#1956): when, how long ago, and what came back. */
export type TrustGuardFacts = { at: string; ageMs: number; error: string }

/** Whether the App reaches the repository, what its installation was granted and what the factory asks for. */
export type AccessFacts = {
  reachable: boolean
  granted: Record<string, string>
  needed: Record<string, string>
}

/** The recent commits the checks of the integration branch report on, each with the names that reported. */
export type RecentChecks = {
  commits: { sha: string; checks: string[] }[]
  /** How many of those commits are heads of pull requests into the branch. */
  pullRequests: number
}

/** What says how a repository publishes, read on `ref`. */
export type PublishFacts = {
  ref: string
  /** `.changeset/config.json` is there. */
  changesets: boolean
  /** The workflows a pushed tag starts, by path. */
  tagWorkflows: string[]
  /** The version in the root package.json, when there is one. */
  manifestVersion: string | undefined
  /** The `v` tags of the repository, which the factory's next tag follows. */
  versionTags: string[]
}

/** What the App subscribes to, where its settings are and, when known, the account that owns it. */
export type EventsFacts = { events: string[]; settingsUrl: string; owner?: string }

export type RecipeFacts = {
  /** Why the recipe cannot be used. */
  problem?: string
  /** The same reason as a kind and its parts, so the panel can say it in the owner's language. */
  why?: RecipeWhy
  /** Domains the recipe asks for that the owner has not approved. */
  pending: string[]
  /** The recipe file on GitHub. */
  url: string
}

export type SandboxFacts = {
  /** The latest failure of a run of the repository that was the sandbox provider refusing. */
  refusal?: { taskId: number; at: string; error: string }
  /** When a sandbox last started for the repository. */
  lastStartedAt?: string
  /** Sandboxes up on the account against its limit, and how many have an owner at work. Unset when it cannot be listed. */
  slots?: Read<{ up: number; limit: number; atWork: number }>
  /** Whether the template of the repository's non-default image exists on the provider. Unset for the default image or a provider that cannot say. */
  image?: Read<{ name: string; provider: string; available: boolean }>
}

export type ProviderChecksFacts = {
  proofs: ProviderProofs
  latest: StoredProof | null
  checks: StoredProof['checks'] | null
  proven: StoredProof['results']
  provenSha: string | null
}

/** A delivery of a watch's monitor, as LoopTrace lists it. */
export type MonitorDeliveryFact = {
  status: 'pending' | 'delivering' | 'delivered' | 'failed'
  attempts: number
  lastResponseStatus?: number
  lastError?: string
  createdAt: string
}

/** The LoopTrace monitor of each open configuration watch of the repository, with its last deliveries, newest first. */
export type WatchMonitorFacts = {
  monitors: { watchId: number; monitorId: string; deliveries: MonitorDeliveryFact[] }[]
}

export type DoctorFacts = {
  repo: string
  /** The branch the factory integrates into. */
  integration: string
  settings: Read<RepositorySettings>
  access: Read<AccessFacts>
  events: Read<EventsFacts>
  /** The three branch heads checked on GitHub and any that were absent. */
  branches: Read<{
    names: { integration: string; preRelease: string; release: string }
    missing: string[]
  }>
  /** The repository labels used to start work and request approval. */
  label: Read<{ name: string; exists: boolean }[]>
  /** The status checks the integration branch requires. */
  required: Read<string[]>
  /** The merge queues the rulesets of the integration and pre-release branches require: the branches with one. */
  mergeQueues: Read<{
    integration: string
    preRelease: string
    queued: { branch: string; mergeMethod: string }[]
  }>
  recent: Read<RecentChecks>
  /** The names of the checks the factory runs for the repository. */
  factoryChecks: Read<string[]>
  publish: Read<PublishFacts>
  recipe: Read<RecipeFacts>
  sandbox: Read<SandboxFacts>
  provider?: SandboxProviderName
  /** The latest request and saved checks alongside the last result on each provider. */
  providerProofs: Read<ProviderChecksFacts>
  openRouter: Read<
    | {
        /** Undefined means that endpoint could not be read. A null allowance is unlimited. */
        balance: number | undefined
        allowance: number | null | undefined
        minimum: number
        configured: string[]
        available: string[] | undefined
      }
    | undefined
  >
  securityPass: Read<{ model: string | null } | undefined>
  /** LoopTrace behind the Console, beside the version its recorded OpenAPI copy came from; undefined when tracing is off. */
  loopTrace: Read<LoopTraceFacts | undefined>
  /** The trust layer behind the Console; undefined when it is off. */
  trust: Read<TrustFacts | undefined>
  /** The trust layer's enforcement log of the last day; undefined when it is off. */
  trustEvents: Read<TrustEventsFacts | undefined>
  /** The last time the guard over published text was not reached; undefined when it never was. */
  trustGuard: Read<TrustGuardFacts | undefined>
  /** Whether `AGENTS.md` or `CLAUDE.md` is at the root of the integration branch. */
  guide: Read<string | undefined>
  /** The root package.json of the integration branch, undefined when there is none. */
  manifest: Read<string | undefined>
  /** The lockfile beside it, when there is one. */
  lockfile: Read<string | undefined>
  /** The Go manifest at the root of the integration branch (`go.work`, else `go.mod`), undefined when there is none. */
  goModule: Read<string | undefined>
  /** The sandbox image the repository chose; a setting, not a read. */
  image: SandboxImage
  /** Whether the recipe on the integration branch declares checks. */
  recipeChecks: Read<boolean>
  /** Whether the owner saved checks for the repository. */
  savedChecks: boolean
  /** The monitors of the repository's open configuration watches and their deliveries (#1887). */
  watchMonitors: Read<WatchMonitorFacts>
}

/**
 * An item that is not fine. Its sentences come from the code, so the panel can say them in the owner's
 * language from the same code and values.
 */
const problem = (
  id: DoctorItemId,
  status: 'warn' | 'blocked' | 'unknown',
  code: DoctorSayCode,
  values: DoctorSayValues,
  extra: { link?: string; canRepair?: boolean } = {},
): DoctorItem => ({
  id,
  status,
  cause: DOCTOR_SAY_EN[code].cause(values),
  repair: DOCTOR_SAY_EN[code].repair(values),
  ...(extra.link === undefined ? {} : { link: extra.link }),
  canRepair: extra.canRepair ?? false,
  say: { code, values },
})

/** The failure as values: its kind, and for a status from GitHub the status and what GitHub said. */
function failureValues(error: string): DoctorSayValues {
  const failure = failureOf(error)
  if (failure.kind === 'github_status') {
    return { errorKind: failure.kind, errorStatus: failure.status, errorDetail: failure.detail }
  }
  return failure.kind === 'app_not_installed'
    ? { errorKind: failure.kind, errorRepo: failure.repo }
    : { errorKind: failure.kind }
}

const unknownItem = (id: DoctorItemId, { tried, error, what }: Unread): DoctorItem =>
  problem(id, 'unknown', 'unknown', {
    tried,
    error,
    ...failureValues(error),
    ...(what ? { what: what.code, ...what.values } : {}),
  })

/** An item that is fine: its sentence has a code too, so the panel can show verified branches. */
const fine = (id: DoctorItemId, code: DoctorSayCode, values: DoctorSayValues = {}): DoctorItem => ({
  id,
  status: 'ok',
  cause: DOCTOR_SAY_EN[code].cause(values),
  repair: '',
  canRepair: false,
  say: { code, values },
})

export function issuesItem(repo: string, settings: Read<RepositorySettings>): DoctorItem {
  if (!settings.read) return unknownItem('issues_disabled', settings)
  if (settings.value.hasIssues) return fine('issues_disabled', 'ok_issues')
  return problem(
    'issues_disabled',
    'blocked',
    'issues_off',
    { repo },
    {
      link: `https://github.com/${repo}/settings`,
    },
  )
}

const LEVEL: Record<string, number> = { read: 1, write: 2, admin: 3 }
/** Whether what an installation was granted covers what is needed: `write` covers `read`. */
const covers = (granted: string | undefined, needed: string) =>
  (LEVEL[String(granted)] ?? 0) >= LEVEL[needed]

export function appAccessItem(repo: string, access: Read<AccessFacts>): DoctorItem {
  if (!access.read) return unknownItem('app_access', access)
  const { reachable, granted, needed } = access.value
  const link = `https://github.com/${repo}/settings/installations`
  if (!reachable) {
    return problem('app_access', 'blocked', 'app_unreachable', { repo }, { link })
  }
  const lacking = Object.entries(needed)
    .filter(([name, level]) => !covers(granted[name], level))
    .map(([name, level]) => `${name}: ${level}`)
  if (lacking.length === 0) {
    return fine('app_access', 'ok_app_access', { repo })
  }
  return problem(
    'app_access',
    'blocked',
    'app_lacks',
    { repo, lacking: lacking.join(', ') },
    { link },
  )
}

export function appEventsItem(events: Read<EventsFacts>): DoctorItem {
  if (!events.read) return unknownItem('app_events', events)
  const missing = missingRoutedEvents(events.value.events)
  if (missing.length === 0) {
    return fine('app_events', 'ok_app_events')
  }
  return problem(
    'app_events',
    'warn',
    'app_events',
    { missing: missing.join(', '), ...(events.value.owner ? { owner: events.value.owner } : {}) },
    { link: events.value.settingsUrl },
  )
}

export function branchesItem(repo: string, branches: DoctorFacts['branches']): DoctorItem {
  if (!branches.read) return unknownItem('branches', branches)
  const { names, missing } = branches.value
  if (missing.length === 0) {
    return fine('branches', 'ok_branches', names)
  }
  const releaseMissing = missing.includes(names.release)
  return problem(
    'branches',
    'blocked',
    'branches_missing',
    { repo, missing: missing.join(', '), ...(releaseMissing ? { release: names.release } : {}) },
    { link: `https://github.com/${repo}/branches`, canRepair: !releaseMissing },
  )
}

export function labelItem(repo: string, label: DoctorFacts['label']): DoctorItem {
  if (!label.read) return unknownItem('label', label)
  const missing = label.value.filter((l) => !l.exists).map((l) => l.name)
  if (!missing.length) return fine('label', 'ok_label')
  return problem(
    'label',
    'warn',
    'label_missing',
    { repo, missing: missing.join(', ') },
    {
      link: `https://github.com/${repo}/labels`,
      canRepair: true,
    },
  )
}

/**
 * When the integration branch requires status checks the factory merges nothing itself: it turns on
 * auto-merge with a merge commit, and GitHub refuses that unless the repository allows both.
 */
export function autoMergeItem(
  repo: string,
  integration: string,
  required: Read<string[]>,
  settings: Read<RepositorySettings>,
): DoctorItem {
  if (!required.read) return unknownItem('auto_merge', required)
  if (!settings.read) return unknownItem('auto_merge', settings)
  if (required.value.length === 0) {
    return fine('auto_merge', 'ok_auto_merge_free', { integration })
  }
  const { allowAutoMerge, allowMergeCommit } = settings.value
  const off: DoctorSayValues = {
    ...(allowAutoMerge === false ? { autoMerge: 'off' } : {}),
    ...(allowMergeCommit === false ? { mergeCommit: 'off' } : {}),
  }
  if (Object.keys(off).length > 0) {
    return problem(
      'auto_merge',
      'blocked',
      'auto_merge_off',
      { integration, repo, ...off },
      { link: `https://github.com/${repo}/settings` },
    )
  }
  if (allowAutoMerge === undefined || allowMergeCommit === undefined) {
    const what = triedOf('merge_settings', { repo })
    return problem('auto_merge', 'unknown', 'unknown_unanswered', {
      tried: triedText(what),
      what: what.code,
      ...what.values,
    })
  }
  return fine('auto_merge', 'ok_auto_merge_allowed', { integration, repo })
}

/**
 * A branch whose rulesets require a merge queue takes a pull request only through that queue. The factory does not
 * enqueue, so it never turns on auto-merge or merges there: it refuses to integrate (`integrate`) or promote
 * (`pinPromotion`) into it, with the reason, and leaves the pull request open. A queue on the integration branch
 * blocks every integration; one on the pre-release branch only holds the promotion.
 */
export function mergeQueueItem(queues: DoctorFacts['mergeQueues']): DoctorItem {
  if (!queues.read) return unknownItem('merge_queue', queues)
  const { integration, preRelease, queued } = queues.value
  if (queued.length === 0)
    return fine('merge_queue', 'ok_merge_queue_none', { integration, preRelease })
  return problem(
    'merge_queue',
    queued.some((q) => q.branch === integration) ? 'blocked' : 'warn',
    'merge_queue',
    {
      queued: queued.map((q) => `${q.branch} (${q.mergeMethod.toLowerCase()})`).join(', '),
      branches: queued.map((q) => q.branch).join(', '),
    },
  )
}

/** The required checks that are the repository's own: the factory reports its own check itself. */
const ofTheRepository = (required: string[]) =>
  required.filter((name) => name !== FACTORY_CHECK_RUN)

/**
 * A required check that reports on no recent commit never will on the next one either: its workflow was
 * disabled (GitHub does that to a repository left alone for 60 days) or nothing triggers it, and a pull
 * request that waits for it waits forever. It is read from the check runs and statuses of recent commits,
 * which the App may read; the state of a workflow would take a permission it does not have.
 */
export function ciSilentItem(
  repo: string,
  integration: string,
  required: Read<string[]>,
  recent: Read<RecentChecks>,
): DoctorItem {
  if (!required.read) return unknownItem('ci_silent', required)
  if (!recent.read) return unknownItem('ci_silent', recent)
  const wanted = ofTheRepository(required.value)
  if (wanted.length === 0) {
    return fine('ci_silent', 'ok_ci_free', { integration })
  }
  const { commits, pullRequests } = recent.value
  const silent = wanted.filter((name) => !commits.some((commit) => commit.checks.includes(name)))
  if (silent.length === 0) {
    return fine('ci_silent', 'ok_ci_reported', { integration })
  }
  // With no pull request to look at, a workflow that runs only on pull requests looks silent too.
  return problem(
    'ci_silent',
    pullRequests > 0 ? 'blocked' : 'warn',
    'ci_silent',
    { integration, silent: silent.join(', '), commits: String(commits.length) },
    { link: `https://github.com/${repo}/actions` },
  )
}

const words = (name: string) => name.toLowerCase().match(/[a-z0-9]+/g) ?? []

/**
 * Whether a required check is the same thing as a check of the factory, by name: every word of the
 * factory's name is a word of the required one, so `lint` answers for `CI / Lint (node 22)`.
 */
function counterpart(required: string, check: string): boolean {
  const have = new Set(words(required))
  const named = words(check)
  return named.length > 0 && named.every((word) => have.has(word))
}

/**
 * A check the integration branch requires and the factory does not run is a failure the factory learns of
 * from CI, after its own checks passed and the review approved.
 */
export function checksParityItem(
  integration: string,
  required: Read<string[]>,
  factoryChecks: Read<string[]>,
): DoctorItem {
  if (!required.read) return unknownItem('checks_parity', required)
  if (!factoryChecks.read) return unknownItem('checks_parity', factoryChecks)
  const alone = ofTheRepository(required.value).filter(
    (name) => !factoryChecks.value.some((check) => counterpart(name, check)),
  )
  if (alone.length === 0) {
    return fine('checks_parity', 'ok_checks_parity', { integration })
  }
  return problem(
    'checks_parity',
    'warn',
    'checks_alone',
    { integration, alone: alone.join(', ') },
    { link: '/repositories' },
  )
}

/** Whether a workflow file is started by a pushed tag: its `push` trigger names tags. */
export function runsOnTag(workflow: string): boolean {
  const document = parseDocument(workflow)
  if (document.errors.length > 0) return false
  const parsed = document.toJS() as { on?: { push?: { tags?: unknown } | null } } | null
  const tags = parsed?.on?.push?.tags
  return tags !== undefined && tags !== null && [tags].flat().length > 0
}

/** The version a package.json carries, when it is JSON and has one. */
export function manifestVersion(text: string): string | undefined {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    // A manifest that is not JSON carries no version, which is what the item then says.
    return undefined
  }
  const version = (json as { version?: unknown } | null)?.version
  return typeof version === 'string' ? version : undefined
}

export const publishMode = (publish: PublishFacts): PublishMode => {
  if (publish.changesets) return 'changesets'
  return publish.tagWorkflows.length > 0 ? 'tag' : 'none'
}

const BUMPS = ['patch', 'minor', 'major'] as const

/** The tags the factory may give the next release: one for each bump after the highest `v` tag. */
const nextTags = (versionTags: string[]) => {
  const latest = highestVersion(versionTags)
  return [...new Set(BUMPS.map((bump) => nextVersion(latest, bump)))]
}

const oneOf = (names: string[]) =>
  names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`

/**
 * A workflow that publishes on a tag publishes what the manifest says, not what the tag says: when the two
 * differ, the release carries one version and the package another.
 */
function tagItem(repo: string, publish: PublishFacts): DoctorItem {
  const [workflow] = publish.tagWorkflows
  const link = `https://github.com/${repo}/blob/${publish.ref}/${workflow}`
  const version = publish.manifestVersion
  if (version === undefined) {
    return problem(
      'publish_mode',
      'warn',
      'tag_no_version',
      { workflow, ref: publish.ref },
      { link },
    )
  }
  const next = nextTags(publish.versionTags)
  if (next.includes(`v${version}`)) {
    return fine('publish_mode', 'ok_tag', { workflow, ref: publish.ref, version })
  }
  return problem(
    'publish_mode',
    'warn',
    'tag_mismatch',
    { workflow, ref: publish.ref, version, next: oneOf(next) },
    { link },
  )
}

export function publishItem(repo: string, publish: Read<PublishFacts>): DoctorItem {
  if (!publish.read) return unknownItem('publish_mode', publish)
  const mode = publishMode(publish.value)
  if (mode === 'changesets') {
    return fine('publish_mode', 'ok_changesets', { ref: publish.value.ref, repo })
  }
  if (mode === 'tag') return tagItem(repo, publish.value)
  return fine('publish_mode', 'ok_none', { repo })
}

export function recipeItem(recipe: Read<RecipeFacts>): DoctorItem {
  if (!recipe.read) return unknownItem('recipe', recipe)
  const { problem: reason, why, pending, url } = recipe.value
  if (reason !== undefined) {
    return problem(
      'recipe',
      'blocked',
      'recipe_problem',
      { problem: reason, ...why },
      { link: url },
    )
  }
  if (pending.length === 0) {
    return fine('recipe', 'ok_recipe')
  }
  return problem(
    'recipe',
    'warn',
    'recipe_pending',
    { pending: pending.join(', ') },
    { link: '/repositories' },
  )
}

/** A provider's plan used up (Vercel: `Hobby plan usage limit exceeded`). */
const USAGE_LIMIT = /usage limit exceeded/i
const BAD_KEY = /Status code 401|invalid api key/i

/**
 * Whether the detail of a failed run is the sandbox provider refusing: an environment failure about credit
 * or spending, or a key the provider does not accept. Other environment failures pass on their own.
 */
export function sandboxProviderRefused(
  detail: Record<string, unknown> | null | undefined,
): boolean {
  const error = String(detail?.error ?? '')
  if (BAD_KEY.test(error)) return true
  if (retryableFailure(detail) !== 'environment') return false
  return (
    SANDBOX_PROVIDER_BLOCKED.test(error) ||
    USAGE_LIMIT.test(error) ||
    SANDBOX_TEMPLATE_MISSING.test(error)
  )
}

export function sandboxItem(sandbox: Read<SandboxFacts>): DoctorItem {
  if (!sandbox.read) return unknownItem('sandbox', sandbox)
  const { refusal, lastStartedAt, image } = sandbox.value
  if (image && !image.read) return unknownItem('sandbox', image)
  if (image?.read && !image.value.available) {
    return problem('sandbox', 'blocked', 'sandbox_image_missing', {
      image: image.value.name,
      provider: image.value.provider,
    })
  }
  // A listing that failed is not a count: it is said not to be known, with what was tried.
  const slots = sandbox.value.slots?.read ? sandbox.value.slots.value : undefined
  // With no start to compare, the date is not a number and nothing is at or after the refusal.
  if (!refusal || Date.parse(lastStartedAt ?? '') >= Date.parse(refusal.at)) {
    if (sandbox.value.slots && !sandbox.value.slots.read) {
      return unknownItem('sandbox', sandbox.value.slots)
    }
    return slots
      ? fine('sandbox', 'ok_sandbox_slots', {
          up: String(slots.up),
          limit: String(slots.limit),
          atWork: String(slots.atWork),
        })
      : fine('sandbox', 'ok_sandbox')
  }
  return problem(
    'sandbox',
    'blocked',
    'sandbox_refused',
    {
      taskId: String(refusal.taskId),
      at: refusal.at,
      error: refusal.error,
      ...(slots && {
        up: String(slots.up),
        limit: String(slots.limit),
        atWork: String(slots.atWork),
      }),
    },
    { link: `/tasks/${refusal.taskId}` },
  )
}

const PROVIDER_LABEL = { vercel: 'Vercel', docker: 'Docker', e2b: 'E2B' } as const

/**
 * A proof on the configured provider is enough. Keep warnings for observed differences between
 * providers. Without a known selection, require evidence on every provider.
 */
export function providerChecksItem(
  facts: Read<ProviderChecksFacts>,
  provider?: SandboxProviderName,
): DoctorItem {
  if (!facts.read) return unknownItem('provider_checks', facts)
  const { proofs, latest, checks, proven, provenSha } = facts.value
  // Saving settings can discard a check's proof without changing the historical results.
  // A new request can also fail without replacing those results.
  const saved = checks ?? []
  const passed = (results: StoredProof['results']) =>
    saved.every(({ name, command }) =>
      results.some((r) => r.name === name && r.command === command && r.status === 'passed'),
    )
  const current =
    saved.length > 0 && passed(proven) && latest?.status === 'done' && passed(latest.results)
  const triedOn = (name: SandboxProviderName) => {
    const proof = proofs[name]
    if (!proof || !current || !latest || !provenSha || latest.sha !== provenSha) return false
    if (proof.failed.length) return true
    return (
      proof.sha === provenSha &&
      Date.parse(proof.at) >= Date.parse(latest.at) &&
      saved.every((check) => proof.passed.includes(check.name))
    )
  }
  const tried = SANDBOX_PROVIDERS.filter(triedOn)
  const passedOn = tried.filter((name) => proofs[name]!.failed.length === 0)
  const names = (list: readonly (keyof typeof PROVIDER_LABEL)[]) =>
    list.map((name) => PROVIDER_LABEL[name]).join(', ')
  const link = '/repositories#prove-checks'
  const failedOn = tried.find((name) => proofs[name]!.failed.length > 0)
  if (passedOn.length > 0 && failedOn) {
    return problem(
      'provider_checks',
      'warn',
      'provider_checks_failed',
      {
        provider: PROVIDER_LABEL[failedOn],
        checks: proofs[failedOn]!.failed.join(', '),
        passedOn: names(passedOn),
      },
      { link },
    )
  }
  const untried = (provider ? [provider] : SANDBOX_PROVIDERS).filter(
    (name) => !tried.includes(name),
  )
  if (passedOn.length === 0 || untried.length > 0) {
    return problem(
      'provider_checks',
      'unknown',
      'provider_checks_untried',
      { providers: names(untried.length > 0 ? untried : tried), passedOn: names(passedOn) },
      { link },
    )
  }
  return fine('provider_checks', 'ok_provider_checks', { providers: names(passedOn) })
}

/** The files the doctor looks for at the root, which `doctor-facts.ts` reads. */
export const AGENT_GUIDES = ['AGENTS.md', 'CLAUDE.md'] as const
export const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb'] as const
/** The files that make a repository a Go one, the workspace first. */
export const GO_MANIFESTS = ['go.work', 'go.mod'] as const

/** What was tried for a file of the repository, with the ref it was read on. */
export const fileTried = (repo: string, path: string, ref: string) =>
  triedOf('file', { repo, path, ref })

type CodebaseFacts = Pick<DoctorFacts, 'repo' | 'integration' | 'manifest' | 'goModule'>

/**
 * With no package.json, what the item is: not applicable for a repository the factory knows no files of, unknown
 * when the Go manifest could not be read, and for a Go repository what `go` says. Undefined with a package.json.
 */
function withoutManifest(
  id: DoctorItemId,
  facts: CodebaseFacts,
  go: (file: string) => DoctorItem,
): DoctorItem | undefined {
  const { manifest, goModule, repo, integration } = facts
  if (!manifest.read || manifest.value !== undefined) return undefined
  if (!goModule.read) return unknownItem(id, goModule)
  if (goModule.value !== undefined) return go(goModule.value)
  return fine(id, 'ok_not_applicable', { repo, ref: integration })
}

export function agentGuideItem(facts: Pick<DoctorFacts, 'repo' | 'integration' | 'guide'>) {
  const { repo, integration: ref, guide } = facts
  if (!guide.read) return unknownItem('agent_guide', guide)
  if (guide.value !== undefined)
    return fine('agent_guide', 'ok_agent_guide', { file: guide.value, ref })
  return problem('agent_guide', 'warn', 'agent_guide_missing', { repo, ref })
}

export function lockfileItem(facts: CodebaseFacts & Pick<DoctorFacts, 'lockfile'>): DoctorItem {
  const { repo, integration: ref, manifest, lockfile } = facts
  if (!manifest.read) return unknownItem('lockfile', manifest)
  // go.sum pins the modules of a Go repository, and the go command checks it: no lockfile to look for.
  const none = withoutManifest('lockfile', facts, (file) =>
    fine('lockfile', 'ok_go_module', { repo, ref, file }),
  )
  if (none) return none
  if (!lockfile.read) return unknownItem('lockfile', lockfile)
  if (lockfile.value !== undefined)
    return fine('lockfile', 'ok_lockfile', { file: lockfile.value, ref })
  return problem('lockfile', 'warn', 'lockfile_missing', { repo, ref })
}

function testSetup(text: string) {
  try {
    const pkg = JSON.parse(text) as {
      scripts?: { test?: unknown }
      packageManager?: unknown
    } | null
    const test = pkg?.scripts?.test
    return {
      hasTest: typeof test === 'string' && test.trim() !== '',
      packageManager: pkg?.packageManager,
    }
  } catch {
    return undefined
  }
}

/** Whether a package.json text has a `test` script; undefined when it is not JSON. */
export function hasTestScript(text: string): boolean | undefined {
  return testSetup(text)?.hasTest
}

const MANAGER_BY_LOCKFILE = new Map([
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['yarn.lock', 'yarn'],
])

/** Fixed commands only. The manifest tells us which manager to use and whether a test exists. */
export function suggestedChecks({
  manifest,
  lockfile,
}: Pick<DoctorFacts, 'manifest' | 'lockfile'>) {
  if (!manifest.read || !manifest.value || !lockfile.read) return undefined
  const setup = testSetup(manifest.value)
  if (!setup?.hasTest) return undefined
  const { packageManager } = setup
  if (packageManager !== undefined && typeof packageManager !== 'string') return undefined
  const declared = packageManager?.split('@')[0]
  const file = lockfile.value
  const manager = file ? MANAGER_BY_LOCKFILE.get(file) : declared
  if (declared !== undefined && declared !== manager) return undefined
  if (manager !== 'npm' && manager !== 'pnpm' && manager !== 'yarn') return undefined

  const install =
    manager === 'npm'
      ? file
        ? 'npm ci'
        : 'npm install'
      : `corepack enable && ${manager} install${file ? ' --frozen-lockfile' : ''}`
  return [
    { name: 'install', command: install },
    { name: 'test', command: `${manager} test` },
  ]
}

export function testEntryItem(
  facts: CodebaseFacts & Pick<DoctorFacts, 'recipeChecks' | 'savedChecks' | 'image'>,
): DoctorItem {
  const { repo, integration: ref, manifest, recipeChecks, savedChecks } = facts
  const ok = (source: string) => fine('test_entry', 'ok_test_entry', { source })
  // Only the go image has the Go toolchain a Go repository's tests and linters need.
  const none = withoutManifest('test_entry', facts, (file) =>
    facts.image === 'go'
      ? fine('test_entry', 'ok_go_module', { repo, ref, file })
      : problem('test_entry', 'warn', 'go_image_needed', { repo, ref, file, image: facts.image }),
  )
  if (none) return none
  if (savedChecks) return ok('the checks saved for the repository')
  if (recipeChecks.read && recipeChecks.value) return ok('the recipe')
  const script =
    manifest.read && manifest.value !== undefined ? hasTestScript(manifest.value) : undefined
  if (script) return ok('the test script of package.json')
  if (!manifest.read) return unknownItem('test_entry', manifest)
  if (script === undefined) {
    return unknownItem(
      'test_entry',
      unread(
        triedText(fileTried(repo, 'package.json', ref)),
        'package.json is not valid JSON',
        fileTried(repo, 'package.json', ref),
      ),
    )
  }
  if (!recipeChecks.read) return unknownItem('test_entry', recipeChecks)
  return problem('test_entry', 'warn', 'test_entry_missing', { repo, ref })
}

export function securityModelItem(pass: DoctorFacts['securityPass']): DoctorItem {
  if (!pass.read) return unknownItem('security_model', pass)
  if (!pass.value) return fine('security_model', 'ok_no_security_pass')
  if (!pass.value.model?.trim() || pass.value.model.trim() === 'default') {
    return problem(
      'security_model',
      'blocked',
      'security_model_missing',
      {},
      { link: '/agents?agent=security' },
    )
  }
  return fine('security_model', 'ok_security_model', { model: pass.value.model })
}

const CODEBASE_ITEMS: readonly DoctorItemId[] = ['agent_guide', 'lockfile', 'test_entry']
const familyOf = (id: DoctorItemId): DoctorFamily =>
  CODEBASE_ITEMS.includes(id) ? 'codebase' : 'operation'

export function assistantProviderItem(facts: DoctorFacts['openRouter']): DoctorItem {
  const id = 'assistant_provider'
  if (!facts.read) return problem(id, 'unknown', 'openrouter_unknown', { tried: facts.tried })
  if (!facts.value) return fine(id, 'ok_openrouter_unused')
  const { balance, allowance, minimum, configured, available } = facts.value
  const failed = []
  if (balance === undefined) failed.push('/api/v1/credits')
  if (allowance === undefined) failed.push('/api/v1/key')
  if (available === undefined) failed.push('/api/v1/models')
  const missing = available ? configured.filter((model) => !available.includes(model)) : []
  const values: DoctorSayValues = { minimum: String(minimum) }
  if (failed.length) values.tried = failed.join(', ')
  if (missing.length) values.model = missing.join(', ')
  if (allowance != null && allowance < minimum) values.allowance = String(allowance)

  // The minimum is a warning threshold: credit under it still runs work (#1943). Only an empty balance or
  // key limit, or a missing model, stops it.
  const empty = (balance !== undefined && balance <= 0) || (allowance != null && allowance <= 0)
  // The first problem determines the link. Keep the known causes even for a partial read.
  const status = failed.length ? 'unknown' : empty || missing.length ? 'blocked' : 'warn'
  if (balance !== undefined && balance < minimum)
    return problem(
      id,
      status,
      'openrouter_low',
      { ...values, remaining: String(balance) },
      { link: OPENROUTER_CREDITS },
    )
  if (values.allowance)
    return problem(
      id,
      status,
      'openrouter_limit',
      { ...values, remaining: values.allowance },
      { link: 'https://openrouter.ai/settings/keys' },
    )
  if (missing.length)
    return problem(id, status, 'openrouter_model', values, { link: 'https://openrouter.ai/models' })
  if (failed.length) return problem(id, 'unknown', 'openrouter_unknown', values)
  return fine(id, 'ok_openrouter')
}

/** How many of a monitor's last deliveries the doctor shows. */
export const MONITOR_DELIVERIES_SHOWN = 5

const deliveryText = (d: MonitorDeliveryFact) => {
  const answer = [d.lastResponseStatus, d.lastError].filter((x) => x !== undefined).join(' ')
  return `${d.status} at ${d.createdAt} after ${d.attempts} attempt${d.attempts === 1 ? '' : 's'}${answer ? ` (${answer})` : ''}`
}

const monitorText = (m: WatchMonitorFacts['monitors'][number]) =>
  `${m.monitorId}: ${
    m.deliveries.length === 0
      ? 'no delivery'
      : m.deliveries.slice(0, MONITOR_DELIVERIES_SHOWN).map(deliveryText).join(', ')
  }`

/**
 * The LoopTrace monitor of each open configuration watch and its last deliveries (#1887). A monitor whose last
 * deliveries hold a failed one warns: its breach may never have reached the factory, which then rests on the
 * measure pass reading the monitor's breaching traces.
 */
export function watchMonitorItem(repo: string, facts: Read<WatchMonitorFacts>): DoctorItem {
  const id = 'watch_monitor'
  if (!facts.read) return unknownItem(id, facts)
  const { monitors } = facts.value
  if (monitors.length === 0) return fine(id, 'ok_watch_monitor_none', { repo })
  const deliveries = monitors.map(monitorText).join('; ')
  const failed = monitors.filter((m) =>
    m.deliveries.slice(0, MONITOR_DELIVERIES_SHOWN).some((d) => d.status === 'failed'),
  )
  if (failed.length > 0) {
    return problem(id, 'warn', 'watch_monitor_failed', {
      repo,
      monitor: failed.map((m) => m.monitorId).join(', '),
      deliveries,
    })
  }
  return fine(id, 'ok_watch_monitor', { repo, deliveries })
}

const sameSha = (a: string, b: string) => {
  const [x, y] = [a.trim().toLowerCase(), b.trim().toLowerCase()]
  return x !== '' && y !== '' && (x.startsWith(y) || y.startsWith(x))
}
const bareVersion = (version: string) => version.trim().replace(/^v/, '')

/** Whether LoopTrace behind the Console is ready and on the version the factory's recorded contract came from (#1894). */
export function loopTraceItem(facts: DoctorFacts['loopTrace']): DoctorItem {
  const id = 'looptrace'
  if (!facts.read) return unknownItem(id, facts)
  if (!facts.value) return fine(id, 'ok_looptrace_off')
  const { version, gitSha, ready, recorded } = facts.value
  const values: DoctorSayValues = {
    version: version || '?',
    gitSha: gitSha || '?',
    recordedVersion: recorded.version,
    recordedSha: recorded.gitSha,
    ready: ready ? 'yes' : 'no',
  }
  const onRecorded = gitSha
    ? sameSha(gitSha, recorded.gitSha)
    : bareVersion(version) === bareVersion(recorded.version)
  if (!onRecorded) return problem(id, 'warn', 'looptrace_other_version', values)
  if (!ready) return problem(id, 'warn', 'looptrace_not_ready', values)
  return fine(id, 'ok_looptrace', values)
}

/** Which build of the trust layer answered `GET version` behind the Console (#1955), or `unknown` with what was tried. */
export function trustItem(facts: DoctorFacts['trust']): DoctorItem {
  const id = 'trust'
  if (!facts.read) return unknownItem(id, facts)
  if (!facts.value) return fine(id, 'ok_trust_off')
  return fine(id, 'ok_trust', { build: facts.value.build })
}

/**
 * How many enforcement events the trust layer logged in the last day, per policy (#1960), read from `GET
 * enforcement-events`; or `unknown` with what was tried and why.
 */
export function trustEventsItem(facts: DoctorFacts['trustEvents']): DoctorItem {
  const id = 'trust_events'
  if (!facts.read) return unknownItem(id, facts)
  if (!facts.value) return fine(id, 'ok_trust_events_off')
  const counts = Object.entries(facts.value.counts).sort(([a], [b]) => a.localeCompare(b))
  if (counts.length === 0) return fine(id, 'ok_trust_events_none')
  return fine(id, 'ok_trust_events', {
    counts: counts.map(([policy, count]) => `${policy} ${count}`).join(', '),
  })
}

/** How long a guard that was not reached stays a warning: a day, the time its retried steps take to pass again. */
export const TRUST_GUARD_WINDOW_MS = 24 * 60 * 60_000

/**
 * Whether the trust layer's guard answered the posts of the last day (#1956). Nothing was posted when it did not,
 * and the step is retried, so the doctor warns until a day has passed since the last time.
 */
export function trustGuardItem(
  trust: DoctorFacts['trust'],
  guard: DoctorFacts['trustGuard'],
): DoctorItem {
  const id = 'trust_guard'
  if (trust.read && !trust.value) return fine(id, 'ok_trust_guard_off')
  if (!guard.read) return unknownItem(id, guard)
  const failure = guard.value
  if (failure && failure.ageMs < TRUST_GUARD_WINDOW_MS) {
    return problem(id, 'warn', 'trust_guard_failed', { at: failure.at, error: failure.error })
  }
  return fine(id, 'ok_trust_guard')
}

/** The report: one item for each diagnosis, in the order of `DOCTOR_ITEMS`. */
export function diagnose(facts: DoctorFacts): DoctorItem[] {
  const { repo, integration, required, settings } = facts
  const items = [
    issuesItem(repo, settings),
    appAccessItem(repo, facts.access),
    appEventsItem(facts.events),
    branchesItem(repo, facts.branches),
    labelItem(repo, facts.label),
    autoMergeItem(repo, integration, required, settings),
    mergeQueueItem(facts.mergeQueues),
    ciSilentItem(repo, integration, required, facts.recent),
    checksParityItem(integration, required, facts.factoryChecks),
    publishItem(repo, facts.publish),
    recipeItem(facts.recipe),
    sandboxItem(facts.sandbox),
    providerChecksItem(facts.providerProofs, facts.provider),
    securityModelItem(facts.securityPass),
    assistantProviderItem(facts.openRouter),
    loopTraceItem(facts.loopTrace),
    trustItem(facts.trust),
    trustEventsItem(facts.trustEvents),
    trustGuardItem(facts.trust, facts.trustGuard),
    agentGuideItem(facts),
    lockfileItem(facts),
    testEntryItem(facts),
    watchMonitorItem(repo, facts.watchMonitors),
  ]
  return items.map((item) => ({ ...item, family: familyOf(item.id) }))
}

/** The items the factory repairs itself, with what the App may do: create a branch, create a label. */
export type Repairable = 'branches' | 'label'

/** Why the factory cannot make a repair itself, for every item but the two it can. */
const NOT_ITS_TO_REPAIR: Record<Exclude<DoctorItemId, Repairable>, string> = {
  issues_disabled: 'the GitHub App has no permission to change the settings of a repository',
  app_access: 'only the owner of the account can change what the GitHub App reaches and may do',
  app_events: 'only the owner of the GitHub App can change the events it subscribes to',
  auto_merge: 'the GitHub App has no permission to change the settings of a repository',
  merge_queue: 'the GitHub App has no permission to change the rulesets of a repository',
  ci_silent: 'the GitHub App has no permission to enable a workflow or to see why it is silent',
  checks_parity: 'which command stands for a check of the repository is for its owner to say',
  publish_mode: 'the version a release carries is decided in the repository, by a commit',
  recipe: 'the recipe changes by a commit on the default branch, and a domain by your approval',
  sandbox: 'the credit and the key of the sandbox provider are outside the factory',
  assistant_provider: 'the owner manages OpenRouter credit and assistant models',
  looptrace:
    'LoopTrace is deployed behind the Console, and its recorded OpenAPI copy changes by a commit',
  trust:
    'the trust layer is deployed behind the Console, and its key is set where the factory is deployed',
  trust_events: 'the trust layer keeps its own enforcement log behind the Console',
  trust_guard:
    'the trust layer is deployed behind the Console, and its key is set where the factory is deployed',
  security_model: 'the owner chooses the security model on the Agents page',
  provider_checks:
    "which provider a recipe runs on is the owner's choice, and a proof is asked for in the panel",
  agent_guide: 'the GitHub App cannot write files outside a task',
  lockfile: 'the GitHub App cannot write files outside a task',
  test_entry: 'the GitHub App cannot write files outside a task',
  watch_monitor: "what LoopTrace's webhook reaches is set where the factory is deployed",
}

/** Why an item cannot be repaired by the factory, or nothing for the ones it repairs. */
export function repairRefusal(id: DoctorItemId): string | undefined {
  const why = (NOT_ITS_TO_REPAIR as Record<string, string | undefined>)[id]
  return why === undefined ? undefined : `the factory cannot repair ${id} itself: ${why}`
}
