import { describe, expect, it } from 'vitest'

import type { ProviderProofs, StoredProof } from '../../shared/panel'
import { ptBR } from '../../app/lib/copy/pt-BR'
import { DOCTOR_SAY_CODES, DOCTOR_SAY_EN, DOCTOR_TRIED_CODES } from '../../shared/doctor-say'

import {
  agentGuideItem,
  fileTried,
  lockfileItem,
  suggestedChecks,
  testEntryItem,
  appAccessItem,
  appEventsItem,
  autoMergeItem,
  branchesItem,
  checksParityItem,
  ciSilentItem,
  diagnose,
  failureOf,
  DOCTOR_ITEMS,
  providerChecksItem,
  assistantProviderItem,
  loopTraceItem,
  trustEventsItem,
  trustItem,
  trustGuardItem,
  TRUST_GUARD_WINDOW_MS,
  securityModelItem,
  issuesItem,
  labelItem,
  manifestVersion,
  mergeQueueItem,
  sandboxProviderRefused,
  publishItem,
  publishMode,
  readOf,
  recipeItem,
  repairRefusal,
  runsOnTag,
  sandboxItem,
  triedOf,
  triedText,
  unread,
  watchMonitorItem,
  type DoctorFacts,
  type Read,
  type PublishFacts,
} from './doctor'
import { parseRecipe, type RecipeError } from './recipe'

const REPO = 'o/r'
const down = unread('reading o/r', 'GitHub answered 502 reading o/r: ')
const settings = (over: object = {}) =>
  readOf({
    hasIssues: true,
    allowAutoMerge: true,
    allowMergeCommit: true,
    defaultBranch: 'main',
    ...over,
  })

/** What every item says of something that could not be read: never that it is fine. */
const expectUnknown = (item: { status: string; cause: string; canRepair: boolean }) => {
  expect(item.status).toBe('unknown')
  expect(item.cause).toBe(
    'Not known: reading o/r failed (GitHub answered 502 reading o/r: ). Nothing is assumed to be fine.',
  )
  expect(item.canRepair).toBe(false)
}

describe('issues_disabled', () => {
  it('blocks a repository with Issues turned off, and links to its settings', () => {
    expect(issuesItem(REPO, settings({ hasIssues: false }))).toEqual({
      id: 'issues_disabled',
      status: 'blocked',
      cause: 'Issues are turned off on o/r, so nobody can ask the factory for work there.',
      repair:
        'Turn Issues on under Settings, General, Features. A fork starts with Issues off. If you cannot change the settings, ask an administrator of the repository.',
      link: 'https://github.com/o/r/settings',
      canRepair: false,
      say: { code: 'issues_off', values: { repo: 'o/r' } },
    })
  })

  it('is unknown when the settings could not be read', () => {
    const item = issuesItem(REPO, down)
    expectUnknown(item)
    expect(item.id).toBe('issues_disabled')
    expect(item.repair).toBe('Check again in a moment.')
    expect(item).not.toHaveProperty('link')
  })
})

describe('app_access', () => {
  const granted = { contents: 'write', issues: 'write', metadata: 'read' }
  const needed = { contents: 'write', issues: 'write' }

  it('is fine when the App reaches the repository with every permission it needs', () => {
    const item = appAccessItem(REPO, readOf({ reachable: true, granted, needed }))
    expect(item).toMatchObject({ id: 'app_access', status: 'ok', canRepair: false })
    expect(item.cause).toBe('The GitHub App reaches o/r with every permission it needs.')
  })

  it('blocks a repository the App does not reach', () => {
    const item = appAccessItem(REPO, readOf({ reachable: false, granted: {}, needed }))
    expect(item).toMatchObject({
      status: 'blocked',
      cause: 'The GitHub App does not reach o/r.',
      link: 'https://github.com/o/r/settings/installations',
      canRepair: false,
    })
    expect(item.repair).toContain('Add the repository to the installation')
  })

  it('blocks and names a permission the installation lacks or holds only for reading', () => {
    const item = appAccessItem(
      REPO,
      readOf({ reachable: true, granted: { contents: 'read' }, needed }),
    )
    expect(item.status).toBe('blocked')
    expect(item.cause).toBe(
      'The installation of the GitHub App on o/r lacks contents: write, issues: write.',
    )
    expect(item.canRepair).toBe(false)
    expect(item.link).toBe('https://github.com/o/r/settings/installations')
  })

  it('names actions: write as missing when the installation did not grant it', () => {
    const item = appAccessItem(
      REPO,
      readOf({
        reachable: true,
        granted: { contents: 'write', issues: 'write' },
        needed: { ...needed, actions: 'write' },
      }),
    )
    expect(item.status).toBe('blocked')
    expect(item.cause).toContain('actions: write')
    expect(item.link).toBe('https://github.com/o/r/settings/installations')
  })

  it('takes a write permission for a read one, and an admin one for a write one', () => {
    const item = appAccessItem(
      REPO,
      readOf({
        reachable: true,
        granted: { contents: 'admin', statuses: 'write' },
        needed: { contents: 'write', statuses: 'read' },
      }),
    )
    expect(item.status).toBe('ok')
  })

  it('does not take a read permission for a write one, or nothing for a read one', () => {
    const item = appAccessItem(
      REPO,
      readOf({
        reachable: true,
        granted: { contents: 'read' },
        needed: { contents: 'write', statuses: 'read' },
      }),
    )
    expect(item.cause).toContain('lacks contents: write, statuses: read.')
  })
})

describe('app_events', () => {
  const settingsUrl = 'https://github.com/settings/apps/x/permissions'
  const every = [
    'issues',
    'issue_comment',
    'pull_request_review',
    'pull_request_review_comment',
    'check_suite',
    'check_run',
    'pull_request',
  ]

  it('warns, names the missing events and links to the App settings', () => {
    const item = appEventsItem(
      readOf({ events: every.filter((e) => e !== 'check_run'), settingsUrl }),
    )
    expect(item).toEqual({
      id: 'app_events',
      status: 'warn',
      cause: 'The App does not subscribe to check_run, so GitHub never tells the factory about it.',
      repair: 'Turn the missing events on under "Subscribe to events" in the App settings.',
      link: settingsUrl,
      canRepair: false,
      say: { code: 'app_events', values: { missing: 'check_run' } },
    })
  })
})

const branchNames = { integration: 'workspace', preRelease: 'develop', release: 'main' }

describe('branches', () => {
  it('names the three verified branches', () => {
    expect(branchesItem(REPO, readOf({ names: branchNames, missing: [] }))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_branches', values: branchNames },
    })
  })

  it('requires the owner to restore a missing release head before any repair', () => {
    const item = branchesItem(REPO, readOf({ names: branchNames, missing: ['develop', 'main'] }))
    expect(item).toMatchObject({ status: 'blocked', canRepair: false })
    expect(item.cause).toContain('develop, main')
    expect(item.repair).toContain('Restore the release branch main')
  })

  it('keeps an unread branch check unknown', () => {
    expectUnknown(branchesItem(REPO, down))
  })

  it('blocks, names the missing branches and says the factory can create them', () => {
    expect(
      branchesItem(REPO, readOf({ names: branchNames, missing: ['workspace', 'develop'] })),
    ).toEqual({
      id: 'branches',
      status: 'blocked',
      cause: 'o/r has no branch workspace, develop.',
      repair: 'The factory can create what is missing from the head of the release branch.',
      link: 'https://github.com/o/r/branches',
      canRepair: true,
      say: { code: 'branches_missing', values: { repo: 'o/r', missing: 'workspace, develop' } },
    })
  })
})

describe('label', () => {
  it('names factory on saved reports from before the approval label existed', () => {
    const values = { repo: REPO }
    expect(DOCTOR_SAY_EN.label_missing.cause(values)).toContain('factory')
    expect(ptBR.doctor.say.label_missing.cause(values)).toContain('factory')
  })

  it('names only the missing approval label in both languages', () => {
    const item = labelItem(
      REPO,
      readOf([
        { name: 'factory', exists: true },
        { name: 'needs-approval', exists: false },
      ]),
    )
    expect(item.say!.values.missing).toBe('needs-approval')
    expect(ptBR.doctor.say.label_missing.cause(item.say!.values)).toContain('needs-approval')
  })

  it('warns when the factory label does not exist, and can create it', () => {
    expect(labelItem(REPO, readOf([{ name: 'factory', exists: false }]))).toEqual({
      id: 'label',
      status: 'warn',
      cause: 'Missing labels in o/r: factory.',
      repair: 'The factory can create the missing labels.',
      link: 'https://github.com/o/r/labels',
      canRepair: true,
      say: { code: 'label_missing', values: { repo: 'o/r', missing: 'factory' } },
    })
  })
})

describe('merge_queue (#1552)', () => {
  const queues = (queued: { branch: string; mergeMethod: string }[]) =>
    readOf({ integration: 'workspace', preRelease: 'develop', queued })

  it('is fine when neither the integration nor the pre-release branch has a merge queue', () => {
    const item = mergeQueueItem(queues([]))
    expect(item).toMatchObject({ id: 'merge_queue', status: 'ok' })
    expect(item.cause).toBe(
      'Neither workspace nor develop merges through a merge queue, so the factory merges into them as configured.',
    )
  })

  it('warns about a merge queue on the pre-release branch, saying what the factory will do', () => {
    expect(mergeQueueItem(queues([{ branch: 'develop', mergeMethod: 'REBASE' }]))).toEqual({
      id: 'merge_queue',
      status: 'warn',
      cause:
        'develop (rebase) merges through a merge queue, and the factory does not enqueue pull requests: it never turns on auto-merge or merges there itself, so it refuses to integrate or promote into it, with the reason, and leaves the pull request open.',
      repair:
        "Merge the factory's pull requests into develop through the queue yourself, or remove the merge queue from the ruleset of develop.",
      canRepair: false,
      say: { code: 'merge_queue', values: { queued: 'develop (rebase)', branches: 'develop' } },
    })
  })

  it('blocks when the integration branch has a merge queue, naming every branch with one', () => {
    const item = mergeQueueItem(
      queues([
        { branch: 'workspace', mergeMethod: 'SQUASH' },
        { branch: 'develop', mergeMethod: 'REBASE' },
      ]),
    )
    expect(item.status).toBe('blocked')
    expect(item.say?.values).toEqual({
      queued: 'workspace (squash), develop (rebase)',
      branches: 'workspace, develop',
    })
  })

  it('is unknown when the rulesets could not be read', () => {
    const what = triedOf('merge_queue', { repo: REPO, branches: 'workspace, develop' })
    const item = mergeQueueItem(unread(triedText(what), 'GitHub answered 502', what))
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('reading the rulesets of workspace, develop on o/r')
  })

  it('cannot be repaired by the factory', () => {
    expect(repairRefusal('merge_queue')).toContain('rulesets')
  })
})

describe('auto_merge', () => {
  it('is fine when the integration branch requires no check, whatever the settings say', () => {
    const item = autoMergeItem(
      REPO,
      'workspace',
      readOf([]),
      settings({ allowAutoMerge: false, allowMergeCommit: false }),
    )
    expect(item).toMatchObject({ id: 'auto_merge', status: 'ok' })
    expect(item.cause).toBe(
      'workspace requires no status check, so the factory merges its pull requests itself.',
    )
  })

  it('blocks when checks are required and auto-merge is not allowed', () => {
    expect(
      autoMergeItem(REPO, 'workspace', readOf(['ci']), settings({ allowAutoMerge: false })),
    ).toEqual({
      id: 'auto_merge',
      status: 'blocked',
      cause:
        'workspace requires status checks, so the factory waits for them through auto-merge, and o/r has "Allow auto-merge" turned off.',
      repair: 'Turn on "Allow auto-merge" under Settings, General, Pull Requests.',
      link: 'https://github.com/o/r/settings',
      canRepair: false,
      say: {
        code: 'auto_merge_off',
        values: {
          integration: 'workspace',
          repo: 'o/r',
          autoMerge: 'off',
        },
      },
    })
  })

  it('blocks when checks are required and merge commits are not allowed, naming both when both are off', () => {
    const one = autoMergeItem(
      REPO,
      'workspace',
      readOf(['ci']),
      settings({ allowMergeCommit: false }),
    )
    expect(one.status).toBe('blocked')
    expect(one.repair).toBe('Turn on "Allow merge commits" under Settings, General, Pull Requests.')
    const both = autoMergeItem(
      REPO,
      'workspace',
      readOf(['ci']),
      settings({ allowAutoMerge: false, allowMergeCommit: false }),
    )
    expect(both.cause).toContain('has "Allow auto-merge", "Allow merge commits" turned off.')
    // Each setting is sent apart, so a language joins them with its own word.
    expect(both.say?.values).toEqual({
      integration: 'workspace',
      repo: 'o/r',
      autoMerge: 'off',
      mergeCommit: 'off',
    })
    expect(ptBR.doctor.say.auto_merge_off.repair(both.say!.values)).toBe(
      'Ligue "Allow auto-merge" e "Allow merge commits" em Settings, General, Pull Requests.',
    )
  })

  it('is fine when checks are required and both settings are on', () => {
    const item = autoMergeItem(REPO, 'workspace', readOf(['ci']), settings())
    expect(item.status).toBe('ok')
    expect(item.cause).toBe(
      'workspace requires status checks, and o/r allows auto-merge and merge commits.',
    )
  })

  it('is unknown when GitHub left a merge setting out of its answer and none is known to be off', () => {
    for (const hidden of [{ allowAutoMerge: undefined }, { allowMergeCommit: undefined }]) {
      const item = autoMergeItem(REPO, 'workspace', readOf(['ci']), settings(hidden))
      expect(item.status).toBe('unknown')
      expect(item.cause).toBe(
        'Not known: reading the merge settings of o/r failed (GitHub left them out of its answer). Nothing is assumed to be fine.',
      )
    }
  })

  it('is unknown when the required checks or the settings could not be read', () => {
    expectUnknown(autoMergeItem(REPO, 'workspace', down, settings()))
    expectUnknown(autoMergeItem(REPO, 'workspace', readOf(['ci']), down))
  })
})

describe('ci_silent', () => {
  const recent = (checks: string[][], pullRequests = 1) =>
    readOf({ commits: checks.map((names, i) => ({ sha: `s${i}`, checks: names })), pullRequests })

  it('is fine when the branch requires nothing but the check of the factory', () => {
    for (const required of [[], ['loopfactory/verify']]) {
      const item = ciSilentItem(REPO, 'workspace', readOf(required), recent([[]]))
      expect(item).toMatchObject({ id: 'ci_silent', status: 'ok' })
      expect(item.cause).toBe('workspace requires no check of the repository.')
    }
  })

  it('is fine when every required check reported on one of the recent commits', () => {
    const item = ciSilentItem(
      REPO,
      'workspace',
      readOf(['lint', 'test']),
      recent([['test'], ['lint']]),
    )
    expect(item.status).toBe('ok')
    expect(item.cause).toBe('Every required check of workspace reported on a recent commit.')
  })

  it('blocks and names a required check that reported on none of the recent commits or pull requests', () => {
    expect(
      ciSilentItem(REPO, 'workspace', readOf(['lint', 'test']), recent([['test'], ['test']])),
    ).toEqual({
      id: 'ci_silent',
      status: 'blocked',
      cause:
        'workspace requires lint, which reported on none of its 2 most recent commits and pull requests: a workflow is disabled, or nothing triggers it.',
      repair:
        'Open the Actions tab: enable a workflow GitHub disabled for inactivity, or make the workflow run on pull requests into workspace.',
      link: 'https://github.com/o/r/actions',
      canRepair: false,
      say: {
        code: 'ci_silent',
        values: { integration: 'workspace', silent: 'lint', commits: '2' },
      },
    })
  })

  it('only warns when no pull request into the branch was there to look at', () => {
    const item = ciSilentItem(REPO, 'workspace', readOf(['lint']), recent([[]], 0))
    expect(item.status).toBe('warn')
  })

  it('is unknown when the required checks or the commits could not be read', () => {
    expectUnknown(ciSilentItem(REPO, 'workspace', down, recent([[]])))
    expectUnknown(ciSilentItem(REPO, 'workspace', readOf(['lint']), down))
  })
})

describe('checks_parity', () => {
  it('warns and names a required check with no counterpart among the checks of the factory', () => {
    expect(
      checksParityItem('workspace', readOf(['test', 'static gates']), readOf(['test'])),
    ).toEqual({
      id: 'checks_parity',
      status: 'warn',
      cause:
        'workspace requires static gates, and no check of the factory has that name: the factory would learn of a failure only from CI, after its own checks passed.',
      repair:
        'Add a check that runs the same command to the checks of the repository in the panel, or to .factory/setup.json.',
      link: '/repositories',
      canRepair: false,
      say: { code: 'checks_alone', values: { integration: 'workspace', alone: 'static gates' } },
    })
  })

  it('matches a required check that carries the name of a factory check among its words, in any case', () => {
    const item = checksParityItem(
      'workspace',
      readOf(['CI / Lint (node 22)', 'unit-tests']),
      readOf(['lint', 'unit_tests']),
    )
    expect(item.status).toBe('ok')
    expect(item.cause).toBe('Every required check of workspace has a check of the factory.')
  })

  it('does not match on a part of a word, or on some of the words only', () => {
    const item = checksParityItem(
      'workspace',
      readOf(['linting', 'unit']),
      readOf(['lint', 'unit-tests']),
    )
    expect(item.cause).toContain('requires linting, unit, and')
  })

  it('takes a name with no word in it as the counterpart of nothing', () => {
    expect(checksParityItem('workspace', readOf(['lint']), readOf(['-'])).status).toBe('warn')
  })

  it('is unknown when the required checks or the checks of the factory could not be read', () => {
    expectUnknown(checksParityItem('workspace', down, readOf(['test'])))
    expectUnknown(checksParityItem('workspace', readOf(['test']), down))
  })
})

describe('a workflow that runs on a tag', () => {
  it('is one whose push trigger names tags', () => {
    expect(runsOnTag('on:\n  push:\n    tags: ["v*"]\njobs: {}')).toBe(true)
    expect(runsOnTag('on:\n  push:\n    tags:\n      - v*\n')).toBe(true)
    expect(runsOnTag('on:\n  push:\n    tags: v*\n')).toBe(true)
  })

  it('is not one that runs on branches, on pull requests, or on every push', () => {
    expect(runsOnTag('on:\n  push:\n    branches: [main]\n')).toBe(false)
    expect(runsOnTag('on:\n  push:\n    tags: []\n')).toBe(false)
    expect(runsOnTag('on: [push, pull_request]\n')).toBe(false)
    expect(runsOnTag('on: push\n')).toBe(false)
    expect(runsOnTag('on:\n  pull_request:\n    tags: [x]\n')).toBe(false)
    expect(runsOnTag('on:\n  push:\n')).toBe(false)
    expect(runsOnTag('on:\n  push:\n    tags:\n')).toBe(false)
    expect(runsOnTag('jobs: {}\n')).toBe(false)
    expect(runsOnTag('')).toBe(false)
    expect(runsOnTag('- a\n- b\n')).toBe(false)
  })

  it('is not one that is not YAML', () => {
    expect(runsOnTag('on:\n  push:\n    tags: ["v*"]\n  : : [')).toBe(false)
  })
})

describe('the version of a manifest', () => {
  it('is its version field when that is text', () => {
    expect(manifestVersion('{"name":"x","version":"1.2.3"}')).toBe('1.2.3')
  })

  it('is nothing for a manifest without one, or that is not a JSON object', () => {
    expect(manifestVersion('{"name":"x"}')).toBeUndefined()
    expect(manifestVersion('{"version":3}')).toBeUndefined()
    expect(manifestVersion('not json')).toBeUndefined()
    expect(manifestVersion('null')).toBeUndefined()
  })
})

describe('publish_mode', () => {
  const facts = (over: Partial<PublishFacts> = {}): PublishFacts => ({
    ref: 'develop',
    changesets: false,
    tagWorkflows: [],
    manifestVersion: undefined,
    versionTags: [],
    ...over,
  })

  it('is changesets when the config is there, even with a workflow that runs on a tag', () => {
    const both = facts({ changesets: true, tagWorkflows: ['.github/workflows/release.yml'] })
    expect(publishMode(both)).toBe('changesets')
    expect(publishItem(REPO, readOf(both))).toEqual({
      id: 'publish_mode',
      status: 'ok',
      cause:
        'changesets: .changeset/config.json is on develop, so the release workflow of o/r tags its own releases.',
      repair: '',
      canRepair: false,
      say: { code: 'ok_changesets', values: { ref: 'develop', repo: 'o/r' } },
    })
  })

  it('is none when nothing publishes: the factory tags the releases', () => {
    expect(publishMode(facts())).toBe('none')
    expect(publishItem(REPO, readOf(facts())).cause).toBe(
      'none: o/r has no .changeset/config.json and no workflow that runs on a tag, so the factory tags its releases and nothing else is published.',
    )
    expect(publishItem(REPO, readOf(facts())).status).toBe('ok')
  })

  const tagged = (over: Partial<PublishFacts> = {}) =>
    facts({ tagWorkflows: ['.github/workflows/release.yml'], versionTags: ['v1.2.3'], ...over })

  it('is tag when a workflow runs on a tag, and fine when the manifest carries a version the next tag may have', () => {
    expect(publishMode(tagged())).toBe('tag')
    for (const version of ['1.2.4', '1.3.0', '2.0.0']) {
      const item = publishItem(REPO, readOf(tagged({ manifestVersion: version })))
      expect(item.status).toBe('ok')
      expect(item.cause).toBe(
        `tag: .github/workflows/release.yml runs on a tag, and package.json on develop is at ${version}, a version the next tag may have.`,
      )
    }
  })

  it('warns when the manifest would not carry the version of the next tag', () => {
    expect(publishItem(REPO, readOf(tagged({ manifestVersion: '1.2.3' })))).toEqual({
      id: 'publish_mode',
      status: 'warn',
      cause:
        'tag: .github/workflows/release.yml runs on a tag, and package.json on develop is at 1.2.3, while the next tag would be v1.2.4, v1.3.0 or v2.0.0: what the workflow publishes would not carry the version of the tag.',
      repair:
        'Set the version in package.json to the one the release will have before promoting, or publish with changesets.',
      link: 'https://github.com/o/r/blob/develop/.github/workflows/release.yml',
      canRepair: false,
      say: {
        code: 'tag_mismatch',
        values: {
          workflow: '.github/workflows/release.yml',
          ref: 'develop',
          version: '1.2.3',
          next: 'v1.2.4, v1.3.0 or v2.0.0',
        },
      },
    })
  })

  it('expects v0.1.0 as the first tag of a repository with none', () => {
    expect(
      publishItem(REPO, readOf(tagged({ versionTags: [], manifestVersion: '0.1.0' }))).status,
    ).toBe('ok')
    expect(
      publishItem(REPO, readOf(tagged({ versionTags: [], manifestVersion: '0.0.1' }))).cause,
    ).toContain('the next tag would be v0.1.0:')
  })

  it('warns when a workflow runs on a tag and the manifest has no version to compare', () => {
    const item = publishItem(REPO, readOf(tagged()))
    expect(item.status).toBe('warn')
    expect(item.cause).toBe(
      'tag: .github/workflows/release.yml runs on a tag, and package.json on develop has no version to compare with the next tag.',
    )
    expect(item.link).toBe('https://github.com/o/r/blob/develop/.github/workflows/release.yml')
  })
})

describe('a recipe that is invalid, said in Portuguese from what the validator found', () => {
  const url = 'https://github.com/o/r/blob/main/.factory/setup.json'
  const cause = (recipe: unknown) => {
    try {
      parseRecipe(REPO, JSON.stringify(recipe))
    } catch (error) {
      const item = recipeItem(
        readOf({
          problem: (error as Error).message,
          why: (error as RecipeError).why,
          pending: [],
          url,
        }),
      )
      return ptBR.doctor.say.recipe_problem.cause(item.say!.values)
    }
    throw new Error('the recipe was accepted')
  }
  const at = 'o/r: .factory/setup.json na branch padrão não pode ser usado:'

  it('names the field and the rule with no English from the validator', () => {
    expect(cause({ install: 5 })).toBe(`${at} install deve ser um texto`)
    expect(cause({ install: '' })).toBe(`${at} install deve ter ao menos 1 caractere`)
    expect(cause({ install: 'x'.repeat(601) })).toBe(
      `${at} install deve ter no máximo 600 caracteres`,
    )
    expect(cause({ checks: [] })).toBe(`${at} checks deve ter ao menos 1 item`)
    expect(cause({ egress: ['https://x.org'] })).toBe(`${at} egress.0 não é um nome de host`)
    expect(cause({ network: 'all' })).toBe(
      `${at} o arquivo tem campos que a receita não conhece: network`,
    )
    expect(cause([])).toBe(`${at} o arquivo deve ser um objeto`)
  })
})

describe('how a read failed', () => {
  it('tells a status from GitHub, a broken connection and anything else apart', () => {
    expect(failureOf('GitHub answered 502 reading the App')).toEqual({
      kind: 'github_status',
      status: '502',
      detail: '',
    })
    expect(failureOf('GitHub answered 403 listing o/r: Resource not accessible')).toEqual({
      kind: 'github_status',
      status: '403',
      detail: 'Resource not accessible',
    })
    expect(failureOf('the GitHub App is not installed on o/r')).toEqual({
      kind: 'app_not_installed',
      repo: 'o/r',
    })
    expect(failureOf('fetch failed')).toEqual({ kind: 'network' })
    expect(failureOf('relation "x" does not exist')).toEqual({ kind: 'other' })
  })

  it('sends the repository with an App that is not installed, and keeps the raw error', () => {
    const error = 'the GitHub App is not installed on o/r'
    const item = labelItem(REPO, unread('reading the labels of o/r', error))
    expect(item.say?.values).toMatchObject({
      errorKind: 'app_not_installed',
      errorRepo: 'o/r',
      error,
    })
  })

  it('sends the kind and the status with an item it could not read, and keeps the raw error', () => {
    const item = labelItem(REPO, unread('reading the labels of o/r', 'GitHub answered 502 reading'))
    expect(item.say?.values).toMatchObject({
      errorKind: 'github_status',
      errorStatus: '502',
      error: 'GitHub answered 502 reading',
    })
  })
})

describe('recipe', () => {
  const url = 'https://github.com/o/r/blob/main/.factory/setup.json'

  it('blocks on a recipe that cannot be used, with the reason a run would stop with', () => {
    const problem = 'o/r: .factory/setup.json on the default branch cannot be used: it is not JSON'
    expect(recipeItem(readOf({ problem, pending: [], url }))).toEqual({
      id: 'recipe',
      status: 'blocked',
      cause: problem,
      repair: 'Fix .factory/setup.json on the default branch: a run stops with the same reason.',
      link: url,
      canRepair: false,
      say: { code: 'recipe_problem', values: { problem } },
    })
  })

  it('warns and names the domains that wait for approval', () => {
    expect(recipeItem(readOf({ pending: ['a.example.org', 'b.example.org'], url }))).toEqual({
      id: 'recipe',
      status: 'warn',
      cause:
        'The recipe asks for a.example.org, b.example.org, which the sandbox does not reach until you approve them.',
      repair: 'Approve the domains on the page of the repository in the panel.',
      link: '/repositories',
      canRepair: false,
      say: { code: 'recipe_pending', values: { pending: 'a.example.org, b.example.org' } },
    })
  })
})

describe('a failure that is the sandbox provider refusing', () => {
  it('is an environment failure about credit or spending', () => {
    expect(sandboxProviderRefused({ error: 'the sandbox did not start: Status code 402' })).toBe(
      true,
    )
    expect(sandboxProviderRefused({ error: '403: team is blocked: spend_limit' })).toBe(true)
    expect(sandboxProviderRefused({ error: '403: team is blocked: credit_exhausted' })).toBe(true)
    expect(sandboxProviderRefused({ error: 'usage limit exceeded' })).toBe(true)
    expect(sandboxProviderRefused({ error: "404: template 'loopfactory-sandbox' not found" })).toBe(
      true,
    )
  })

  it('is a key the provider does not accept', () => {
    expect(sandboxProviderRefused({ error: 'the sandbox did not start: Status code 401' })).toBe(
      true,
    )
    expect(sandboxProviderRefused({ error: '401: Invalid API key' })).toBe(true)
  })

  it('is not another failure of the environment, of the work, or of the agent quota', () => {
    expect(sandboxProviderRefused({ error: 'GitHub answered 502 reading the issue' })).toBe(false)
    expect(sandboxProviderRefused({ error: 'the checks did not pass' })).toBe(false)
    expect(sandboxProviderRefused({ error: 'usage limit exceeded', quota: true })).toBe(false)
    expect(sandboxProviderRefused({ quota: true })).toBe(false)
    expect(sandboxProviderRefused({ error: "404: template 'invoice' not found" })).toBe(false)
    expect(sandboxProviderRefused(null)).toBe(false)
  })
})

describe('sandbox', () => {
  const refusal = { taskId: 7, at: '2026-11-13T10:00:00.000Z', error: 'Status code 402' }

  it('says how many sandboxes are up against the limit, and how many have an owner at work', () => {
    const item = sandboxItem(readOf({ slots: readOf({ up: 8, limit: 10, atWork: 2 }) }))
    expect(item.status).toBe('ok')
    expect(item.cause).toContain('8 of 10 sandboxes are up, 2 with an owner at work')
  })

  it('blocks a repository whose image has no template on the provider', () => {
    const image = readOf({ name: 'browser', provider: 'e2b', available: false })
    const item = sandboxItem(readOf({ image }))
    expect(item.status).toBe('blocked')
    expect(item.id).toBe('sandbox')
    expect(item.repair).toContain('--browser')
    const other = readOf({ name: 'browser', provider: 'vercel', available: false })
    expect(sandboxItem(readOf({ image: other })).repair).not.toContain('e2b:template')
  })

  it('names the build of the go template when that one is missing, in both languages', () => {
    const image = readOf({ name: 'go', provider: 'e2b', available: false })
    const item = sandboxItem(readOf({ image }))
    expect(item.status).toBe('blocked')
    expect(item.repair).toContain('pnpm e2b:template --go')
    expect(ptBR.doctor.say.sandbox_image_missing.repair(item.say!.values)).toContain(
      'pnpm e2b:template --go',
    )
  })

  it('blocks every run when the default template is missing, and names its build in both languages (#2033)', () => {
    const image = readOf({ name: 'default', provider: 'e2b', available: false })
    const item = sandboxItem(readOf({ image }))
    expect(item.status).toBe('blocked')
    expect(item.say?.code).toBe('sandbox_image_missing')
    expect(item.repair).toBe('Build the template: pnpm e2b:template.')
    expect(ptBR.doctor.say.sandbox_image_missing.repair(item.say!.values)).toBe(
      'Construa o template: pnpm e2b:template.',
    )
    const there = readOf({ name: 'default', provider: 'e2b', available: true })
    expect(sandboxItem(readOf({ image: there })).status).toBe('ok')
    expect(item.repair).not.toContain('--')
    const other = readOf({ name: 'default', provider: 'vercel', available: false })
    expect(sandboxItem(readOf({ image: other })).repair).not.toContain('e2b:template')
  })

  it('is fine when the template exists, and unknown when it could not be read', () => {
    const there = readOf({ name: 'browser', provider: 'e2b', available: true })
    expect(sandboxItem(readOf({ image: there })).status).toBe('ok')
    const failed = unread('reading whether the template exists', 'Status code 500')
    expect(sandboxItem(readOf({ image: failed })).status).toBe('unknown')
  })

  it('says it does not know when the sandboxes could not be listed', () => {
    const slots = unread('reading the sandboxes the account has up', 'Status code 500')
    expect(sandboxItem(readOf({ slots })).status).toBe('unknown')
  })

  it('keeps the slot counts when the latest run was refused', () => {
    const item = sandboxItem(readOf({ refusal, slots: readOf({ up: 10, limit: 10, atWork: 2 }) }))
    expect(item.status).toBe('blocked')
    expect(item.cause).toContain('10 of 10 sandboxes are up, 2 with an owner at work')
  })

  it('blocks on a refusal with no run started since, and links to the task', () => {
    expect(sandboxItem(readOf({ refusal }))).toEqual({
      id: 'sandbox',
      status: 'blocked',
      cause:
        'The sandbox provider refused the last run of this repository (task 7, 2026-11-13T10:00:00.000Z): Status code 402',
      repair:
        'Add credit to the sandbox provider, or fix its key on the server. The task retries itself once the provider accepts.',
      link: '/tasks/7',
      canRepair: false,
      say: {
        code: 'sandbox_refused',
        values: { taskId: '7', at: '2026-11-13T10:00:00.000Z', error: 'Status code 402' },
      },
    })
    expect(sandboxItem(readOf({ refusal, lastStartedAt: '2026-11-13T09:59:59.000Z' })).status).toBe(
      'blocked',
    )
  })

  it('names the command that builds the template when the provider has none', () => {
    const error = "404: template 'loopfactory-sandbox:4' not found"
    const item = sandboxItem(readOf({ refusal: { ...refusal, error } }))
    expect(item.status).toBe('blocked')
    expect(item.repair).toContain('pnpm e2b:template')
    expect(ptBR.doctor.say.sandbox_refused.repair(item.say!.values)).toContain('pnpm e2b:template')
  })

  it('is fine when a sandbox started after the refusal, or at the same instant', () => {
    for (const lastStartedAt of ['2026-11-13T10:00:01.000Z', refusal.at]) {
      const item = sandboxItem(readOf({ refusal, lastStartedAt }))
      expect(item.status).toBe('ok')
      expect(item.cause).toBe('The sandbox provider has not refused the latest run.')
    }
  })
})

const proofTime = '2026-11-13T12:00:00.000Z'
function providerHistory(proofs: ProviderProofs, names = ['test']) {
  const checks = names.map((name) => ({ name, command: 'npm ' + name }))
  const proven = checks.map((check) => ({
    ...check,
    status: 'passed' as const,
    exitCode: 0,
    durationMs: 1,
    output: '',
  }))
  const latest: StoredProof = {
    fullName: REPO,
    status: 'done',
    at: proofTime,
    checks,
    sha: 'a',
    limitMs: 1000,
    results: proven,
    saved: names,
    error: null,
  }
  return readOf({ proofs, checks, latest, proven, provenSha: 'a' })
}

describe('the report', () => {
  const healthy: DoctorFacts = {
    repo: REPO,
    integration: 'workspace',
    settings: settings(),
    access: readOf({
      reachable: true,
      granted: { contents: 'write' },
      needed: { contents: 'write' },
    }),
    events: readOf({
      events: [
        'issues',
        'issue_comment',
        'pull_request_review',
        'pull_request_review_comment',
        'check_suite',
        'check_run',
        'pull_request',
      ],
      settingsUrl: 'https://github.com/settings/apps/x/permissions',
    }),
    branches: readOf({ names: branchNames, missing: [] }),
    label: readOf([
      { name: 'factory', exists: true },
      { name: 'needs-approval', exists: true },
    ]),
    required: readOf([]),
    mergeQueues: readOf({ integration: 'workspace', preRelease: 'develop', queued: [] }),
    recent: readOf({ commits: [], pullRequests: 0 }),
    factoryChecks: readOf(['test']),
    publish: readOf({
      ref: 'develop',
      changesets: false,
      tagWorkflows: [],
      manifestVersion: undefined,
      versionTags: [],
    }),
    recipe: readOf({ pending: [], url: 'https://github.com/o/r/blob/main/.factory/setup.json' }),
    sandbox: readOf({}),
    openRouter: readOf(undefined),
    loopTrace: readOf(undefined),
    trust: readOf(undefined),
    trustEvents: readOf(undefined),
    trustGuard: readOf(undefined),
    securityPass: readOf(undefined),
    providerProofs: providerHistory({
      vercel: { at: proofTime, sha: 'a', passed: ['test'], failed: [] },
      docker: { at: proofTime, sha: 'a', passed: ['test'], failed: [] },
      e2b: { at: proofTime, sha: 'a', passed: ['test'], failed: [] },
    }),
    guide: readOf('AGENTS.md'),
    manifest: readOf('{"scripts":{"test":"vitest"}}'),
    lockfile: readOf('pnpm-lock.yaml'),
    goModule: readOf(undefined),
    image: 'default',
    recipeChecks: readOf(false),
    savedChecks: false,
    watchMonitors: readOf({ monitors: [] }),
  }

  it('has one item for each diagnosis, in the order they are declared, all fine for a healthy repository', () => {
    const items = diagnose(healthy)
    expect(items.map((i) => i.id)).toEqual([...DOCTOR_ITEMS])
    expect(DOCTOR_ITEMS).toEqual([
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
    ])
    expect(items.filter((i) => i.family === 'operation')).toHaveLength(20)
    expect(items.filter((i) => i.family === 'codebase').map((i) => i.id)).toEqual([
      'agent_guide',
      'lockfile',
      'test_entry',
    ])
    expect(items.map((i) => i.status)).toEqual(items.map(() => 'ok'))
    // The sentence of a fine item has a code too, and the code makes the same English sentence.
    for (const item of items) {
      expect(item.say).toBeDefined()
      expect(DOCTOR_SAY_CODES).toContain(item.say?.code)
      expect(DOCTOR_SAY_EN[item.say!.code].cause(item.say!.values)).toBe(item.cause)
    }
  })

  it('gives each item the facts that are its own', () => {
    const items = diagnose({
      ...healthy,
      integration: 'staging',
      settings: settings({ hasIssues: false, allowAutoMerge: false }),
      branches: readOf({ names: { ...branchNames, integration: 'staging' }, missing: ['staging'] }),
      label: readOf([{ name: 'needs-approval', exists: false }]),
      required: readOf(['lint']),
      mergeQueues: readOf({
        integration: 'staging',
        preRelease: 'develop',
        queued: [{ branch: 'staging', mergeMethod: 'REBASE' }],
      }),
      recent: readOf({ commits: [{ sha: 's', checks: [] }], pullRequests: 1 }),
    })
    const status = Object.fromEntries(items.map((i) => [i.id, i.status]))
    expect(status).toEqual({
      issues_disabled: 'blocked',
      app_access: 'ok',
      app_events: 'ok',
      branches: 'blocked',
      label: 'warn',
      auto_merge: 'blocked',
      merge_queue: 'blocked',
      ci_silent: 'blocked',
      checks_parity: 'warn',
      publish_mode: 'ok',
      recipe: 'ok',
      sandbox: 'ok',
      provider_checks: 'ok',
      assistant_provider: 'ok',
      looptrace: 'ok',
      trust: 'ok',
      trust_events: 'ok',
      trust_guard: 'ok',
      security_model: 'ok',
      agent_guide: 'ok',
      lockfile: 'ok',
      test_entry: 'ok',
      watch_monitor: 'ok',
    })
    expect(items.find((i) => i.id === 'auto_merge')?.cause).toContain('staging requires')
    expect(items.find((i) => i.id === 'merge_queue')?.cause).toContain('staging (rebase)')
    expect(items.find((i) => i.id === 'ci_silent')?.cause).toContain('staging requires lint')
    expect(items.find((i) => i.id === 'checks_parity')?.cause).toContain('staging requires lint')
  })

  it('reports as unknown, never as fine, each item whose facts could not be read', () => {
    const items = diagnose({
      ...healthy,
      settings: down,
      access: down,
      events: down,
      branches: down,
      label: down,
      required: down,
      mergeQueues: down,
      recent: down,
      factoryChecks: down,
      publish: down,
      recipe: down,
      sandbox: down,
      providerProofs: down,
      openRouter: down,
      loopTrace: down,
      trust: down,
      trustEvents: down,
      trustGuard: down,
      securityPass: down,
      guide: down,
      manifest: down,
      lockfile: down,
      goModule: down,
      recipeChecks: down,
      watchMonitors: down,
    })
    expect(items.map((i) => i.status)).toEqual(items.map(() => 'unknown'))
  })
})

describe('trustItem', () => {
  it('shows the build that answered', () => {
    const item = trustItem(
      readOf({ name: 'loop-guardrails', build: 'develop-dce7c7e', gitSha: 'dce7c7e' }),
    )
    expect(item).toMatchObject({ id: 'trust', status: 'ok', say: { code: 'ok_trust' } })
    expect(item.cause).toContain('develop-dce7c7e')
  })

  it('is fine and off when the trust layer is not configured', () => {
    expect(trustItem(readOf(undefined))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_trust_off' },
    })
  })

  it('is unknown, with what was tried, when the trust layer did not answer', () => {
    const item = trustItem(
      unread(
        "reading the trust layer's version behind the Console at http://127.0.0.1:1/v1/trust/version",
        'fetch failed',
        { code: 'trust', values: { urls: 'http://127.0.0.1:1/v1/trust/version' } },
      ),
    )
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('http://127.0.0.1:1/v1/trust/version')
  })
})

describe('trustEventsItem (#1960)', () => {
  it('shows the count per policy, in the order of their names', () => {
    const item = trustEventsItem(readOf({ counts: { redact_secrets: 2, only_tools: 5 } }))
    expect(item).toMatchObject({
      id: 'trust_events',
      status: 'ok',
      say: { code: 'ok_trust_events', values: { counts: 'only_tools 5, redact_secrets 2' } },
    })
    expect(item.cause).toContain('only_tools 5, redact_secrets 2')
  })

  it('says when the log holds no event, and when the trust layer is off', () => {
    expect(trustEventsItem(readOf({ counts: {} }))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_trust_events_none' },
    })
    expect(trustEventsItem(readOf(undefined))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_trust_events_off' },
    })
  })

  it('is unknown, with what was tried and why, when the log was not read', () => {
    const url = 'http://127.0.0.1:1/v1/trust/enforcement-events?since=x'
    const item = trustEventsItem(
      unread(
        `reading the trust layer's enforcement events of the last day at ${url}`,
        'fetch failed',
        { code: 'trust_events', values: { urls: url } },
      ),
    )
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain(url)
    expect(item.cause).toContain('fetch failed')
  })
})

describe('trustGuardItem (#1956)', () => {
  const on = readOf({ name: 'loop-guardrails', build: 'develop-dce7c7e', gitSha: 'dce7c7e' })
  const failure = (ageMs: number) =>
    readOf({
      at: '2026-12-31T10:00:00.000Z',
      ageMs,
      error: "the trust layer's guard was not reached: it answered 502",
    })

  it('warns, with when and what came back, on a guard that was not reached in the last day', () => {
    const item = trustGuardItem(on, failure(60_000))
    expect(item).toMatchObject({
      id: 'trust_guard',
      status: 'warn',
      say: { code: 'trust_guard_failed' },
    })
    expect(item.cause).toContain('2026-12-31T10:00:00.000Z')
    expect(item.cause).toContain('it answered 502')
  })

  it('is fine once a day has passed since the last failure, or when it never failed', () => {
    expect(trustGuardItem(on, failure(TRUST_GUARD_WINDOW_MS + 1))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_trust_guard' },
    })
    expect(trustGuardItem(on, readOf(undefined)).status).toBe('ok')
  })

  it('is fine and off with the trust layer off', () => {
    expect(trustGuardItem(readOf(undefined), failure(60_000))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_trust_guard_off' },
    })
  })

  it('is unknown when the last failure could not be read', () => {
    const item = trustGuardItem(
      on,
      unread("reading the last time the trust layer's guard was not reached", 'db down', {
        code: 'trust_guard',
        values: {},
      }),
    )
    expect(item.status).toBe('unknown')
  })
})

describe('watchMonitorItem', () => {
  const delivery = (
    status: 'delivered' | 'failed' | 'pending',
    createdAt: string,
    extra: { lastResponseStatus?: number; lastError?: string } = {},
  ) => ({ status, attempts: status === 'failed' ? 5 : 1, createdAt, ...extra })

  it('is fine when no open watch of the repository has a monitor', () => {
    expect(watchMonitorItem(REPO, readOf({ monitors: [] }))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_watch_monitor_none' },
    })
  })

  it("shows each open watch's monitor with its last deliveries", () => {
    const item = watchMonitorItem(
      REPO,
      readOf({
        monitors: [
          {
            watchId: 1,
            monitorId: 'mon_1',
            deliveries: [delivery('delivered', '2026-12-29T10:00:00Z')],
          },
          { watchId: 2, monitorId: 'mon_2', deliveries: [] },
        ],
      }),
    )
    expect(item.status).toBe('ok')
    expect(item.cause).toContain('mon_1: delivered at 2026-12-29T10:00:00Z after 1 attempt')
    expect(item.cause).toContain('mon_2: no delivery')
  })

  it('warns and names the monitor whose last deliveries hold a failed one, with its answer', () => {
    const item = watchMonitorItem(
      REPO,
      readOf({
        monitors: [
          {
            watchId: 1,
            monitorId: 'mon_1',
            deliveries: [delivery('delivered', '2026-12-29T10:00:00Z')],
          },
          {
            watchId: 2,
            monitorId: 'mon_2',
            deliveries: [
              delivery('failed', '2026-12-29T11:00:00Z', {
                lastResponseStatus: 503,
                lastError: 'Service Unavailable',
              }),
            ],
          },
        ],
      }),
    )
    expect(item).toMatchObject({
      status: 'warn',
      canRepair: false,
      say: { code: 'watch_monitor_failed' },
    })
    expect(item.say?.values.monitor).toBe('mon_2')
    expect(item.cause).toContain(
      'failed at 2026-12-29T11:00:00Z after 5 attempts (503 Service Unavailable)',
    )
    expect(DOCTOR_SAY_EN.watch_monitor_failed.cause(item.say!.values)).toBe(item.cause)
  })

  it('shows only the last five deliveries, and a failure older than them does not warn', () => {
    const recent = Array.from({ length: 5 }, (_, i) =>
      delivery('delivered', `2026-12-29T1${i}:00:00Z`),
    )
    const item = watchMonitorItem(
      REPO,
      readOf({
        monitors: [
          {
            watchId: 1,
            monitorId: 'mon_1',
            deliveries: [...recent, delivery('failed', '2026-12-01T00:00:00Z')],
          },
        ],
      }),
    )
    expect(item.status).toBe('ok')
    expect(item.cause).not.toContain('failed')
  })

  it('is unknown when the deliveries could not be read', () => {
    const item = watchMonitorItem(
      REPO,
      unread(
        triedText(triedOf('monitor_deliveries', { repo: REPO })),
        'LoopTrace is not configured: FACTORY_TRACE_BASE_URL is not set',
        triedOf('monitor_deliveries', { repo: REPO }),
      ),
    )
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('LoopTrace monitors')
  })
})

it('links a low OpenRouter balance to the account without offering automatic repair', () => {
  const item = assistantProviderItem(
    readOf({ balance: 1.15, minimum: 5, allowance: null, configured: [], available: [] }),
  )
  expect(item).toMatchObject({
    status: 'warn',
    canRepair: false,
    link: 'https://openrouter.ai/settings/credits',
  })
  expect(item.cause).toContain('1.15')
})

it.each([0, -0.25])('blocks on an OpenRouter balance of %s', (balance) => {
  const item = assistantProviderItem(
    readOf({ balance, minimum: 5, allowance: null, configured: [], available: [] }),
  )
  expect(item).toMatchObject({ status: 'blocked', say: { code: 'openrouter_low' } })
})

it('blocks on a missing model even when the OpenRouter balance is only low', () => {
  const item = assistantProviderItem(
    readOf({
      balance: 1.15,
      minimum: 5,
      allowance: null,
      configured: ['example/gone'],
      available: [],
    }),
  )
  expect(item).toMatchObject({ status: 'blocked', say: { code: 'openrouter_low' } })
  expect(item.cause).toContain('example/gone')
})

describe('loopTraceItem', () => {
  const recorded = { version: 'v0.72.1', gitSha: 'c2702b1' }
  const served = (over: { version?: string; gitSha?: string; ready?: boolean } = {}) =>
    readOf({
      name: 'looptrace',
      version: 'v0.72.1',
      gitSha: 'c2702b1f00d',
      buildTime: '2026-12-28T10:00:00Z',
      ready: true,
      recorded,
      ...over,
    })

  it('is fine for a ready LoopTrace on the recorded version', () => {
    const item = loopTraceItem(served())
    expect(item.status).toBe('ok')
    expect(item.say?.code).toBe('ok_looptrace')
    expect(item.cause).toContain('v0.72.1 (c2702b1f00d)')
  })

  it('warns, naming both versions, when LoopTrace is on another version', () => {
    const item = loopTraceItem(served({ version: 'develop-fff0776', gitSha: 'fff0776' }))
    expect(item).toMatchObject({ status: 'warn', canRepair: false })
    expect(item.say?.code).toBe('looptrace_other_version')
    expect(item.cause).toContain('develop-fff0776 (fff0776)')
    expect(item.cause).toContain('v0.72.1 (c2702b1)')
  })

  it('warns when LoopTrace is not ready', () => {
    const item = loopTraceItem(served({ ready: false }))
    expect(item.status).toBe('warn')
    expect(item.say?.code).toBe('looptrace_not_ready')
    expect(item.cause).toContain('not ready')
  })

  it('reads the version when LoopTrace gives no sha', () => {
    expect(loopTraceItem(served({ gitSha: '', version: '0.72.1' })).status).toBe('ok')
    expect(loopTraceItem(served({ gitSha: '', version: 'dev' })).status).toBe('warn')
  })

  it('is fine when the factory does not send to LoopTrace', () => {
    expect(loopTraceItem(readOf(undefined))).toMatchObject({
      status: 'ok',
      say: { code: 'ok_looptrace_off' },
    })
  })

  it('is unknown with what was tried when the Console does not answer', () => {
    const what = { code: 'looptrace' as const, values: { urls: 'https://c/v1/lens/version' } }
    const item = loopTraceItem(unread('asking', 'fetch failed', what))
    expect(item.status).toBe('unknown')
    expect(item.say?.values).toMatchObject({
      what: 'looptrace',
      urls: 'https://c/v1/lens/version',
      error: 'fetch failed',
      errorKind: 'network',
    })
  })
})

describe('securityModelItem', () => {
  it.each([null, '', '  ', 'default'])('blocks an unnamed security model %s', (model) => {
    expect(securityModelItem(readOf({ model }))).toMatchObject({
      status: 'blocked',
      canRepair: false,
      link: '/agents?agent=security',
    })
  })
  it('distinguishes a named model, no pass, and a failed read', () => {
    expect(securityModelItem(readOf({ model: 'sonnet' })).cause).toContain('sonnet')
    expect(securityModelItem(readOf(undefined)).status).toBe('ok')
    expect(
      securityModelItem({ read: false, tried: 'reading security', error: 'down' }).status,
    ).toBe('unknown')
  })
})

describe('providerChecksItem', () => {
  const proof = (passed: string[], failed: string[] = []) => ({
    at: proofTime,
    sha: 'a',
    passed,
    failed,
  })

  it('warns, naming Docker and the failing check, when the checks passed on E2B and failed on Docker', () => {
    const item = providerChecksItem(
      providerHistory({ e2b: proof(['lint', 'test']), docker: proof(['lint'], ['test']) }),
    )
    expect(item.status).toBe('warn')
    expect(item.cause).toContain('Docker')
    expect(item.cause).toContain('test')
    expect(item.cause).toContain('E2B')
    expect(item.link).toBe('/repositories#prove-checks')
  })

  it('is unknown, not fine, for a provider the checks never ran on', () => {
    const item = providerChecksItem(providerHistory({ e2b: proof(['test']) }))
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('Docker')
  })

  it('links to the proof of the checks on the repositories page when they were never proven', () => {
    const item = providerChecksItem(providerHistory({}), 'e2b')
    expect(item.link).toBe('/repositories#prove-checks')
  })

  it('accepts install and test on the configured provider alone', () => {
    const item = providerChecksItem(
      providerHistory({ e2b: proof(['install', 'test']) }, ['install', 'test']),
      'e2b',
    )
    expect(item.status).toBe('ok')
    expect(item.cause).toBe('The checks passed on E2B.')
  })

  it('requires evidence on the configured provider even when another passed', () => {
    const item = providerChecksItem(providerHistory({ e2b: proof(['test']) }), 'docker')
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('Docker')
  })

  it('rejects provider history without a saved list or a latest proof', () => {
    const proofs = { docker: proof(['test']) }
    expect(
      providerChecksItem(
        readOf({ proofs, checks: null, latest: null, proven: [], provenSha: null }),
        'docker',
      ).status,
    ).toBe('unknown')
  })

  it('rejects a provider pass from a different commit', () => {
    const history = providerHistory({ docker: { ...proof(['test']), sha: 'other' } })
    expect(providerChecksItem(history, 'docker').status).toBe('unknown')
  })

  it.each(['changed', 'failed', 'too_slow'] as const)('rejects a %s retained check', (status) => {
    const history = providerHistory({ docker: proof(['test']) })
    if (!history.read) throw new Error('missing fixture')
    const [result] = history.value.proven
    const retained = status === 'changed' ? { ...result, command: 'other' } : { ...result, status }
    expect(
      providerChecksItem(readOf({ ...history.value, proven: [retained] }), 'docker').status,
    ).toBe('unknown')
  })

  it('is unknown when no provider has a proof, or none passed, and unknown when unread', () => {
    expect(providerChecksItem(providerHistory({ e2b: proof([]) }), 'e2b').status).toBe('unknown')
    expect(providerChecksItem(providerHistory({}), 'e2b').status).toBe('unknown')
    expect(providerChecksItem(providerHistory({ e2b: proof([], ['test']) }), 'e2b').status).toBe(
      'unknown',
    )
    expect(
      providerChecksItem({ read: false, tried: 'reading the proofs', error: 'boom' }, 'e2b').status,
    ).toBe('unknown')
  })
})

describe('suggested setup checks', () => {
  const manifest = readOf('{"scripts":{"test":"node --test"}}')

  it.each([
    ['package-lock.json', 'npm ci', 'npm test'],
    ['pnpm-lock.yaml', 'corepack enable && pnpm install --frozen-lockfile', 'pnpm test'],
    ['yarn.lock', 'corepack enable && yarn install --frozen-lockfile', 'yarn test'],
  ] as const)('derives install and test commands with %s', (file, install, test) => {
    expect(suggestedChecks({ manifest, lockfile: readOf(file) })).toEqual([
      { name: 'install', command: install },
      { name: 'test', command: test },
    ])
  })

  it('requires manager evidence even when the test script exists', () => {
    expect(suggestedChecks({ manifest, lockfile: readOf(undefined) })).toBeUndefined()
    const npm = readOf('{"packageManager":"npm@11.0.0","scripts":{"test":"node --test"}}')
    expect(suggestedChecks({ manifest: npm, lockfile: readOf(undefined) })).toEqual([
      { name: 'install', command: 'npm install' },
      { name: 'test', command: 'npm test' },
    ])
  })

  it('uses the declared manager without copying manifest commands into the suggestion', () => {
    const declared = readOf('{"packageManager":"pnpm@10.0.0","scripts":{"test":"custom"}}')
    expect(suggestedChecks({ manifest: declared, lockfile: readOf(undefined) })).toEqual([
      { name: 'install', command: 'corepack enable && pnpm install' },
      { name: 'test', command: 'pnpm test' },
    ])
    expect(suggestedChecks({ manifest: declared, lockfile: readOf('yarn.lock') })).toBeUndefined()
  })

  it('does not guess when reads fail, the manager is unsupported or the test script is missing', () => {
    for (const value of [undefined, '{', '{}', '{"scripts":{"test":" "}}']) {
      expect(
        suggestedChecks({ manifest: readOf(value), lockfile: readOf('yarn.lock') }),
      ).toBeUndefined()
    }
    expect(suggestedChecks({ manifest: down, lockfile: readOf(undefined) })).toBeUndefined()
    expect(suggestedChecks({ manifest, lockfile: down })).toBeUndefined()
    expect(suggestedChecks({ manifest, lockfile: readOf('bun.lockb') })).toBeUndefined()
  })
})

describe('the codebase items', () => {
  const base = {
    repo: REPO,
    integration: 'workspace',
    goModule: readOf<string | undefined>(undefined),
  }
  const tried = (path: string) =>
    unread(
      triedText(fileTried(REPO, path, 'workspace')),
      'GitHub answered 502',
      fileTried(REPO, path, 'workspace'),
    )
  const tests = (manifest: Read<string | undefined>) => ({
    ...base,
    manifest,
    recipeChecks: readOf(false),
    savedChecks: false,
    image: 'default' as const,
  })

  it('agent_guide: ok with a guide, warn with none, unknown naming the path and ref', () => {
    expect(agentGuideItem({ ...base, guide: readOf('CLAUDE.md') }).status).toBe('ok')
    expect(agentGuideItem({ ...base, guide: readOf(undefined) }).status).toBe('warn')
    const item = agentGuideItem({ ...base, guide: tried('AGENTS.md') })
    expect(item.status).toBe('unknown')
    expect(item.cause).toContain('reading AGENTS.md on workspace of o/r')
  })

  it('lockfile: ok, warn, unknown, and ok as not applicable with no package.json', () => {
    const manifest = readOf<string | undefined>('{}')
    expect(lockfileItem({ ...base, manifest, lockfile: readOf('yarn.lock') }).status).toBe('ok')
    expect(lockfileItem({ ...base, manifest, lockfile: readOf(undefined) }).status).toBe('warn')
    const unknown = lockfileItem({ ...base, manifest, lockfile: tried('yarn.lock') })
    expect(unknown.status).toBe('unknown')
    expect(unknown.cause).toContain('reading yarn.lock on workspace')
    const none = lockfileItem({ ...base, manifest: readOf(undefined), lockfile: readOf(undefined) })
    expect(none.status).toBe('ok')
    expect(none.cause).toContain('Does not apply')
    expect(
      lockfileItem({ ...base, manifest: tried('package.json'), lockfile: readOf('x') }).status,
    ).toBe('unknown')
  })

  it('test_entry: ok from a saved check, the recipe or a test script', () => {
    const bare = readOf<string | undefined>('{"scripts":{}}')
    expect(testEntryItem({ ...tests(bare), savedChecks: true }).status).toBe('ok')
    expect(testEntryItem({ ...tests(bare), recipeChecks: readOf(true) }).status).toBe('ok')
    expect(testEntryItem(tests(readOf('{"scripts":{"test":"vitest"}}'))).status).toBe('ok')
  })

  it('test_entry: warn with none of the three, unknown when a source could not be read', () => {
    expect(testEntryItem(tests(readOf('{"scripts":{}}'))).status).toBe('warn')
    const noManifest = testEntryItem(tests(tried('package.json')))
    expect(noManifest.status).toBe('unknown')
    expect(noManifest.cause).toContain('reading package.json on workspace of o/r')
    const noRecipe = testEntryItem({
      ...tests(readOf('{}')),
      recipeChecks: tried('.factory/setup.json'),
    })
    expect(noRecipe.cause).toContain('reading .factory/setup.json on workspace')
    const broken = testEntryItem(tests(readOf('{not json')))
    expect(broken.status).toBe('unknown')
    expect(broken.cause).toContain('package.json')
    // What is known settles the item even when another source was not read.
    expect(testEntryItem({ ...tests(tried('package.json')), savedChecks: true }).status).toBe('ok')
  })

  it('test_entry: ok as not applicable with no package.json', () => {
    const item = testEntryItem(tests(readOf(undefined)))
    expect(item.status).toBe('ok')
    expect(item.cause).toContain('Does not apply')
  })
})

describe('a Go repository', () => {
  const go = {
    repo: REPO,
    integration: 'workspace',
    manifest: readOf<string | undefined>(undefined),
    lockfile: readOf<string | undefined>(undefined),
    goModule: readOf<string | undefined>('go.work'),
    recipeChecks: readOf(false),
    savedChecks: false,
    image: 'default' as const,
  }

  it('test_entry: warns which image it needs while the repository is on another', () => {
    const item = testEntryItem({ ...go, savedChecks: true })
    expect(item.status).toBe('warn')
    expect(item.say).toEqual({
      code: 'go_image_needed',
      values: { repo: REPO, ref: 'workspace', file: 'go.work', image: 'default' },
    })
    expect(item.cause).toContain('go.work on workspace makes o/r a Go repository')
    expect(item.repair).toBe('Choose the Go image on the page of the repository.')
    expect(testEntryItem({ ...go, image: 'browser' }).say?.code).toBe('go_image_needed')
  })

  it('test_entry: ok on the go image, whatever checks it has or could not read', () => {
    const onGo = { ...go, image: 'go' as const }
    for (const facts of [
      onGo,
      { ...onGo, savedChecks: true },
      { ...onGo, recipeChecks: readOf(true) },
      { ...onGo, recipeChecks: unread('reading .factory/setup.json', 'GitHub answered 502') },
    ]) {
      const item = testEntryItem(facts)
      expect(item.status).toBe('ok')
      expect(item.say).toEqual({
        code: 'ok_go_module',
        values: { repo: REPO, ref: 'workspace', file: 'go.work' },
      })
    }
    expect(ptBR.doctor.say.ok_go_module.cause(testEntryItem(onGo).say!.values)).toContain(
      'go.work em workspace',
    )
  })

  it('lockfile: ok as a Go module, whose go.sum pins its modules', () => {
    const item = lockfileItem(go)
    expect(item.status).toBe('ok')
    expect(item.say?.code).toBe('ok_go_module')
    expect(item.cause).toContain('go.sum')
  })

  it('is unknown when the Go manifest could not be read, and not applicable with none', () => {
    const down = {
      ...go,
      goModule: unread('reading go.work on workspace of o/r', 'GitHub answered 502'),
    }
    expect(lockfileItem(down).status).toBe('unknown')
    expect(testEntryItem(down).status).toBe('unknown')
    const none = testEntryItem({ ...go, goModule: readOf(undefined) })
    expect(none.status).toBe('ok')
    expect(none.cause).toBe(
      'Does not apply: o/r has no package.json, go.work or go.mod on workspace.',
    )
  })

  it('ignores the Go manifest when there is a package.json', () => {
    const item = lockfileItem({ ...go, manifest: readOf('{}'), lockfile: readOf('pnpm-lock.yaml') })
    expect(item.say?.code).toBe('ok_lockfile')
  })
})

describe('what the factory can repair itself', () => {
  it('is the missing branches and the missing label', () => {
    expect(repairRefusal('branches')).toBeUndefined()
    expect(repairRefusal('label')).toBeUndefined()
  })

  it('refuses every other item with the reason', () => {
    expect(repairRefusal('issues_disabled')).toBe(
      'the factory cannot repair issues_disabled itself: the GitHub App has no permission to change the settings of a repository',
    )
    for (const id of DOCTOR_ITEMS.filter((i) => i !== 'branches' && i !== 'label')) {
      expect(repairRefusal(id)).toMatch(
        new RegExp(`^the factory cannot repair ${id} itself: \\S.{20,}$`),
      )
    }
  })
})

describe('the sentences of an item that is not fine', () => {
  it('names the owner of the App in the repair of app_events when the owner is known', () => {
    const item = appEventsItem(
      readOf({
        events: [],
        settingsUrl: 'https://github.com/settings/apps/x/permissions',
        owner: 'paulo',
      }),
    )
    expect(item.say?.values.owner).toBe('paulo')
    expect(item.repair).toBe(
      'Turn the missing events on under "Subscribe to events" in the App settings. The page opens only when you are signed in to GitHub as paulo, the owner of the App.',
    )
  })

  it('sends what was tried and what came back with an item it could not read', () => {
    const item = labelItem(REPO, unread('reading the labels of o/r', 'GitHub answered 502'))
    expect(item.say).toEqual({
      code: 'unknown',
      values: {
        tried: 'reading the labels of o/r',
        error: 'GitHub answered 502',
        errorKind: 'github_status',
        errorStatus: '502',
        errorDetail: '',
      },
    })
    expect(item.cause).toBe(
      'Not known: reading the labels of o/r failed (GitHub answered 502). Nothing is assumed to be fine.',
    )
  })

  it('says a tag workflow has no version to compare, with the workflow and the branch', () => {
    const item = publishItem(
      REPO,
      readOf({
        ref: 'develop',
        changesets: false,
        tagWorkflows: ['.github/workflows/release.yml'],
        manifestVersion: undefined,
        versionTags: [],
      }),
    )
    expect(item.say).toEqual({
      code: 'tag_no_version',
      values: { workflow: '.github/workflows/release.yml', ref: 'develop' },
    })
    expect(item.cause).toBe(
      'tag: .github/workflows/release.yml runs on a tag, and package.json on develop has no version to compare with the next tag.',
    )
  })

  it('sends a code, and no repair, with an item that is fine', () => {
    expect(
      labelItem(
        REPO,
        readOf([
          { name: 'factory', exists: true },
          { name: 'needs-approval', exists: true },
        ]),
      ),
    ).toMatchObject({
      repair: '',
      say: { code: 'ok_label', values: {} },
    })
  })

  it('names what was tried by a code and its values, so the panel can say it in its language', () => {
    const what = triedOf('labels', { repo: 'o/r' })
    const item = labelItem(REPO, unread(triedText(what), 'GitHub answered 502', what))
    expect(item.say).toEqual({
      code: 'unknown',
      values: {
        tried: 'reading the labels of o/r',
        what: 'labels',
        repo: 'o/r',
        error: 'GitHub answered 502',
        errorKind: 'github_status',
        errorStatus: '502',
        errorDetail: '',
      },
    })
  })

  it('has an English phrase for every thing it tries to read', () => {
    const values = { repo: 'o/r', integration: 'develop', path: '.factory/setup.json' }
    for (const code of DOCTOR_TRIED_CODES) {
      expect(triedText(triedOf(code, values))).toMatch(/^(reading|minting)/)
    }
  })

  it('sends the kind and the parts of a recipe that cannot be used', () => {
    const why = { kind: 'status' as const, repo: 'o/r', path: '.factory/setup.json', detail: '502' }
    const item = recipeItem(
      readOf({ problem: 'o/r: it failed', why, pending: [], url: 'https://x' }),
    )
    expect(item.say).toEqual({
      code: 'recipe_problem',
      values: { problem: 'o/r: it failed', ...why },
    })
  })
})
