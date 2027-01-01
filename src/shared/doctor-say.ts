import { SANDBOX_TEMPLATE_MISSING } from './panel'

/**
 * The sentences of the repository doctor for an item that is not fine. The doctor sends the code and the
 * values with each item, so the panel can say the same thing in the owner's language; the English here is
 * also what the API answers with in `cause` and `repair`.
 */
export const DOCTOR_SAY_CODES = [
  'unknown',
  'unknown_unanswered',
  'issues_off',
  'app_unreachable',
  'app_lacks',
  'app_events',
  'branches_missing',
  'label_missing',
  'auto_merge_off',
  'merge_queue',
  'ci_silent',
  'checks_alone',
  'tag_no_version',
  'tag_mismatch',
  'recipe_problem',
  'recipe_pending',
  'sandbox_refused',
  'sandbox_image_missing',
  'openrouter_low',
  'openrouter_limit',
  'openrouter_model',
  'openrouter_unknown',
  'ok_openrouter',
  'ok_openrouter_unused',
  'looptrace_other_version',
  'looptrace_not_ready',
  'ok_looptrace',
  'ok_looptrace_off',
  'ok_trust',
  'ok_trust_off',
  'ok_trust_events',
  'ok_trust_events_none',
  'ok_trust_events_off',
  'trust_guard_failed',
  'ok_trust_guard',
  'ok_trust_guard_off',
  'security_model_missing',
  'provider_checks_failed',
  'provider_checks_untried',
  'agent_guide_missing',
  'lockfile_missing',
  'test_entry_missing',
  'go_image_needed',
  'watch_monitor_failed',
  'ok_issues',
  'ok_app_access',
  'ok_app_events',
  'ok_branches',
  'ok_label',
  'ok_auto_merge_free',
  'ok_auto_merge_allowed',
  'ok_merge_queue_none',
  'ok_ci_free',
  'ok_ci_reported',
  'ok_checks_parity',
  'ok_tag',
  'ok_changesets',
  'ok_none',
  'ok_recipe',
  'ok_sandbox',
  'ok_sandbox_slots',
  'ok_security_model',
  'ok_no_security_pass',
  'ok_provider_checks',
  'ok_agent_guide',
  'ok_lockfile',
  'ok_test_entry',
  'ok_not_applicable',
  'ok_go_module',
  'ok_watch_monitor',
  'ok_watch_monitor_none',
] as const

/** Every thing the doctor tries to read; an item it could not read says which, so the panel can name it. */
export const DOCTOR_TRIED_CODES = [
  'settings',
  'branches',
  'labels',
  'required',
  'recent',
  'publish',
  'recipe',
  'installation',
  'events',
  'runs',
  'sandboxes',
  'image',
  'token',
  'merge_settings',
  'security_pass',
  'merge_queue',
  'proofs',
  'file',
  'monitor_deliveries',
  'looptrace',
  'trust',
  'trust_events',
  'trust_guard',
] as const

export type DoctorTriedCode = (typeof DOCTOR_TRIED_CODES)[number]

export type DoctorTried = { code: DoctorTriedCode; values: DoctorSayValues }

/** What was tried, as a phrase that follows "Not known:", for each code. */
export type DoctorTriedSentences = Record<DoctorTriedCode, (v: DoctorSayValues) => string>

export const DOCTOR_TRIED_EN: DoctorTriedSentences = {
  settings: (v) => `reading the settings of ${v.repo}`,
  branches: (v) => `reading the branches of ${v.repo}`,
  labels: (v) => `reading the labels of ${v.repo}`,
  required: (v) => `reading the checks ${v.integration} requires on ${v.repo}`,
  recent: (v) => `reading the checks of the recent commits of ${v.integration} on ${v.repo}`,
  publish: (v) => `reading how ${v.repo} publishes`,
  recipe: (v) => `reading ${v.path} of ${v.repo}`,
  installation: (v) => `reading the installation of the GitHub App on ${v.repo}`,
  events: () => 'reading the events the GitHub App subscribes to',
  runs: (v) => `reading the failed runs of ${v.repo}`,
  sandboxes: () => 'reading the sandboxes the account has up',
  image: () => 'reading whether the sandbox provider has the template of the repository image',
  token: (v) => `minting a token for ${v.repo}`,
  merge_settings: (v) => `reading the merge settings of ${v.repo}`,
  security_pass: (v) => `reading the latest security pass of ${v.repo}`,
  merge_queue: (v) => `reading the rulesets of ${v.branches} on ${v.repo}`,
  proofs: (v) => `reading the proofs of the checks of ${v.repo}`,
  file: (v) => `reading ${v.path} on ${v.ref} of ${v.repo}`,
  monitor_deliveries: (v) =>
    `reading the deliveries of the LoopTrace monitors of the open configuration watches of ${v.repo}`,
  looptrace: (v) => `reading LoopTrace's version and readiness behind the Console at ${v.urls}`,
  trust: (v) => `reading the trust layer's version behind the Console at ${v.urls}`,
  trust_events: (v) => `reading the trust layer's enforcement events of the last day at ${v.urls}`,
  trust_guard: () => "reading the last time the trust layer's guard was not reached",
}

/** Why a recipe cannot be used, as the three ways `RecipeError` has of saying it. */
export const RECIPE_WHY_KINDS = ['not_json', 'invalid', 'status'] as const
export type RecipeWhyKind = (typeof RECIPE_WHY_KINDS)[number]

/** The rule an invalid recipe broke, which a reader says in its own language. */
export const RECIPE_RULES = ['type', 'too_small', 'too_big', 'unknown_keys', 'hostname'] as const

/** A recipe that cannot be used, as parts: the kind, where, and for `invalid`, the rule with its numbers. */
export type RecipeWhy = {
  kind: RecipeWhyKind
  repo: string
  path: string
  /** The English reason, for a rule this list does not know. */
  detail: string
  /** The field that broke the rule, as a dotted path; empty for the whole file. */
  at?: string
  rule?: (typeof RECIPE_RULES)[number]
  /** The type a value should have, the limit it crossed, what the limit counts, the fields not known. */
  expected?: string
  limit?: string
  origin?: string
  keys?: string
  /** Where a text that is not JSON breaks: the character, and the line and column when the parser says. */
  position?: string
  line?: string
  column?: string
}

/** How a read failed, from the words of the error: GitHub's status, a connection that broke, or anything else. */
export type DoctorFailure =
  | { kind: 'github_status'; status: string; detail: string }
  | { kind: 'network' }
  | { kind: 'app_not_installed'; repo: string }
  | { kind: 'other' }

/** The merge settings a repository has turned off, by the values the doctor sends. */
export const MERGE_SETTINGS = [
  ['autoMerge', '"Allow auto-merge"'],
  ['mergeCommit', '"Allow merge commits"'],
] as const

/** The names of the merge settings that are off, to be joined in the language of the reader. */
export const settingsOff = (v: DoctorSayValues) =>
  MERGE_SETTINGS.filter(([key]) => v[key] === 'off').map(([, name]) => name)

export type DoctorSayCode = (typeof DOCTOR_SAY_CODES)[number]

/** The values a sentence is built from, already joined into text. */
export type DoctorSayValues = Record<string, string>

export type DoctorSay = { code: DoctorSayCode; values: DoctorSayValues }

/** One code in one language: what is wrong, and the exact repair. */
export type DoctorSentence = {
  cause: (v: DoctorSayValues) => string
  repair: (v: DoctorSayValues) => string
}

export type DoctorSentences = Record<DoctorSayCode, DoctorSentence>

// Keep one provider item while giving each failed check its own sentence in both languages.
export function openRouterSentences(
  messages: Pick<
    DoctorSentences,
    'openrouter_low' | 'openrouter_limit' | 'openrouter_model' | 'openrouter_unknown'
  >,
) {
  const combined = (
    primary: 'openrouter_low' | 'openrouter_limit' | 'openrouter_model',
  ): DoctorSentence => {
    const describe = (part: keyof DoctorSentence) => (values: DoctorSayValues) => {
      const sentences = [messages[primary][part](values)]
      if (primary === 'openrouter_low' && values.allowance)
        sentences.push(messages.openrouter_limit[part]({ ...values, remaining: values.allowance }))
      if (primary !== 'openrouter_model' && values.model)
        sentences.push(messages.openrouter_model[part](values))
      if (values.tried) sentences.push(messages.openrouter_unknown[part](values))
      return sentences.join(' ')
    }
    return { cause: describe('cause'), repair: describe('repair') }
  }
  return {
    openrouter_low: combined('openrouter_low'),
    openrouter_limit: combined('openrouter_limit'),
    openrouter_model: combined('openrouter_model'),
    openrouter_unknown: messages.openrouter_unknown,
  }
}

export const DOCTOR_SAY_EN: DoctorSentences = {
  unknown: {
    cause: (v) => `Not known: ${v.tried} failed (${v.error}). Nothing is assumed to be fine.`,
    repair: () => 'Check again in a moment.',
  },
  unknown_unanswered: {
    cause: (v) =>
      `Not known: ${v.tried} failed (GitHub left them out of its answer). Nothing is assumed to be fine.`,
    repair: () => 'Check again in a moment.',
  },
  issues_off: {
    cause: (v) =>
      `Issues are turned off on ${v.repo}, so nobody can ask the factory for work there.`,
    repair: () =>
      'Turn Issues on under Settings, General, Features. A fork starts with Issues off. If you cannot change the settings, ask an administrator of the repository.',
  },
  app_unreachable: {
    cause: (v) => `The GitHub App does not reach ${v.repo}.`,
    repair: () =>
      'Add the repository to the installation of the App, on the page of the account that owns it.',
  },
  app_lacks: {
    cause: (v) => `The installation of the GitHub App on ${v.repo} lacks ${v.lacking}.`,
    repair: () =>
      'Accept the permissions the App asks for on its installation page; GitHub shows the request there.',
  },
  app_events: {
    cause: (v) =>
      `The App does not subscribe to ${v.missing}, so GitHub never tells the factory about it.`,
    repair: (v) =>
      v.owner
        ? `Turn the missing events on under "Subscribe to events" in the App settings. The page opens only when you are signed in to GitHub as ${v.owner}, the owner of the App.`
        : 'Turn the missing events on under "Subscribe to events" in the App settings.',
  },
  branches_missing: {
    cause: (v) => `${v.repo} has no branch ${v.missing}.`,
    repair: (v) =>
      v.release
        ? `Restore the release branch ${v.release} on GitHub or choose an existing release branch in settings.`
        : 'The factory can create what is missing from the head of the release branch.',
  },
  label_missing: {
    cause: (v) => `Missing labels in ${v.repo}: ${v.missing ?? 'factory'}.`,
    repair: () => 'The factory can create the missing labels.',
  },
  auto_merge_off: {
    cause: (v) =>
      `${v.integration} requires status checks, so the factory waits for them through auto-merge, and ${v.repo} has ${settingsOff(v).join(', ')} turned off.`,
    repair: (v) =>
      `Turn on ${settingsOff(v).join(' and ')} under Settings, General, Pull Requests.`,
  },
  merge_queue: {
    cause: (v) =>
      `${v.queued} merges through a merge queue, and the factory does not enqueue pull requests: it never turns on auto-merge or merges there itself, so it refuses to integrate or promote into it, with the reason, and leaves the pull request open.`,
    repair: (v) =>
      `Merge the factory's pull requests into ${v.branches} through the queue yourself, or remove the merge queue from the ruleset of ${v.branches}.`,
  },
  ci_silent: {
    cause: (v) =>
      `${v.integration} requires ${v.silent}, which reported on none of its ${v.commits} most recent commits and pull requests: a workflow is disabled, or nothing triggers it.`,
    repair: (v) =>
      `Open the Actions tab: enable a workflow GitHub disabled for inactivity, or make the workflow run on pull requests into ${v.integration}.`,
  },
  checks_alone: {
    cause: (v) =>
      `${v.integration} requires ${v.alone}, and no check of the factory has that name: the factory would learn of a failure only from CI, after its own checks passed.`,
    repair: () =>
      'Add a check that runs the same command to the checks of the repository in the panel, or to .factory/setup.json.',
  },
  tag_no_version: {
    cause: (v) =>
      `tag: ${v.workflow} runs on a tag, and package.json on ${v.ref} has no version to compare with the next tag.`,
    repair: () =>
      'Set the version in package.json to the one the release will have before promoting, or publish with changesets.',
  },
  tag_mismatch: {
    cause: (v) =>
      `tag: ${v.workflow} runs on a tag, and package.json on ${v.ref} is at ${v.version}, while the next tag would be ${v.next}: what the workflow publishes would not carry the version of the tag.`,
    repair: () =>
      'Set the version in package.json to the one the release will have before promoting, or publish with changesets.',
  },
  recipe_problem: {
    cause: (v) => v.problem,
    repair: () =>
      'Fix .factory/setup.json on the default branch: a run stops with the same reason.',
  },
  recipe_pending: {
    cause: (v) =>
      `The recipe asks for ${v.pending}, which the sandbox does not reach until you approve them.`,
    repair: () => 'Approve the domains on the page of the repository in the panel.',
  },
  sandbox_refused: {
    cause: (v) =>
      `The sandbox provider refused the last run of this repository (task ${v.taskId}, ${v.at}): ${v.error}${v.up ? ` ${v.up} of ${v.limit} sandboxes are up, ${v.atWork} with an owner at work.` : ''}`,
    repair: (v) =>
      SANDBOX_TEMPLATE_MISSING.test(v.error ?? '')
        ? 'Build the sandbox template: pnpm e2b:template. The task retries itself once the provider has it.'
        : 'Add credit to the sandbox provider, or fix its key on the server. The task retries itself once the provider accepts.',
  },
  sandbox_image_missing: {
    cause: (v) =>
      `This repository uses the ${v.image} sandbox image, and the ${v.provider} account has no template for it, so a run cannot start.`,
    repair: (v) =>
      v.image === 'default'
        ? v.provider === 'e2b'
          ? 'Build the template: pnpm e2b:template. The tasks retry themselves once the provider has it.'
          : 'Build the default image on the sandbox provider. The tasks retry themselves once the provider has it.'
        : v.provider === 'e2b'
          ? `Build the template: pnpm e2b:template --${v.image}. Or choose the default image on the page of the repository.`
          : 'Choose the default image on the page of the repository, or build the image on the sandbox provider.',
  },
  ...openRouterSentences({
    openrouter_low: {
      cause: (v) => `OpenRouter has USD ${v.remaining} left, below the USD ${v.minimum} minimum.`,
      repair: () => 'Add credit to the OpenRouter account.',
    },
    openrouter_limit: {
      cause: (v) =>
        `The OpenRouter key has USD ${v.remaining} left, below the USD ${v.minimum} minimum.`,
      repair: () => 'Review the spending limit for this key.',
    },
    openrouter_model: {
      cause: (v) => `OpenRouter does not list the configured assistant model ${v.model}.`,
      repair: () => 'Choose an available model in the server settings.',
    },
    openrouter_unknown: {
      cause: (v) => `Could not check OpenRouter using ${v.tried}.`,
      repair: () => 'Check the API key and its read permissions, then try again.',
    },
  }),
  ok_openrouter: {
    cause: () => `OpenRouter has enough credit and lists the configured assistant models.`,
    repair: () => '',
  },
  ok_openrouter_unused: { cause: () => `No panel assistant uses OpenRouter.`, repair: () => '' },
  looptrace_other_version: {
    cause: (v) =>
      `LoopTrace behind the Console is ${v.version} (${v.gitSha}), and the factory's contract is checked against the copy recorded from ${v.recordedVersion} (${v.recordedSha}).${v.ready === 'no' ? ' It is not ready.' : ''}`,
    repair: () =>
      "Record LoopTrace's OpenAPI document again from the version the Console serves, and check the factory's routes against it.",
  },
  looptrace_not_ready: {
    cause: (v) =>
      `LoopTrace behind the Console is ${v.version} (${v.gitSha}), the recorded version, and it answered that it is not ready.`,
    repair: () => 'Check LoopTrace behind the Console; traces and judges wait until it is ready.',
  },
  ok_looptrace: {
    cause: (v) =>
      `LoopTrace behind the Console is ${v.version} (${v.gitSha}), ready, and on the recorded version ${v.recordedVersion} (${v.recordedSha}).`,
    repair: () => '',
  },
  ok_looptrace_off: { cause: () => 'The factory does not send to LoopTrace.', repair: () => '' },
  ok_trust: {
    cause: (v) => `The trust layer behind the Console answered as build ${v.build}.`,
    repair: () => '',
  },
  ok_trust_off: { cause: () => 'The factory does not call the trust layer.', repair: () => '' },
  ok_trust_events: {
    cause: (v) =>
      `The trust layer logged these enforcement events in the last day, by policy: ${v.counts}.`,
    repair: () => '',
  },
  ok_trust_events_none: {
    cause: () => 'The trust layer logged no enforcement event in the last day.',
    repair: () => '',
  },
  ok_trust_events_off: {
    cause: () => 'The factory reports no enforcement event: the trust layer is off.',
    repair: () => '',
  },
  trust_guard_failed: {
    cause: (v) =>
      `The trust layer's guard was not reached at ${v.at} (${v.error}), so the text the factory was about to publish was not posted.`,
    repair: () =>
      'Check the trust layer behind the Console and its key; the step that wanted to post is retried.',
  },
  ok_trust_guard: {
    cause: () => "The trust layer's guard answered every post of the last day.",
    repair: () => '',
  },
  ok_trust_guard_off: {
    cause: () => 'The factory publishes without the trust layer’s guard: the trust layer is off.',
    repair: () => '',
  },
  security_model_missing: {
    cause: () => 'The latest security review has no recorded model.',
    repair: () => 'Choose a supported security model on the Agents page and run the review again.',
  },
  provider_checks_failed: {
    cause: (v) =>
      `The checks passed on ${v.passedOn} and failed on ${v.provider}: ${v.checks}. A run on ${v.provider} will fail the same way.`,
    repair: (v) =>
      `Make the recipe pass on ${v.provider} (its toolchain, or a check that depends on the provider), or run the factory on ${v.passedOn}; then prove the checks again.`,
  },
  provider_checks_untried: {
    cause: (v) =>
      v.passedOn
        ? `The checks passed on ${v.passedOn} and were never proven on ${v.providers}, so it is not known whether a run there passes.`
        : `The checks have not passed on any sandbox provider (not proven on ${v.providers}).`,
    repair: (v) => `Prove the checks of the repository with the factory running on ${v.providers}.`,
  },
  agent_guide_missing: {
    cause: (v) =>
      `${v.repo} has no AGENTS.md or CLAUDE.md on ${v.ref}, so an agent starts without knowing its commands or conventions.`,
    repair: () =>
      'Add an AGENTS.md at the root with the commands to build and test, the layout and the conventions.',
  },
  lockfile_missing: {
    cause: (v) =>
      `${v.repo} has a package.json on ${v.ref} and no lockfile beside it, so an install in the sandbox is not reproducible.`,
    repair: () =>
      'Commit the lockfile of the package manager (pnpm-lock.yaml, package-lock.json, yarn.lock or bun.lockb).',
  },
  test_entry_missing: {
    cause: (v) =>
      `${v.repo} has no saved checks, its recipe declares none and package.json on ${v.ref} has no test script, so the default check npm test has nothing to run.`,
    repair: () =>
      'Add a "test" script to package.json, or save the checks in the panel or in .factory/setup.json.',
  },
  go_image_needed: {
    cause: (v) =>
      `${v.file} on ${v.ref} makes ${v.repo} a Go repository, and its sandbox image is ${v.image}, which has no Go toolchain, so its tests and linters cannot run.`,
    repair: () => 'Choose the Go image on the page of the repository.',
  },
  ok_issues: { cause: () => 'Issues are on.', repair: () => '' },
  ok_app_access: {
    cause: (v) => `The GitHub App reaches ${v.repo} with every permission it needs.`,
    repair: () => '',
  },
  ok_app_events: {
    cause: () => 'The App subscribes to every event the factory reads.',
    repair: () => '',
  },
  ok_branches: {
    cause: (v) =>
      `Verified on GitHub: ${v.integration} (integration), ${v.preRelease} (pre-release), ${v.release} (release).`,
    repair: () => '',
  },
  ok_label: { cause: () => 'The "factory" and "needs-approval" labels exist.', repair: () => '' },
  ok_auto_merge_free: {
    cause: (v) =>
      `${v.integration} requires no status check, so the factory merges its pull requests itself.`,
    repair: () => '',
  },
  ok_auto_merge_allowed: {
    cause: (v) =>
      `${v.integration} requires status checks, and ${v.repo} allows auto-merge and merge commits.`,
    repair: () => '',
  },
  ok_merge_queue_none: {
    cause: (v) =>
      `Neither ${v.integration} nor ${v.preRelease} merges through a merge queue, so the factory merges into them as configured.`,
    repair: () => '',
  },
  ok_ci_free: {
    cause: (v) => `${v.integration} requires no check of the repository.`,
    repair: () => '',
  },
  ok_ci_reported: {
    cause: (v) => `Every required check of ${v.integration} reported on a recent commit.`,
    repair: () => '',
  },
  ok_checks_parity: {
    cause: (v) => `Every required check of ${v.integration} has a check of the factory.`,
    repair: () => '',
  },
  ok_tag: {
    cause: (v) =>
      `tag: ${v.workflow} runs on a tag, and package.json on ${v.ref} is at ${v.version}, a version the next tag may have.`,
    repair: () => '',
  },
  ok_changesets: {
    cause: (v) =>
      `changesets: .changeset/config.json is on ${v.ref}, so the release workflow of ${v.repo} tags its own releases.`,
    repair: () => '',
  },
  ok_none: {
    cause: (v) =>
      `none: ${v.repo} has no .changeset/config.json and no workflow that runs on a tag, so the factory tags its releases and nothing else is published.`,
    repair: () => '',
  },
  ok_recipe: {
    cause: () => 'The recipe has no problem and no domain waiting for approval.',
    repair: () => '',
  },
  ok_sandbox: {
    cause: () => 'The sandbox provider has not refused the latest run.',
    repair: () => '',
  },
  ok_security_model: {
    cause: (v) => `The latest security review used ${v.model}.`,
    repair: () => '',
  },
  ok_no_security_pass: {
    cause: () => 'No security review has run yet.',
    repair: () => '',
  },
  ok_provider_checks: {
    cause: (v) => `The checks passed on ${v.providers}.`,
    repair: () => '',
  },
  ok_agent_guide: {
    cause: (v) => `${v.file} on ${v.ref} gives an agent the guide to the repository.`,
    repair: () => '',
  },
  ok_lockfile: {
    cause: (v) => `${v.file} sits beside package.json on ${v.ref}.`,
    repair: () => '',
  },
  ok_test_entry: {
    cause: (v) => `The checks come from ${v.source}.`,
    repair: () => '',
  },
  ok_not_applicable: {
    cause: (v) => `Does not apply: ${v.repo} has no package.json, go.work or go.mod on ${v.ref}.`,
    repair: () => '',
  },
  watch_monitor_failed: {
    cause: (v) =>
      `A LoopTrace monitor of an open configuration watch failed to deliver its breach to the factory (${v.monitor}). Its last deliveries: ${v.deliveries}.`,
    repair: () =>
      "Check that LoopTrace reaches the webhook FACTORY_LOOPTRACE_WEBHOOK_URL names and that FACTORY_LOOPTRACE_WEBHOOK_KEY is the one the monitor was created with. The measure pass still reads each monitor's breaching traces every hour, so a breach it holds opens the revert.",
  },
  ok_watch_monitor: {
    cause: (v) => `The last deliveries of the open watches' LoopTrace monitors: ${v.deliveries}.`,
    repair: () => '',
  },
  ok_watch_monitor_none: {
    cause: (v) => `No open configuration watch of ${v.repo} has a LoopTrace monitor.`,
    repair: () => '',
  },
  ok_go_module: {
    cause: (v) =>
      `${v.file} on ${v.ref} makes ${v.repo} a Go repository: the Go sandbox image has Go, task and golangci-lint for it, and go.sum pins its modules, not a lockfile.`,
    repair: () => '',
  },
  ok_sandbox_slots: {
    cause: (v) =>
      `The sandbox provider has not refused the latest run. ${v.up} of ${v.limit} sandboxes are up, ${v.atWork} with an owner at work.`,
    repair: () => '',
  },
}
