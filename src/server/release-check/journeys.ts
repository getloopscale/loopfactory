/**
 * The journeys of a release check round: what an end user does with the factory, each with the oracle
 * written before it runs. Closed: a feature the owner can see adds or changes an entry here, and a change to an
 * oracle is read by a person. A journey says what the user does and sees, never how the code does it.
 */
export type Journey = {
  /** Stable, in lower case with dashes: a finding's signature and the board's row are made from it. */
  key: string
  title: string
  /** The oracle applies only once the agent found or prepared eligible work. */
  requiresTask?: boolean
  /** Try each permitted repository when its checks fail deliberately. */
  requiresUsableRepository?: boolean
  /** What the user does, in order, through the panel or GitHub. */
  steps: string[]
  /** What the user must see for the journey to pass. */
  oracle: string
}

/** The complete statements and optional log labels accepted as proof during repository setup. */
export const DELIBERATE_FAILURES = [
  'release check intentionally fails',
  'this test deliberately fails',
  'This test intentionally fails',
  'This test fails by design',
  'This test fails on purpose',
  'This test fails intentionally',
  'This test fails deliberately',
  'This is a deliberate failure',
  'Deliberate failure',
  'This failure is intentional',
  'This test is meant to fail',
  'This is an intentional failure',
  'This test was designed to fail',
  'It was a deliberate failure',
  'This check was an intentional failure',
  'The failure was intentional',
  'The test has been deliberately failing',
  'This fixture was configured to fail',
  'This is a deliberately failing test',
  'This test failed intentionally',
  'This test is intended to fail',
  'Test fails on purpose',
  'Intentional failure',
  'This check is intentionally failing',
  'This test is designed to fail',
  'This failure is deliberate',
] as const

export const PROOF_PREFIXES = [
  'Error:',
  'AssertionError:',
  'RuntimeError:',
  'TypeError:',
  'ValueError:',
  'FAIL:',
  'FAILED:',
  'Failure:',
  'FAILED: AssertionError:',
  'npm ERR!',
  'npm ERR!:',
  'npm error',
  'npm error:',
  'npm ERR! Error:',
  'npm error Error:',
] as const

export const NO_ACCESS_BADGES = ['App has no access', 'O App não tem acesso'] as const
export const NOT_LISTED = 'Not listed in Repositories'

export const JOURNEYS: readonly Journey[] = [
  {
    key: 'enable-a-repository',
    title: 'Enable a repository',
    requiresUsableRepository: true,
    steps: [
      'Sign in to the panel as the owner.',
      'Open Repositories and pick a test repository the App is installed on.',
      'Enable it, select “Set this up for me” for checks, choose “Use this”, save settings, then select “Prove these checks” and wait for the proof to finish.',
      'Record the proof result and inspect repository health. Confirm the repository is enabled and verify all three branches on GitHub.',
    ],
    oracle:
      'The repository is listed as enabled, its health page shows no item the owner must fix, and its three branches exist on GitHub.',
  },
  {
    key: 'issue-to-pull-request',
    title: 'Label an issue and get a pull request',
    requiresUsableRepository: true,
    steps: [
      'In Repositories, choose an enabled test repository. Always select “Run all checks without saving” and wait for fresh results on the current integration head. Record the commit and every result. Never change checks or tests, use a saved proof or accept a missing result. Repeat this step on each alternative.',
      'Only after all checks pass on that commit, open an issue on that repository that asks for a small, clear change.',
      'Add the `factory` label.',
      'Follow the task on the board until it stops moving.',
    ],
    oracle:
      'A card appears on the board within two minutes of the label, moves through its stages without a person, and ends as delivered with a pull request merged into the integration branch whose diff does what the issue asked.',
  },
  {
    key: 'answer-a-question',
    title: 'Answer a question the builder asked',
    steps: [
      'Open an issue that leaves out one decision the change needs, and label it `factory`.',
      'Wait for the question on the issue and in the inbox.',
      'Answer it on the issue.',
    ],
    oracle:
      'The question names the missing decision, the inbox shows the task as waiting for the owner, and after the answer the task runs again and delivers a change that follows the answer.',
  },
  {
    key: 'send-work-back',
    requiresTask: true,
    title: 'Send work back with a note',
    // Integrated work cannot be sent back, and staging may hold no other, so the journey makes its own.
    steps: [
      'Open the Cockpit and pick a task on a test repository that offers to ask for changes: one handed over to the owner, or one that failed after it pushed work. When there is none, open an issue on a test repository that the factory cannot deliver as written (it asks for a change that keeps a check red), label it `factory`, and follow it until it needs the owner.',
      'Ask for changes on that task with a note that names one concrete change that lets its checks pass.',
      'Follow the task until it stops moving.',
    ],
    oracle:
      'The task offers to ask for changes, leaves the column it waited in, runs again with the note, and its branch, and its pull request when it has one, gains a commit that makes the change the note asked for.',
  },
  {
    key: 'approve-handed-over-work',
    requiresTask: true,
    title: 'Approve work that was handed over',
    // Staging may hold no handed-over task, so the journey makes its own when the inbox has none.
    steps: [
      'Open the inbox and look for a task from a test repository handed over to the owner with a pushed commit still awaiting approval. If you find one, select it and skip to step 4. If there is no eligible task, continue to step 2. An empty inbox is normal. Do not stop or report a finding based on the empty inbox alone.',
      'Only if you found no such task, open Engineering and choose “New job” on an enabled test repository. Ask for a small wording change such as a welcome sentence in the README. Select “Require owner approval before merging” to apply the needs-approval label, enable “Start now” and select “Create job”.',
      'For the new issue, follow its task on the board, then return to the inbox and select that task once it is handed over with a pushed commit awaiting approval. If you cannot start the task or it never reaches that state within the wait limit, stop and report the steps you took to start it with a screenshot showing what prevented preparation. Include the issue number and last visible state when available. If the board shows the task handed over but it is missing from the inbox, capture both views for the same issue.',
      'Read why it was handed over and what it changes, and check that its commit is pushed and its checks pass before approving.',
      'Approve it from the panel.',
    ],
    oracle:
      'The inbox item says in plain words why the task waits and what approving does, and after the approval the pull request is merged and the item leaves the inbox.',
  },
  {
    key: 'release',
    requiresTask: true,
    title: 'Release what was delivered',
    steps: [
      'On the Engineering board, select “All” for the all-time view and look in “Awaiting release” for a delivered task that offers a release request on a test repository. If you find one, open it and skip the next step.',
      'If no such task is available, return to Engineering and choose “New job” to open an issue on an enabled test repository with manual releases. Ask for a small, clear change, such as adding a short usage example to the README. With “Start now” enabled, select “Create job” so the panel labels the issue `factory`. Follow that task until it is delivered, appears in “Awaiting release” and offers a release request, then open it.',
      'Ask for a release from the panel.',
      'Follow it until the task is released.',
    ],
    oracle:
      'The repository gets a new version tag on its release branch, the task is shown as released with that version, and its issue is closed with a comment naming the version.',
  },
  {
    key: 'read-a-failure',
    title: 'Read why a task failed',
    steps: [
      'Open an issue the factory cannot deliver (it asks for a change that keeps a check red), and label it `factory`.',
      'Wait until the task needs the owner.',
      'Open the task and read what the panel says.',
    ],
    oracle:
      'The panel says which check failed and shows what it printed, the task is in the inbox with a next step the owner can take, and nothing was merged.',
  },
] as const
