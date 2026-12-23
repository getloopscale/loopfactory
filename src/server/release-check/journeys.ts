/**
 * The journeys of a release check round: what an end user does with the factory, each with the oracle
 * written before it runs. Closed: a feature the owner can see adds or changes an entry here, and a change to an
 * oracle is read by a person. A journey says what the user does and sees, never how the code does it.
 */
export type Journey = {
  /** Stable, in lower case with dashes: a finding's signature and the board's row are made from it. */
  key: string
  title: string
  /** What the user does, in order, through the panel or GitHub. */
  steps: string[]
  /** What the user must see for the journey to pass. */
  oracle: string
}

export const JOURNEYS: readonly Journey[] = [
  {
    key: 'enable-a-repository',
    title: 'Enable a repository',
    steps: [
      'Sign in to the panel as the owner.',
      'Open Repositories and pick a test repository the App is installed on.',
      'Enable it and save its settings with the checks it proposes.',
    ],
    oracle:
      'The repository is listed as enabled, its health page shows no item the owner must fix, and its three branches exist on GitHub.',
  },
  {
    key: 'issue-to-pull-request',
    title: 'Label an issue and get a pull request',
    steps: [
      'Open an issue on the test repository that asks for a small, clear change.',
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
    title: 'Send work back with a note',
    // Integrated work cannot be sent back, and staging may hold no other, so the journey makes its own.
    steps: [
      'Open the Cockpit and pick a task that offers to ask for changes: one handed over to the owner, or one that failed after it pushed work. When there is none, open an issue on a test repository that the factory cannot deliver as written (it asks for a change that keeps a check red), label it `factory`, and follow it until it needs the owner.',
      'Ask for changes on that task with a note that names one concrete change that lets its checks pass.',
      'Follow the task until it stops moving.',
    ],
    oracle:
      'The task offers to ask for changes, leaves the column it waited in, runs again with the note, and its branch, and its pull request when it has one, gains a commit that makes the change the note asked for.',
  },
  {
    key: 'approve-handed-over-work',
    title: 'Approve work that was handed over',
    // Staging may hold no handed-over task, so the journey makes its own when the inbox has none.
    steps: [
      'Open the inbox and pick a task handed over to the owner that has a pushed commit to approve. When there is none, open an issue on a test repository that asks for a small change the factory hands over instead of merging (its checks pass, but the change needs a person to decide, such as one the review cannot settle on its own), label it `factory`, and follow it until it waits in the inbox as handed over with a pushed commit.',
      'Read why it was handed over and what it changes, and check that its commit is pushed and its checks pass before approving.',
      'Approve it from the panel.',
    ],
    oracle:
      'The inbox item says in plain words why the task waits and what approving does, and after the approval the pull request is merged and the item leaves the inbox.',
  },
  {
    key: 'release',
    title: 'Release what was delivered',
    steps: [
      'In Engineering, select All and look in Awaiting release for a delivered task from a test repository. Open it if you find one. When there is none, use New job to request a small, clear change in an enabled test repository, preferably one with manual releases. Select Start now, create the job and follow the task until it is integrated and appears in Awaiting release, then open it.',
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
