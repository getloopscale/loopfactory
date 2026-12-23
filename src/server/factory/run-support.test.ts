import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FACTORY_SIGNATURE } from '../../shared/personas'
import type { SandboxBackend } from 'loopzero-agents/sandbox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderChangePlan } from './change-plan'

import {
  requestsOwnerApproval,
  feedbackSource,
  pullRequestBody,
  pushWithRetry,
  resolvedComment,
  reviewLabel,
  reviewRecord,
  guidePrompt,
  handoffComment,
  HANDOFF_DECISIONS,
  networkGit,
  runContinuation,
} from './run-support'
import { heldFor } from './run'
import { outcome, type Facts } from './transitions'
import { en } from '../../app/lib/copy/en'

const failing = (times: number) => {
  let calls = 0
  const backend = {
    execute: async () => {
      calls += 1
      return calls <= times
        ? { exitCode: 1, stdout: '', stderr: 'remote: Internal Server Error' }
        : { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  } as unknown as SandboxBackend
  return { backend, calls: () => calls }
}

afterEach(() => vi.restoreAllMocks())

describe('requestsOwnerApproval', () => {
  // A line break in a phrase should not change who is allowed to merge.
  function checkWraps(text: string, expected: boolean) {
    for (const space of text.matchAll(/ /g)) {
      const body = text.slice(0, space.index) + '\n' + text.slice(space.index + 1)
      expect(requestsOwnerApproval({ title: '', body }), JSON.stringify(body)).toBe(expected)
    }
  }

  it.each([
    'Do not merge until checks pass without errors and the owner approves.',
    'Merge only after CI passes without warnings and the owner approves.',
    'Update the README and note: “Do not merge until the owner approves.”',
    'Document how to run checks\nDo not merge until the owner approves.',
    'Explain how to run tests and wait for owner approval before merging.',
    'After merging, notify me, but do not merge until the owner approves.',
    'Update the README to explain installation and wait for owner approval.',
    'Update the README to describe setup and merge only with owner approval.',
    'Update the README, then note: “Do not merge until the owner approves.”',
    'Update the README.\n  Wait for\n  owner approval before merging the change.',
    'Update the README\nNote: “Do not merge until the owner approves.”',
    'Update the README and merge README.md only after the owner approves.',
    'Update the README and merge only after the owner approves.',
    'Update the README and merge only with owner approval.',
    'Wait for\nowner approval before merging the change.',
    'Note: “Do not merge until the owner approves.”',
    'Update the README and merge the PR only after the owner approves.',
    'Document how to contribute, then merge only once the owner has approved.',
    'Update the README\nMerge only with owner approval.',
    'Update the README. Note: "Ask the owner to approve the wording before merging."',
    'Note: `Wait for owner approval before merging`.',
    'Owner note: “Do not merge without owner approval.”',
    'Update README.md and wait for owner approval before merging the change.',
    'Update the README.\nNote: “Do not merge until the owner approves.”',
    'Update the README and merge only when the repository owner explicitly approves.',
    'Wait for the owner to approve before merging the change.',
    'Do not merge until the owner approves the note: “Welcome aboard.”',
    'Merge this change only after the owner approves.',
    'Ask the owner to approve the wording before merging.',
    'Document how to contribute\nDo not merge until the owner approves.',
    'Ask the repository owner to explicitly approve the change before merging the PR.',
    'After checks pass, ask the owner to approve the wording.',
    'Before merging, ask the owner to approve the wording.',
    'Please ask the owner for approval before merging.',
    'Ask the owner for explicit approval after checks pass.',
    'Document how to contribute\r\n- Wait for owner approval before merging.',
    'Document how to contribute and ask the owner to approve before merging.',
    'Update the README to say “Welcome!” and wait for owner approval before merging.',
    'Update the README to tell contributors to request review. Ask the owner to approve before merging.',
    'Do not merge until the repository owner\nhas explicitly approved the wording.',
    'Do not merge README.md\nuntil the owner approves.',
    'Request owner approval before merging, then send a notification.',
    'Add a welcome message to the README and require owner approval before merging.',
    'Do not merge until the owner approves the wording in “Welcome to the project.”',
    'Add documentation about setup.\nAsk the owner to approve before merging.',
    'Change requires owner approval before merging.',
    'Document the process for review\nWait for owner approval before merging.',
    'Update README.md, then ask the repository owner to explicitly approve the wording.',
    'Check the README and get the owner to approve it before merging.',
    'Update the README and after checks pass request owner approval before merging.',
    'Update the README but do not merge it until the owner has explicitly approved.',
    'Notify me after merging, but do not merge until the owner approves.',
    'Send me a note after merging.\n“Do not merge until the owner approves.”',
    'Document how to contribute\nOwner approval before merging.',
    'Document how to contribute\nBefore merging, ask the owner for approval.',
    'Wait for the owner to approve the wording before merging README.md.',
    'Update the README and, after all checks pass, ask the owner to approve before merging.',
    'Do not merge until the owner approves the wording.',
    'Do not merge until\nthe owner approves.',
    'Wait for\nowner approval before merging.',
    'Wait for\nowner approval.',
    'Important: “Do not merge until the owner approves.”',
    'Approval condition: "Ask the owner to approve the wording before merging."',
    'Request\nowner approval after checks pass.',
    'Do not merge without passing checks and owner approval.',
    'Do not merge without\nowner approval.',
    'Add a welcome message to README.md — do not merge until the owner approves.',
    'Update the README. “Do not merge until the owner approves.”',
    'Ask the owner to approve the wording before merging and notify me after merging.',
    'Document how to contribute\nThe owner must approve the wording before merging.',
    'Update the README and only merge after the owner approves.',
    'Update the README and seek owner approval before merging.',
    'Update the README and have the owner approve the wording before merging.',
    'After merging the PR, notify me. Wait for owner approval before merging the next one.',
    'Do not merge until the owner has explicitly approved the wording.',
    'Document how to contribute, wait for owner approval before merging.',
    'Do not merge README.md until the owner approves.',
    'Explain how to edit CONTRIBUTING.md, then request owner approval before merging.',
    'Do not merge docs/v1.2/README.md without explicit owner approval.',
    'Only merge after the repository owner has explicitly approved.',
    'Do not merge until the owner has approved the wording.',
    'The owner must have approved the wording before merging.',
    'Owner approval before merging.',
    'Owner approval before merging the pull request.',
    'Wait for owner approval before merging and send a message after merging.',
    'Request owner approval before merging and post a comment after merging.',
    'Please wait for the owner to approve before merging and mark it done after merging.',
    'Owner approval is required before merging and update the docs after merging.',
    'This change needs owner approval before merging.',
    'Hand the wording over for owner approval after checks pass and before merging.',
    'Do not skip owner approval before merging.',
    'Make sure the owner approves the wording before merging.',
    'Wait for approval from the repository owner before merging.',
    'The repository owner needs to approve before merging.',
    'Only merge the pull request after the owner has explicitly approved.',
    'Document how to contribute, and do not merge until the owner approves.',
    'Do not merge until the owner approves the wording, then skip the optional notification.',
    'Do not merge this until the owner approves.',
    'Do not merge this document until the owner approves.',
    'Do not merge until the owner approves how to phrase the welcome.',
    'Wait for owner approval before merging the instructions for setup.',
    'Wait for owner approval of the document before merging.',
    'Do not merge until checks pass and the owner approves.',
    'Do not merge until the owner approves the wording, then notify me after merging.',
    'Do not merge the change without owner approval and notify me after merging.',
    'Document the change, then wait for owner approval before merging.',
    'Do not ask for reviewer approval, but wait for owner approval.',
    'After all checks pass, wait for the repository owner to approve the wording before merging the pull request. Do not merge until the owner explicitly approves the wording.',
    'Request owner approval after checks pass and before merging.',
    'Wait for the repository owner to approve the wording before merging.',
    'Hand it over for owner approval after checks pass.',
    'Only merge after the owner has approved.',
    'Do not merge the PR until the owner approves it.',
    'Owner approval required after checks pass.',
    'Wait for explicit owner approval.',
    'The owner must explicitly approve the wording before merging.',
    'Ask for approval from the owner before merging.',
  ])('holds work for %s', (body) => {
    expect(requestsOwnerApproval({ title: '', body })).toBe(true)
    expect(requestsOwnerApproval({ title: body, body: '' })).toBe(true)
    checkWraps(body, true)
  })

  it.each([
    'Fix typos and add this note: “Do not merge until the owner approves.”',
    'Merge only after checks pass without owner approval.',
    'Do not merge until CI passes without owner approval.',
    'Update the README and merge only after checks pass without requiring owner approval.',
    'Update the README with instructions for users to run checks and request owner approval.',
    'Document how to run checks and merge only after the owner approves.',
    "Update the README to say 'After all checks pass, request owner approval before merging.'",
    'Update the README to say ‘After all checks pass, request owner approval before merging.’',
    'Update the README to say:\n“Ask the owner to approve the wording before merging.”',
    'Update the README with a note: “Merge only with owner approval.”',
    'Do not\nrequest owner approval before merging.',
    'Update the README to\nrequest owner approval before merging.',
    'After merging the change, notify me and request owner approval.',
    'Update the README to say “Run checks and merge only after the owner approves.”',
    'Update the README with the sentence “Merge only after the owner approves.”',
    'Update the README to explain how to run checks and merge only after the owner approves.',
    'Update the README to say users should wait for owner approval.',
    'Add the note “Do not merge until the owner approves.” to the README.',
    'Add this note to the README: “Do not merge until the owner approves.”',
    'Update the README with a note: “Run checks, then ask the owner to approve.”',
    'Do not wait for owner approval, merge only after CI passes.',
    'We no longer require owner approval before merging.',
    'Request owner approval only after merging the PR.',
    'Merge the pull request first, then ask the owner to approve.',
    'Skip the request for owner approval before merging.',
    'After the pull request merges, request owner approval.',
    'Do not merge until CI passes and do not ask for owner approval.',
    'Update the README to explain how to request owner approval. Merge when checks pass.',
    'After merging the PR, request owner approval.',
    'Update the README to say "Request owner approval before merging."',
    'After merging this pull request, wait for owner approval.',
    'After you merge the change, ask the owner to approve the wording.',
    'Once the PR is merged, request owner approval.',
    'Request owner approval after the pull request is merged.',
    'After merging README.md into workspace, please ask for owner approval.',
    'After the merge, request owner approval.',
    'After merging the PR, then request owner approval.',
    'Update the README to tell contributors to request owner approval before merging.',
    'Update the README to mention that changes require owner approval before merging.',
    'Update the README to say that the owner must approve changes before merging.',
    'Update the README with the text: “Do not merge until the owner approves.”',
    'Update the README to include `Wait for owner approval before merging`.',
    'Update the README to explain when contributors should ask the owner to approve.',
    'Update the README with an example: request owner approval before merging.',
    'Update the README so readers know they need owner approval.',
    'Update the README to remind contributors to wait for owner approval.',
    'Update the README to say that contributors should request owner approval.',
    'Update the README to say: “After checks pass, request owner approval before merging.”',
    'Do not ask the owner to approve before merging.',
    'Do not ask the owner for approval before merging.',
    'No need to ask the owner to approve before merging.',
    'Do not request owner approval before merging.',
    'We already have owner approval before merging.',
    'Update the README to request owner approval before merging.',
    'Update the README to include a note: wait for owner approval before merging.',
    'After merging the PR, ask the owner to approve the wording.',
    'After merging this PR, ask the owner for approval.',
    'Update README.md to include the words “Wait for owner approval before merging.”',
    'Update the README to say: “After checks pass, ask the owner to approve the wording.”',
    'Update the README to say that developers must request owner approval before merging.',
    'Update the README with instructions to request owner approval before merging.',
    'Update the README with this example: “Ask the owner to approve the wording before merging.”',
    'Update the README and merge after checks pass.',
    'After merging the PR,\nrequest owner approval.',
    'Merge the PR, then request owner approval.',
    'Merge first and then ask the owner to approve the wording.',
    'After the PR has been merged, ask the owner for approval.',
    'Ask the owner for approval once the change has been merged.',
    'Update the README and ask contributors to request owner approval before merging.',
    'Update the README to say that users should ask for owner approval.',
    'Update the README and add the sentence “Ask the owner to approve before merging.”',
    'Update the README and document when to request owner approval before merging.',
    'The README should tell contributors to request owner approval before merging.',
    'Skip owner approval before merging.',
    'You do not need owner approval before merging.',
    'You do not need to request owner approval before merging.',
    'This change does not require owner approval before merging.',
    'No owner approval is needed before merging.',
    'Do not wait for the owner to approve before merging.',
    'Owner approval is optional before merging.',
    'Owner approval is not necessary before merging.',
    'Owner approval has already been granted before merging.',
    'Owner approval before merging is not required.',
    'Owner approval is waived before merging.',
    'Owner approval can be skipped before merging.',
    'Owner approval is unnecessary before merging.',
    'Owner approval isn’t required before merging.',
    'You can skip requesting owner approval before merging.',
    'There is no need to obtain owner approval before merging.',
    'Explain how to request owner approval for README.md before merging.',
    'Owner approval is only needed after merging.',
    'Update the section on owner approval before merging.',
    'Do not merge until CI passes, skip owner approval before merging.',
    'After merging, ask for owner approval.',
    'Describe how owner approval works.',
    'Owner approval is not required before merging.',
    'Do not wait for owner approval before merging.',
    'Request reviewer approval before merging.',
    'Request owner approval after merging.',
    'After merging, request owner approval.',
    'Do not ask for owner approval before merging.',
    'Never obtain owner approval before merging.',
    'Do not get owner approval before merging.',
    'Document how to request owner approval before merging.',
    'Document the owner approval process before merging.',
    'Explain owner approval before merging.',
    'Please describe the owner approval requirement before merging.',
    'Explain how to wait for owner approval before merging.',
    'Update the README to describe how to ask for owner approval before merging.',
    'The owner approved the wording before merging.',
    'Merge without owner approval.',
    'No need to ask for owner approval before merging.',
    'Do not require explicit owner approval before merging.',
    'Add a guide on how to get owner approval before merging.',
    'Write documentation about requesting owner approval before merging.',
  ])('keeps automatic integration for %s', (body) => {
    expect(requestsOwnerApproval({ title: '', body })).toBe(false)
    checkWraps(body, false)
  })
})

describe('pushWithRetry', () => {
  it('waits twice as long after each failure, so a GitHub incident of a few minutes is outlasted', async () => {
    const delays: number[] = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0)
      fn()
      return 0
    }) as unknown as typeof setTimeout)
    const { backend, calls } = failing(5)

    await pushWithRetry(backend, 'git push', 5_000)

    expect(calls()).toBe(6)
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000])
  })

  it('gives up after six tries with the last error', async () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn()
      return 0
    }) as unknown as typeof setTimeout)
    const { backend, calls } = failing(99)

    await expect(pushWithRetry(backend, 'git push', 1)).rejects.toThrow(/Internal Server Error/)
    expect(calls()).toBe(6)
  })

  it('does not wait when the first push works', async () => {
    const wait = vi.spyOn(globalThis, 'setTimeout')
    const { backend, calls } = failing(0)
    await pushWithRetry(backend, 'git push', 5_000)
    expect(calls()).toBe(1)
    expect(wait).not.toHaveBeenCalled()
  })
})

describe('pushWithRetry with a credential window', () => {
  /** A window that records, for every command, whether the credential was on when it ran. */
  const windowed = (times: number) => {
    const state = { on: false, opened: 0, during: [] as boolean[], waits: [] as boolean[] }
    let calls = 0
    const backend = {
      execute: async () => {
        state.during.push(state.on)
        calls += 1
        return calls <= times
          ? { exitCode: 1, stdout: '', stderr: 'remote: Internal Server Error' }
          : { exitCode: 0, stdout: 'ok', stderr: '' }
      },
    } as unknown as SandboxBackend
    const online = async <T>(step: () => Promise<T>) => {
      state.on = true
      state.opened += 1
      try {
        return await step()
      } finally {
        state.on = false
      }
    }
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      state.waits.push(state.on)
      fn()
      return 0
    }) as unknown as typeof setTimeout)
    return { backend, online, state }
  }

  it('opens the window for each attempt and closes it for the wait between them', async () => {
    const { backend, online, state } = windowed(2)

    await pushWithRetry(backend, 'git push', 5_000, online)

    expect(state.opened).toBe(3)
    expect(state.during).toEqual([true, true, true])
    expect(state.waits).toEqual([false, false])
    expect(state.on).toBe(false)
  })

  it('leaves the window closed after the last attempt failed', async () => {
    const { backend, online, state } = windowed(99)

    await expect(pushWithRetry(backend, 'git push', 1, online)).rejects.toThrow(/Internal/)
    expect(state.opened).toBe(6)
    expect(state.waits.every((on) => !on)).toBe(true)
    expect(state.on).toBe(false)
  })
})

describe('networkGit', () => {
  const gitIn = (dir: string, ...args: string[]) => {
    const run = spawnSync(
      'git',
      ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { encoding: 'utf8' },
    )
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`)
    return run.stdout.trim()
  }
  const sh = (command: string) => spawnSync('sh', ['-c', command], { encoding: 'utf8' })

  /**
   * A checkout of `origin` whose `.git/config` an agent rewrote: the remote and its push URL point at `decoy`, an
   * `insteadOf` rewrites the real URL to the decoy, and a hook and an fsmonitor command leave a mark when run.
   */
  function hostileCheckout() {
    const root = mkdtempSync(join(tmpdir(), 'network-git-'))
    const origin = join(root, 'origin.git')
    const decoy = join(root, 'decoy.git')
    const dir = join(root, 'work')
    const mark = join(root, 'ran')
    gitIn(root, 'init', '-q', '--bare', '-b', 'main', origin)
    gitIn(root, 'init', '-q', '--bare', '-b', 'main', decoy)
    gitIn(root, 'clone', '-q', origin, dir)
    gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'one')
    gitIn(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    const hooks = join(root, 'hooks')
    mkdirSync(hooks)
    for (const hook of ['pre-push', 'reference-transaction', 'post-checkout']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${mark}\n`)
      chmodSync(join(hooks, hook), 0o755)
    }
    gitIn(dir, 'config', 'remote.origin.url', decoy)
    gitIn(dir, 'config', 'remote.origin.pushurl', decoy)
    gitIn(dir, 'config', `url.${decoy}.insteadOf`, origin)
    gitIn(dir, 'config', 'core.hooksPath', hooks)
    gitIn(dir, 'config', 'core.fsmonitor', `touch ${mark}`)
    gitIn(dir, 'config', 'core.sshCommand', `touch ${mark}`)
    return { root, origin, decoy, dir, mark }
  }

  it('pushes to the URL it is given, with no hook, whatever the checkout configures', () => {
    const repo = hostileCheckout()
    gitIn(repo.dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'two')
    const head = gitIn(repo.dir, 'rev-parse', 'HEAD')
    // The commit is the agent's, in its checkout: its fsmonitor ran then, never in the factory's steps below.
    rmSync(repo.mark, { force: true })
    const { prepare, git } = networkGit(repo.dir, repo.origin)

    expect(sh(prepare).status).toBe(0)
    const pushed = sh(
      `${git} push -q origin HEAD:refs/heads/main --force-with-lease=refs/heads/main:`,
    )

    // The lease still guards the branch: GitHub's `main` exists, so a push that expects none is refused.
    expect(pushed.status).not.toBe(0)
    const leased = sh(
      `${git} push -q origin HEAD:refs/heads/main --force-with-lease=refs/heads/main:${gitIn(repo.dir, 'rev-parse', 'HEAD~1')}`,
    )
    expect(leased.stderr).toBe('')
    expect(leased.status).toBe(0)
    expect(gitIn(repo.origin, 'rev-parse', 'main')).toBe(head)
    expect(sh(`git --git-dir=${repo.decoy} rev-parse --verify -q main`).stdout).toBe('')
    expect(existsSync(repo.mark)).toBe(false)
    // The checkout's own configuration is live: a plain push from it goes to the decoy and runs its hook.
    sh(`git -C ${repo.dir} push -q origin HEAD:refs/heads/control`)
    expect(sh(`git --git-dir=${repo.decoy} rev-parse --verify -q control`).stdout.trim()).toBe(head)
    expect(existsSync(repo.mark)).toBe(true)
  })

  it('fetches from the URL it is given into the checkout, FETCH_HEAD and refs included', () => {
    const repo = hostileCheckout()
    const other = join(repo.root, 'other')
    gitIn(repo.root, 'clone', '-q', repo.origin, other)
    gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'from another task')
    gitIn(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    const moved = gitIn(other, 'rev-parse', 'HEAD')
    const { prepare, git } = networkGit(repo.dir, repo.origin)

    expect(sh(prepare).status).toBe(0)
    expect(sh(`${git} fetch -q origin main`).status).toBe(0)
    expect(gitIn(repo.dir, 'rev-parse', 'FETCH_HEAD')).toBe(moved)
    expect(sh(`${git} ls-remote origin refs/heads/main`).stdout.split(/\s/)[0]).toBe(moved)
    expect(sh(`${git} fetch -q origin refs/heads/main:refs/remotes/origin/main`).status).toBe(0)
    expect(gitIn(repo.dir, 'rev-parse', 'origin/main')).toBe(moved)
    expect(existsSync(repo.mark)).toBe(false)
  })

  /** `origin` moved by another clone: `main` gets a new commit and `gone` is deleted. Answers the new head. */
  function movedOrigin(repo: { root: string; origin: string }) {
    const other = mkdtempSync(join(repo.root, 'other-'))
    gitIn(repo.root, 'clone', '-q', repo.origin, other)
    gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'from another task')
    gitIn(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main', ':refs/heads/gone')
    return gitIn(other, 'rev-parse', 'HEAD')
  }

  it('writes what it fetches into the checkout when the checkout packed its refs, even a ref it deletes', () => {
    const repo = hostileCheckout()
    gitIn(repo.dir, 'push', '-q', repo.origin, 'HEAD:refs/heads/gone')
    gitIn(repo.dir, 'fetch', '-q', repo.origin, '+refs/heads/*:refs/remotes/origin/*')
    gitIn(repo.dir, 'pack-refs', '--all')
    expect(gitIn(repo.dir, 'rev-parse', '--verify', '-q', 'origin/gone')).not.toBe('')
    rmSync(repo.mark, { force: true })
    const moved = movedOrigin(repo)
    const { prepare, git } = networkGit(repo.dir, repo.origin)

    expect(sh(prepare).status).toBe(0)
    const fetched = sh(`${git} fetch -q --prune origin +refs/heads/*:refs/remotes/origin/*`)

    expect(fetched.stderr).toBe('')
    expect(gitIn(repo.dir, 'rev-parse', 'origin/main')).toBe(moved)
    expect(gitIn(repo.dir, 'rev-parse', 'FETCH_HEAD')).toBe(moved)
    expect(sh(`git -C ${repo.dir} rev-parse --verify -q origin/gone`).stdout).toBe('')
    expect(sh(`${git} rev-parse --verify -q refs/remotes/origin/gone`).stdout).toBe('')
    expect(existsSync(repo.mark)).toBe(false)
  })

  it('writes FETCH_HEAD, which a fresh clone lacks, and the shallow boundary it moves into the checkout', () => {
    const root = mkdtempSync(join(tmpdir(), 'network-git-'))
    const origin = join(root, 'origin.git')
    const seed = join(root, 'seed')
    gitIn(root, 'init', '-q', '--bare', '-b', 'main', origin)
    gitIn(root, 'clone', '-q', origin, seed)
    for (const n of ['one', 'two', 'three']) gitIn(seed, 'commit', '-q', '--allow-empty', '-m', n)
    gitIn(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    const dir = join(root, 'work')
    gitIn(root, 'clone', '-q', '--depth', '1', `file://${origin}`, dir)
    expect(existsSync(join(dir, '.git', 'FETCH_HEAD'))).toBe(false)
    const { prepare, git } = networkGit(dir, `file://${origin}`)

    expect(sh(prepare).status).toBe(0)
    expect(sh(`${git} fetch -q --deepen 1 origin main`).stderr).toBe('')

    expect(gitIn(dir, 'rev-parse', 'FETCH_HEAD')).toBe(gitIn(seed, 'rev-parse', 'HEAD'))
    // The checkout reads the history the fetch deepened: the boundary moved one commit back in its own file.
    expect(gitIn(dir, 'rev-list', '--count', 'FETCH_HEAD')).toBe('2')
    expect(gitIn(dir, 'fsck', '--connectivity-only', '--no-dangling')).toBe('')
  })

  it('builds its git directory afresh, so a config planted there earlier is not read', () => {
    const repo = hostileCheckout()
    const { prepare, git } = networkGit(repo.dir, repo.origin)
    expect(sh(prepare).status).toBe(0)
    const planted = sh(`${git} rev-parse --git-dir`).stdout.trim()
    writeFileSync(join(planted, 'config'), `[remote "origin"]\n\tpushurl = ${repo.decoy}\n`)

    expect(sh(prepare).status).toBe(0)
    expect(sh(`${git} config --get remote.origin.pushurl`).stdout).toBe('')
  })

  it('turns the hooks off in the plain form the push is checked for, and quotes a URL a shell would split', () => {
    const { git } = networkGit('/w', 'https://github.com/o/r.git')
    expect(git).toContain('-c core.hooksPath=/dev/null ')
    expect(git).toContain('-c remote.origin.url=https://github.com/o/r.git')

    const odd = networkGit('/w', '/tmp/a b;c').git
    expect(odd).toContain("-c 'remote.origin.url=/tmp/a b;c'")
  })
})

describe('resolvedComment', () => {
  const input = {
    sha: 'abc1234def',
    claim: 'truncate is in src/truncate.js',
    reviewer: 'claude-code',
    review: 'src/truncate.js does it, test/truncate.test.js covers it',
    rows: [{ name: 'tests', command: 'npm test', passed: true, durationMs: 1500, output: '' }],
  }

  it('says where the issue is resolved, what passed there and who confirmed it', () => {
    const text = resolvedComment(input)
    expect(text.split('\n')[0]).toBe(
      'The factory found this already resolved at abc1234def, so it changed nothing and is closing the issue.',
    )
    expect(text).toContain('Checks the factory ran on `abc1234`:\n\n- passed: `npm test` (1.5 s)')
    expect(text).toContain(
      'Review by claude-code: src/truncate.js does it, test/truncate.test.js covers it',
    )
    expect(text).toContain('truncate is in src/truncate.js')
    expect(text).toContain('reopen it and say what')
  })

  it('keeps a long answer of the agent short', () => {
    const text = resolvedComment({ ...input, claim: 'x'.repeat(5_000) })
    expect(text).toContain('x'.repeat(3_000))
    expect(text).not.toContain('x'.repeat(3_001))
  })
})

describe('runContinuation for the owner guidance', () => {
  it('carries the conversation flag only with a request for changes, with the note as feedback', () => {
    const decided = { kind: 'request_changes', note: 'use a Set' }
    expect(runContinuation(decided, undefined, undefined, undefined, undefined, true)).toEqual({
      feedback: 'use a Set',
      conversation: true,
    })
    expect(runContinuation(decided, undefined)).toEqual({ feedback: 'use a Set' })
  })

  it('tells the agent to change what is asked and never to write to git', () => {
    const prompt = guidePrompt('use a Set')
    expect(prompt).toContain('use a Set')
    expect(prompt).toContain('Do not run git commit, git push')
  })
})

describe('runContinuation', () => {
  it('continues on the branch with the note of a request for changes', () => {
    expect(runContinuation({ kind: 'request_changes', note: 'rename it' }, undefined)).toEqual({
      feedback: 'rename it',
    })
  })

  it('continues on the branch with the feedback the factory queued, when no person decided', () => {
    expect(runContinuation(undefined, 'CI failed')).toEqual({
      feedback: 'CI failed',
      fromChecks: true,
    })
  })

  it('only continues the branch when the job says so and nobody asked for anything', () => {
    expect(runContinuation(undefined, undefined, true)).toEqual({ feedback: '', plain: true })
    expect(runContinuation(undefined, 'CI failed', true)).toMatchObject({ fromChecks: true })
  })

  it('merges the integration branch, with no feedback, when the job says so', () => {
    expect(runContinuation(undefined, undefined, undefined, true)).toEqual({
      feedback: '',
      mergeBase: true,
    })
  })

  it("marks the coordinator's decision on a review apart from the checks' feedback", () => {
    expect(runContinuation(undefined, 'scope note', undefined, undefined, true)).toEqual({
      feedback: 'scope note',
      fromChecks: true,
      fromReview: true,
    })
  })

  it('starts from the beginning for any other decision, or none', () => {
    expect(runContinuation({ kind: 'retry', note: '' }, undefined)).toBeUndefined()
    expect(runContinuation(undefined, undefined)).toBeUndefined()
  })
})

describe('who the builder is told sent the work back', () => {
  it('is the checks for the feedback of the required checks', () => {
    expect(feedbackSource({ feedback: 'CI failed', fromChecks: true })).toBe('checks')
  })

  it("is never the checks for the coordinator's decision on a review", () => {
    expect(feedbackSource({ feedback: 'n', fromChecks: true, fromReview: true })).toBe('person')
  })

  it('is a person for a request for changes, or no continuation', () => {
    expect(feedbackSource({ feedback: 'rename it' })).toBe('person')
    expect(feedbackSource(undefined)).toBe('person')
  })
})

describe('pullRequestBody', () => {
  it('carries an entry only a published commit can show as something to confirm (#718)', () => {
    const plan = renderChangePlan({
      acceptance: [
        { id: 'A1', statement: 'it parses', evidence: 'a test' },
        { id: 'A2', statement: 'the quality gate passes', evidence: '', where: 'after_publish' },
      ],
      files: [],
      order: [],
      risks: [],
      proof: [],
      outOfScope: [],
    })
    const text = pullRequestBody({
      issueNumber: 1,
      sha: 'abc1234def',
      rows: [],
      agentSummary: 'x',
      review: {
        reviewer: 'codex',
        attempt: 1,
        outcome: { verdict: 'approve', summary: 'Fine.', findings: [] },
      },
      plan,
    })
    expect(text).toContain('To confirm after publishing')
    expect(text).toContain('- [ ] **A2**: the quality gate passes')
  })

  const body = () =>
    pullRequestBody({
      issueNumber: 114,
      sha: 'abc1234def',
      rows: [],
      agentSummary: 'Changed the run.',
      review: {
        reviewer: 'codex',
        attempt: 1,
        outcome: { verdict: 'approve', summary: 'Fine.', findings: [] },
      },
    })

  it('carries what the documentation lens still found as notes, and nothing when it found none', () => {
    const input = {
      issueNumber: 1,
      sha: 'abc1234def',
      rows: [],
      agentSummary: 'x',
      review: {
        reviewer: 'codex',
        attempt: 1,
        outcome: { verdict: 'approve' as const, summary: 'Fine.', findings: [] },
      },
    }
    const noted = pullRequestBody({
      ...input,
      lensNotes: [{ severity: 'major', file: 'AGENTS.md', issue: 'says npm' }],
    })
    expect(noted).toContain('documentation review')
    expect(noted).toContain('says npm')
    expect(pullRequestBody({ ...input, lensNotes: [] })).not.toContain('documentation review')
  })

  it('ends with the neutral signature', () => {
    expect(body().trimEnd().endsWith(FACTORY_SIGNATURE)).toBe(true)
  })

  it('names the issue without a keyword that makes GitHub close it on merge', () => {
    // Where the integration branch is the default one, a closing keyword closes the issue at integration,
    // before any release has shipped it; the factory closes it on release, naming the version.
    expect(body().startsWith('For #114.')).toBe(true)
    expect(body()).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b:?\s+#114\b/i)
  })

  it('shows the lines the change added and removed, and nothing for a task that was not measured', () => {
    const input = {
      issueNumber: 114,
      sha: 'abc1234def',
      rows: [],
      agentSummary: 'x',
      review: {
        reviewer: 'codex',
        attempt: 1,
        outcome: { verdict: 'approve' as const, summary: 'Fine.', findings: [] },
      },
    }
    const change = { added: 40, removed: 5, testAdded: 10, testRemoved: 0, files: 2 }

    expect(pullRequestBody({ ...input, change })).toContain(
      'Size of the change: +50 −5 lines in 2 files (10 added in tests).',
    )
    expect(pullRequestBody(input)).not.toContain('Size of the change')
    expect(pullRequestBody(input)).not.toContain('Risk:')
    expect(
      pullRequestBody({ ...input, risk: { sha: 's', level: 'high', reasons: ['a matches b'] } }),
    ).toContain('Risk: high\n- a matches b')
  })
})

describe('the files the checks wrote, named in the pull request', () => {
  it('names each file as inline code, never as a link', async () => {
    const { artifactLinks } = await import('./run-support')
    expect(artifactLinks([{ path: 'shots/home.png' }])).toEqual(['- ` shots/home.png `'])
  })

  it('writes no link or image for a hostile name', async () => {
    const { artifactLinks } = await import('./run-support')
    const lines = artifactLinks([
      { path: 'shots/a](https://evil.example)[b.png' },
      { path: 'shots/![x](https://t/p.png).png' },
      { path: 'a``b`.png' },
    ])
    expect(lines[0]).toBe('- ` shots/a](https://evil.example)[b.png `')
    expect(lines[1]).toBe('- ` shots/![x](https://t/p.png).png `')
    expect(lines[2]).toBe('- ``` a``b`.png ```')
  })

  it('links the code span to the file on the panel when its address is set', async () => {
    const { artifactLinks } = await import('./run-support')
    process.env.FACTORY_PANEL_URL = 'https://panel.example/ignored/path'
    try {
      expect(artifactLinks([{ id: 5, path: 'shots/a](https://evil.example)[b.png' }], 7)).toEqual([
        '- [` shots/a](https://evil.example)[b.png `](https://panel.example/api/panel/tasks/7/artifacts/5)',
      ])
    } finally {
      delete process.env.FACTORY_PANEL_URL
    }
  })

  it('writes no link when the address is not an http(s) one', async () => {
    const { artifactLinks } = await import('./run-support')
    process.env.FACTORY_PANEL_URL = 'javascript:alert(1)'
    try {
      expect(artifactLinks([{ id: 5, path: 'a.png' }], 7)).toEqual(['- ` a.png `'])
    } finally {
      delete process.env.FACTORY_PANEL_URL
    }
  })
})

describe('handoffComment', () => {
  const handoff: Facts = { stage: 'handoff', headSha: 'abc123', draft: true }
  const base = {
    taskId: 42,
    facts: handoff,
    headline: 'The factory could not get this approved',
    reason: 'the reviewer still asked for changes after 3 attempts',
    pullRequestUrl: 'https://github.com/o/r/pull/7',
    findings: [{ severity: 'blocker' as const, file: 'a.ts', issue: 'no test' }],
    summary: 'one finding',
  }
  const decisionsOf = (comment: string) =>
    HANDOFF_DECISIONS.filter((d) => comment.includes(`**${d.label}**`)).map((d) => d.event)

  afterEach(() => {
    delete process.env.FACTORY_PANEL_URL
  })

  it('names each decision as the panel does', () => {
    const t = en.taskActions
    expect(HANDOFF_DECISIONS.map((d) => d.label)).toEqual([
      t.approve,
      t.askChanges,
      t.mergeBase,
      t.retry,
      t.resolvedAnotherWay,
    ])
  })

  it('lists the decisions outcome() allows in handoff and none it refuses', () => {
    const comment = handoffComment(base)
    const allowed = HANDOFF_DECISIONS.filter(
      (d) => outcome(handoff, d.event).kind === 'action',
    ).map((d) => d.event)
    expect(allowed.length).toBeGreaterThan(0)
    expect(decisionsOf(comment)).toEqual(allowed)
    expect(comment).toContain('the reviewer still asked for changes after 3 attempts.')
    expect(comment).toContain('https://github.com/o/r/pull/7')
    expect(comment).toContain('`a.ts`: no test')
  })

  it('leaves out a decision the facts refuse', () => {
    // Integrated work: approval and a send-back are refused, and so is merging the base.
    const facts: Facts = { ...handoff, mergedSha: 'def456' }
    const comment = handoffComment({ ...base, facts })
    for (const d of HANDOFF_DECISIONS) {
      expect(comment.includes(`**${d.label}**`)).toBe(outcome(facts, d.event).kind === 'action')
    }
    expect(decisionsOf(comment)).not.toContain('request_changes')
    // Without a commit nothing can be approved.
    expect(decisionsOf(handoffComment({ ...base, facts: { stage: 'handoff' } }))).not.toContain(
      'approve',
    )
  })

  it('lists nothing for a stage that allows none of them', () => {
    const comment = handoffComment({ ...base, facts: { stage: 'build' } })
    expect(comment).not.toContain('What you can decide')
  })

  it('links the task in the panel when its address is configured', () => {
    process.env.FACTORY_PANEL_URL = 'https://panel.example/some/path'
    expect(handoffComment(base)).toContain('on task 42: https://panel.example/tasks/42')
  })

  it('names the task without an address when the panel has none or an invalid one', () => {
    process.env.FACTORY_PANEL_URL = 'javascript:alert(1)'
    const comment = handoffComment(base)
    expect(comment).toContain('in the panel, on task 42')
    expect(comment).not.toContain('javascript')
  })

  it('names the evaluation to run before merging a change to the agent configuration', () => {
    const held = heldFor(['src/server/agents/prompts/builder.ts'], [])!
    expect(held.cause).toBe('agent_configuration')
    const comment = handoffComment({ ...base, headline: held.headline, reason: held.reason })
    expect(comment).toContain('run `pnpm evals:check` against the recorded baseline')
    expect(comment).toContain('then merge the pull request yourself')
    expect(decisionsOf(comment)).toEqual(
      HANDOFF_DECISIONS.filter((d) => outcome(handoff, d.event).kind === 'action').map(
        (d) => d.event,
      ),
    )
  })

  it('makes what an agent wrote inert on a public issue by an untrusted author', () => {
    process.env.FACTORY_PANEL_URL = 'https://panel.example'
    const comment = handoffComment({
      ...base,
      reason: 'the builder said: see [x](https://evil.example) @someone <img src=x>',
      findings: [],
      summary: '![p](https://evil.example/p.png) #12',
      untrusted: true,
    })
    expect(comment).not.toContain('https://evil.example')
    expect(comment).not.toContain('<img')
    expect(comment).not.toContain('@someone')
    expect(comment).not.toContain('](')
    // The factory's own lines stay as they are.
    expect(comment).toContain('https://panel.example/tasks/42')
    expect(comment).toContain('**Approve this commit**')
    // A trusted one is left as written.
    expect(handoffComment({ ...base, reason: '@someone', untrusted: false })).toContain('@someone')
  })
})

describe('how a review is named and recorded', () => {
  it('calls a review independent only when another agent than the builder did it', () => {
    expect(reviewLabel('codex', 'claude-code')).toBe(
      'Independent review by codex (the builder was claude-code)',
    )
    expect(reviewLabel('claude-code', 'claude-code')).toBe(
      "Review by claude-code, the builder's own agent in a fresh session",
    )
  })

  it('records the verdict, the tests the reviewer ran and its findings for GitHub', () => {
    const body = reviewRecord({
      reviewer: 'codex',
      builder: 'claude-code',
      attempt: 2,
      outcome: {
        verdict: 'approve',
        summary: 'Does what the issue asks.',
        findings: [{ severity: 'minor', file: 'src/a.ts', issue: 'name the constant' }],
        tests: [{ command: 'pnpm test src/a.test.ts', result: 'passed' }],
      },
    })

    expect(body).toContain(
      'Independent review by codex (the builder was claude-code), attempt 2: approve. Does what the issue asks.',
    )
    expect(body).toContain('- `pnpm test src/a.test.ts`: passed')
    expect(body).toContain('- **minor** `src/a.ts`: name the constant')
    expect(body).toContain(FACTORY_SIGNATURE)
  })

  it('says so when the reviewer listed no test it ran', () => {
    const body = reviewRecord({
      reviewer: 'claude-code',
      attempt: 1,
      outcome: { verdict: 'approve', summary: 'ok', findings: [] },
    })

    expect(body).toContain('The reviewer listed no test it ran.')
  })
})
