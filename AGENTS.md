# loopfactory

Software factory that turns GitHub issues into verified pull requests.

Context for coding agents working **on this repository**: Cursor, Copilot, Claude Code and
LoopZero itself all read this file. It sits at the root and is discovered from any subdirectory, so
it is the right place for what someone needs to know before changing code here.

> **Not the same file as `.loopzero/LOOPZERO.md`.** This one describes the codebase, for agents that
> write it. That one describes your product, for the agent that talks to your users. Two audiences,
> two files. See the table at the bottom.

## Commands

| What                 | Command                                                |
| -------------------- | ------------------------------------------------------ |
| Run in development   | `pnpm dev`                                             |
| Publish a change     | `pnpm deploy:local` (build, back up, migrate, restart) |
| Build for production | `pnpm build`                                           |
| Serve the build      | `pnpm start`                                           |
| Tests (unit)         | `pnpm test`                                            |
| Tests (Postgres)     | `pnpm test:integration`                                |
| Tests (LoopTrace)    | `pnpm test:looptrace`                                  |
| Types                | `pnpm typecheck`                                       |
| Lint / format        | `pnpm lint` · `pnpm format:check`                      |

The integration suite needs Postgres (`docker compose up -d`) and `DATABASE_URL` exported; it fails
without it on purpose. It never touches that database: a setup file points the suites at
`<name>_test` on the same server, creating it when missing, because they truncate their tables and
the real one holds the factory's tasks.

`pnpm test:looptrace` runs the configuration watch against a real LoopTrace: the image pinned in
`src/test/real-looptrace.ts`, started with Docker on the host network against the same Postgres. It needs
Docker and `DATABASE_URL`, fails without either, and takes about two minutes, most of it waiting on
LoopTrace's monitor daemon. Move the pinned digest when the production LoopTrace moves.

Run `typecheck` and `test` before proposing a change is finished. `format:check` runs in the same
suite, so a formatting slip fails the build rather than surfacing in review.

## Layout

```
src/app/            frontend — the only half that reaches a browser
src/server/         backend — never leaves the machine
  agents/           the assistants that run in the server process (`chat`, a guide for each panel page, `assist`,
                    `assist-setup`, each with a `-codex` twin except the last two), their tools, prompts and hooks
  code/             Code Mode: a session's workspace, its event log and its turns
  panel/            what the panel shows and does: queries, actions, owner session, event stream
  crons/            defineCron files (`poll-answers`, `watch-main`, `watch-promotions`, `publish-changesets`, `integrate-after-ci`, `supervise`, `measure`,
                    `catch-up`, `retry-due`, `knowledge-sync`, `knowledge-curator`, `prune-transcripts`, `prune-ingress`, `coordinate`, `schedule`, `improve`, `release-check`, `conversation-recover`, `push-attention`, `self-improve`, `trust-validators`, `trust-conversations`, `code-idle`, `self-deploy`)
  metrics/          the factory's own indicators, their daily points and control bands (`config.ts`)
  push/             Web Push to the owner's devices: new inbox items (`notify.ts`, pure), the only network call (`send.ts`), the pass
  knowledge/        the owner's knowledge repository: mirror, sync, the slice each agent gets, notes
  db/               Postgres config, pool, Drizzle schema, health probe
  ingest/           GitHub delivery: decide, record (ingress + task), signed webhook handler
  coordinator/      the factory's exceptions: facts, recognition, one decision, applying it
  improver/         the daily search for small maintenance work in each enabled repository (`improve` cron)
  scoring/          the scorers that judge a sample of finished agent passes, and the proposal their failures lead to
  scheduler/        the order of the queued runs and the readiness of newly queued issues
  release-check/          a round of use of each release on staging: its journeys, its findings, what becomes an issue
  factory/          one task end to end: sandbox, agent, push, stage history; the repository doctor
  github/           GitHub App auth (repository-scoped tokens) and issue reads
  jobs/             defineJob files; `run-task` runs a task, `resume-task` continues one whose question was answered,
                    `merge-task` opens and integrates the pull request of approved work, `conversation` delivers the
                    owner's messages to a stopped task's agent, `plan-run` splits a goal into issues,
                    `review-pull-request` reviews a pull request the factory did not open, `prove-checks` proves
                    proposed checks, `evaluate-change` judges held configuration, `release-check-round` runs a release check round on staging,
                    `send-conversation` sends one finished conversation to the trust layer
  line/             a stopped line: the decision over a red promotion and the `line_incident` reads and writes
  work-source/      what the factory asks of a tracker that is not GitHub (`contract.ts`), and which one a task uses
  trust/            the LoopScale trust layer as a console customer: `TRUST_ROUTES` (`contract.ts`) and its one client,
                    and the inline guard over every published text (`guard.ts`)
  linear/           Linear as a work source: signed webhook, GraphQL client, a rate-limit gate of its own
  evals/            the evaluation suite: cases from delivered tasks, `run-case.ts`, the comparison with the baseline
  routes/           file-based HTTP
src/shared/         contracts both sides import (`panel.ts` is what the panel API returns)
src/test/           helpers the suites share: the test database, a fake GitHub, a local sandbox backend
.loopzero/           agent context read at runtime (no rebuild)
```

The paths are declared in `loopzero.config.ts`. Move them there if you move them at all: the framework
reads that file, not a convention.

## Conventions

- **An agent is a file.** `src/server/agents/chat.ts` is served at `POST /api/agents/chat`. Adding
  a second agent means adding a second file, not registering anything.
- **Sub-folders under `agents/` are semantic, not routes.** `tools/`, `skills/`, `prompts/` and
  `hooks/` are skipped by the route scanner, so `tools/weather.ts` never becomes an endpoint.
- **LoopZero first.** Before adding a library or a mechanism, check what `loopzero` already ships.
  A gap becomes an issue on `getloopscale/loopzero`, and a workaround cites it.
- **One Postgres pool, owned by LoopZero.** Get it from `getPool()`, which goes through
  `getStorageManager().usePostgres`. Never `new pg.Pool` in application code: the manager drains
  it on shutdown and keeps the process alive when Postgres drops an idle connection.
- **A migration comes from `pnpm db:generate`.** Its SQL, snapshot and entry in
  `drizzle/meta/_journal.json` are what `drizzle-kit generate` writes; never write a journal `when` by
  hand. Drizzle applies only an entry later than the newest one the database recorded, so a round
  future number skips every migration generated before it (#1841). `journalProblems` in
  `src/server/db/migration-check.ts` fails the tests on such an entry.
- **Jobs are LoopZero jobs.** Queue work with `ctx.queue` (`enqueueInTransaction` when it must commit
  with a row), never a queue of our own. List each job in `types/jobs.d.ts`.
- **Sandboxes are LoopZero `SandboxBackend`s.** An agent runs only in a sandbox built from an
  explicit domain allowlist (`createIsolatedSandbox`). Credentials are attached by the firewall and
  never written to a command, a file or an env var inside the sandbox. The GitHub credential is on the firewall
  only for the factory's own clone, fetch and push (`GithubGate` and `dropGithubCredential` in
  `factory/credential-renewal.ts`), never during an agent pass or a round of checks, and a token carries
  `workflows` only for a push whose commits touch `.github/workflows`. A Go repository's private modules
  (`github.com/<owner>/*`) are downloaded during the clone, with a `contents: read` token for their repositories on
  the firewall, and `GOPRIVATE` is written to the sandbox's go env, so a check or an agent builds from the module
  cache with no credential (`factory/go-modules.ts`). The repositories that token may read come from the go.mod files
  of the integration branch's commit, never from a branch an agent wrote. Text that came from an issue
  reaches git by file, never through a shell.
- **A run waits in the queue for the sandbox provider, never fails for it.** Before its first stage a run waits
  while the account has `maxSandboxes` up (`untilSlotFree` in `factory/sandbox-slot.ts`). A refusal for credit or
  spending (`SANDBOX_PROVIDER_BLOCKED` in `shared/panel.ts`) pauses every run's sandbox for `PROVIDER_PAUSE_MS`
  (`factory/provider-pause.ts` decides, `provider-pause-store.ts` keeps it in `setting`): `run-task` and
  `resume-task` queue their job again for after it, one run probes the provider once it ends, and a sandbox that
  starts ends it. The supervisor reports a repository whose queued runs nobody starts (`factory/queue-stall.ts`).
- **An agent the factory chose by itself never stops a task for its quota.** The default planner (`automaticPlanner`)
  and an automatic reviewer that run out of quota hand their pass to the builder, or to the next reviewer, and the
  stage records why (`plannerReason`, `reviewerReason`). An agent the owner chose, and the builder, still stop as a
  quota wait until the reset (`QuotaStop` in `factory/run.ts`).
- **A job delivered again fails only the work its own delivery still holds.** A job of one attempt that comes back
  (`redelivered` in `factory/job-redelivery.ts`) knows only its task or session, so the work records the job that
  took it: `task.run_job_id` with `run_job_ended_at` (`whileHoldingRun`), `code_session.turn_job_id` (`claimTurn`) and
  `agent_message.claimed_by_job` (`claimNext`). The handler reads its own job with `deliveredJob`
  (`factory/job-holder.ts`), since LoopZero gives it only `attempt`, and `heldByAnother` decides; work with no recorded
  job, or a job that could not be told apart, is failed as stopped. A new job that fails stopped work records its
  holder the same way.
- **GitHub tokens are repository-scoped.** The App is installed on every repository of the account,
  so `installationToken(repo)` is the only way to get one, and it always names the repository.
- **Every call to the GitHub API goes through `gated` (`github/rate-limit.ts`).** It counts the call for the
  cron pass it is made in, records the `x-ratelimit-*` budget GitHub reports, and throws `RateLimited` with the
  reset time for a refusal for the limit. A cron that calls GitHub wraps its handler in `githubPass`, which logs
  `github_requests` per pass; one that only polls passes `waitsForLimit` and skips its passes while the
  installation's budget is under its reserve. A read that many tasks of one pass share goes through `passReads`.
- **`src/server/jobs/` holds only jobs.** `loopzero build` treats every file there as one and fails the
  build on a helper. Shared helpers live in `factory/`.
- **A delivery is taken, routed or ignored, and `decideIngress` is the only place that says which.** An
  `issues` delivery that is labelled `factory`, or opened with the label, is taken and becomes a task. A
  comment (`issue_comment`, `pull_request_review_comment`), a submitted `pull_request_review`, a completed
  `check_suite` or `check_run`, and an issue that is closed, reopened or loses the `factory` label are
  routed: `ingress.outcome` is `routed`, the code names the intent, and `recordDelivery` creates no task and
  queues no job for it. An issue that is closed or loses the label cancels its task when `outcome()` says
  `cancel` (`ingest/withdraw.ts`, in the same transaction): the `cancelled` stage event names why, and the
  task's queued jobs that no worker ever took are deleted. A run records its stages with `enterRunStage`
  (`factory/stages.ts`), which asks `transitions.ts` (`run_step`) and throws `TaskCancelled` for a cancelled task, so
  the run stops at its next stage, records nothing more and does not fail it. An issue that receives the label again starts its cancelled, failed or handed-over task over when `outcome()` says `start_over` (`ingest/restart.ts`, in the same transaction, with a job key of its own). Nothing acts on the other routed deliveries yet. A new event is a new entry in `ROUTES` with a
  Zod schema that produces its intent, and the setup report reads `ROUTED_EVENTS` to say which events the
  App does not subscribe to. Any other event or action keeps the code it always had. A delivery whose GitHub read
  is refused for the rate limit is never a 500: `recordDelivery` rolls its work back and records it as `ignored` with
  the code `issue_read_deferred`, and the `catch-up` cron applies it again from its payload (`replayDeferred` in
  `ingest/deferred.ts`) once the budget is back; only a row still deferred is applied again (#1926).
- **`poll-answers` reads one listing of comments per repository, not one per question.** `commentsByIssue` in
  `factory/waiting.ts` lists the repository's issue comments since the oldest due question
  (`listRepositoryIssueComments`) and matches them by issue number; a Linear question, or a listing past its pages,
  is read one by one. A question older than `OLD_QUESTION_MS` is read only on the pass at the top of the hour (#1926).
- **A labelled issue is not permission.** The App is installed on every repository of the account, so ingestion
  turns an issue into a task only in a repository the owner enabled in the panel (`repository.enabled`).
  Listing what the App reaches is the one place a token is not limited to a repository, and it can only read
  metadata.
- **An agent that runs in the server process may call only the tools it declares.** The SDK gives every agent
  a shell and file access of its own, and the assistants run where the factory's credentials are, so each one
  carries `.hooks(onlyTools([...]))`. A new agent without it is a shell on the host.
- **Every agent reads the knowledge base, the same way.** An assistant is built only by `buildAssistant`,
  which gives it `knowledge_search` and `knowledge_read`; a file that starts a sandbox opens a
  `KnowledgeFeed` on it, which copies the project's slice to `/tmp/knowledge` and replaces it when the base
  moves. Only the `knowledge-sync` cron fetches or pushes, and only to `factory-memory`, never to the
  owner's branch. One exception: the review of a pull request the factory did not open (`factory/external-review.ts`) reads a stranger's
  diff and its answer is a public comment, so it gets no knowledge (no feed, no tool), and `plain()` makes what it
  posts inert text, with no image, link, autolink or HTML. The same holds for a task's run on an issue whose author is not `OWNER`,
  `MEMBER` or `COLLABORATOR` in a public repository (`publicUntrusted` in `factory/issue-trust.ts`, asked by
  `knowledgeAllowed`): it opens no feed, at the start or at a renewal, and
  neither does a conversation or a terminal on the task's kept session. A builder's question goes on the issue
  through `plain()` (`questionComment`). An assistant that answers in one round (`oneShotAssistant`: the readiness judge,
  the acceptance drafter, the unblocker, the scope drafter, the security judge, the curator) has no tool round, since
  the SDK turns tools off in the last round, so it states `knowledge: false` in its spec, gets neither the tools nor
  the note, and its prompt promises neither; `oneShotAssistant` refuses a spec that does not (#910).
  A task records the hash of the title and body it was labelled with (`task.issue_text_hash`); a run that finds them
  changed on an issue whose author cannot write hands it to the owner (`cause: issue_changed`) before any sandbox.
  An issue the factory's own App opened (GitHub calls it a `CONTRIBUTOR`) is trusted like a member's, told by the
  author's user id against `GITHUB_APP_BOT_USER_ID` (`byFactory` in `issue-trust.ts`), never by the login. A writer
  of a task's issue body (`applyAcceptance`, the coordinator's `scope` and `Blocked by` edits) records the text it
  left with `recordFactoryEdit`, only over the hash of the text it started from, so its edit is not the author's.
- **The curator groups notes and never writes.** `knowledge-curator` (`FACTORY_KNOWLEDGE_CURATOR_MODE`: `off`,
  `trial` by default, `auto`) asks an assistant built by `buildAssistant` (`knowledge/curator-agent.ts`) to group a
  project's notes; `curator-answer.ts` parses a closed set (`merge`, `promote`, `keep`) and an answer that does not
  parse is an `error` decision that changes nothing. Every decision is a `knowledge_curation` row, one per group and
  mode. In `auto`, `knowledge-sync` applies a `pending` merge as one fast-forward commit on `factory-memory` (the
  merged note keeps every source, the replaced files are removed with the index regenerated) and opens one pull
  request on the owner's branch for a `promote` of notes from three tasks. Nothing in the curator merges it, and a group whose pull request was closed unmerged is never proposed again.
- **The knowledge repository is never a project.** Its rules change only through a pull request the owner
  merges, so `saveRepository` refuses to enable it and `saveKnowledge` refuses a repository that is enabled.
- **The knowledge base is an Open Knowledge Format 0.2 bundle.** `knowledge/okf.ts` holds the specification and
  nothing of the factory; `knowledge/format.ts` is the factory's layout on top of it. What the factory writes
  conforms (a test checks every file it writes), and what it reads may not: never refuse a bundle for missing
  front matter, an unknown type or a broken link (§11 of the specification).
- **The doctor never calls fine what it did not read.** `factory/doctor.ts` decides over facts and reads
  nothing; `factory/doctor-facts.ts` reads and decides nothing. A read that fails is a fact that was not
  read, and its item is `unknown` with what was tried. A new diagnosis is a new item function and a new
  fact, listed in `DOCTOR_ITEMS`. The doctor asks GitHub only for what the App's permissions allow, and
  `repairRepository` does only what the App can do (create a branch, create the label).
- **A run reads its repository's overlay with its settings.** `loadRepoConfig` carries the active `overlay` revision
  of `configuration_revision` (`factory/overlay.ts`, typed in `shared/overlay.ts`) as `RepoConfig.overlay`. Its
  instructions are appended after the owner's for each role, its skills are turned on besides those already on, and
  its run limit can only lower the repository's (`resolveTimeouts`). Checks and fixes are never in it: they stay the
  owner's. A task's run, a conversation and an evaluation case (`EvalDeps.overlay`) apply it with the same helpers.
  Every change to it is an `overlay_adjustment` row (#1729: proposer, change, reason, evidence, mode, state):
  `factory/overlay-adjustment.ts` decides and `overlay-adjustment-store.ts` writes the row and the overlay revision in
  one transaction. Removing or replacing a check, any change to a fix, loosening a gate (raising a limit), turning off
  a review (any instruction or skill for the reviewer, merger, security or lens role) and widening egress beyond the
  approved recipe are refused whoever proposed them, with the reason; a person
  still changes those by hand in the repository settings. Only `auto` applies by itself, never on the factory's own
  repository, where an adjustment stays `proposed` until the owner applies it after `pnpm evals:check`. An applied one
  is measured by the `measure` cron (#1730, `overlay-adjustment-measure.ts` decides, `measureAdjustments` writes): once
  its window ends, the repository's tasks after it against those before it on released without a person, sent back,
  checks red and cost per task. It ends `kept`, or `undone` with the overlay put back to the one before it, and the
  reason on the row (`measure_reason`); with too few tasks it stays `applied` and the row says why. The repository
  page shows the overlay and every adjustment with its state, reason and measure (#1731); the owner undoes an
  applied or kept one there (`panel/overlay-adjustments.ts`), which asks `adjustmentOutcome` in `transitions.ts`
  and puts the overlay back as the measure does (`undoAdjustment`).
- **Only a proof stores a check as proven.** `proveChecks` in `factory/prove-checks.ts` runs proposed checks
  on the head of the integration branch, all in one sandbox that it always stops, and the `prove-checks` job
  saves only the ones that passed, with the commit (`repository.checks_proven_sha`, `checks_proven`). A check
  cut at its limit is `too_slow`, never `failed`. The settings form saves what the owner types and answers
  with `unprovenChecks`. No agent runs in that sandbox, which is why it opens no knowledge feed.
- **A block of a page is a `Surface`, and the theme is the panel's own.** `src/app/components/ui/Surface.tsx` holds the one look
  every page has (`PageHeader`, `Surface`, `Rows`, `Row`, `Stats`, `TABLE`); a new page is built from it. A state colours a
  dot, a tile or an icon and never a word. The theme is `src/app/theme.ts`, the LoopScale brand, and
  `loopzero.config.ts` sets `ui: false` because LoopZero's automatic provider knows only the built-in themes: the layout mounts
  `ThemeProvider` and imports the styles itself.
- **Every text box in the panel has an `<Assist>`.** The premise is that the owner never has to be a programmer.
- **Panel routes are owner-only.** `.policy(ownerOnly)` on everything under `/api/panel` but the login;
  `.policy('public')` is for the webhook and the probes. The panel never goes through the tunnel.
- **A machine reaches the panel with a key of its scope, never a shared token (#1756).** The owner signs in only with
  an account; `FACTORY_PANEL_TOKEN` is not read, and an owner cookie that names no account is nobody. A machine key
  (`panel/machine-keys.ts`) is `lfk_` and 32 random bytes, stored only as its sha256 in `machine_key`, shown once by the
  `POST /api/panel/machine-keys` that created it, and expires in at most 90 days. It is read only from
  `Authorization: Bearer` on `/api/panel`, `/api/requests` and `/api/agents` (`panel/machine-key-auth.ts`, asked by `context.ts`): a key
  that is unknown, revoked or expired throws a 401, a key inside its scope is the owner for that request with the actor
  `key:<name>`, and one outside it is a subject every policy refuses with 403 naming the scope it lacks. The scopes
  are a closed list of methods and paths (`SCOPE_RULES`); a new route a machine needs is a new rule there. No scope
  reaches the keys themselves (`ownerSession`) or a sign-in, and `redactSecrets` removes any `lfk_` value.
- **A release that changes how the gate or the release check reach staging keeps the old way for one release (#1786).**
  The self-deploy gate and the release check run the code of the release production runs, not of the release under
  check, so the panel of release N must accept what they send in release N-1. `self-deploy/staging-sign-in.test.ts`
  holds the panel to `RELEASED`, those requests written out by hand. Change it only in a release after the one that
  starts sending the new form, once production runs it; that later release removes the old form from the panel.
- **Approved work is merged by a job of its own.** When the review approves, `Run.approved` keeps the handover
  of work the factory never integrates (`heldFor`) and the settling of a closed pull request (`reopenedOrEmpty`),
  then enters `merge` and queues `merge-task` in one transaction (`enterMerge` in `factory/merge-task.ts`). The
  stage's detail holds everything the pull request and the delivery need, so the job needs no sandbox. The job
  asks `transitions.ts` (`merge_due`) and does nothing for a task that left `merge` or a commit other than the one
  waiting; it enters `pr`, opens the pull request, integrates it (`integrate` in `factory/integration.ts`) and
  delivers it or leaves it waiting for CI, as below. A failure is `failed` at `merge` or `pr`, like a run's.
- **Three branches, the same in every repository.** `workspace` integrates: the factory merges its own pull
  request there, pinned to the verified commit, once the checks pass and the review approves. When the
  integration branch requires status checks, the factory merges nothing itself: it turns on auto-merge pinned
  to the verified commit (`task.awaiting_ci_sha`), and the `integrate-after-ci` cron finishes the integration
  after GitHub merges, or sends the work back when a required check fails. A required check that fails on the head of
  the integration branch too is the base's, not the task's (`decideWaitingIntegration` in `factory/ci-wait.ts`), and
  one the head of the integration branch has no run of yet is nobody's until it has, for up to `CI_SILENCE_MS` (a check already blamed on the base that gets no run there for `BLAMED_SILENCE_MS` goes to a person): the
  task keeps waiting, the checks blamed on the base are kept on its `done` event (`baseBlame`, for the verified commit),
  and once the base passes all of them the task runs again only to merge the base (`mergeFixedBase`, the job's
  `mergeBase`): `Run.mergeBase` merges the head of the integration branch into the work branch itself, with no agent,
  and pushes it, so the checks run again on a commit that is verified and reviewed. A conflict goes to the merge agent (below); a branch that
  already holds that head fails the run for a person. The base is read only when a required check failed.
  When GitHub refuses auto-merge because
  the pull request is already clean (its checks passed first), the factory merges it at once, pinned to the
  same commit, as if no check were required (`autoMergeOrMergeable` in `github/pulls.ts`). A pull request that is
  still the draft a handoff left is marked ready for review first, with its title restored (`titleToRestore`), on
  either path. Nothing else may merge there, with one
  exception: after a changesets release, `publish-changesets` merges the repository's back-merge, the open pull
  request from the release branch into the integration branch of the same repository (never a fork), with a
  merge commit pinned to its head once the checks the integration branch requires are green, or at once when it
  requires none, since its commits are the release (`pickBackMerge` in `factory/changesets.ts`); a back-merge that conflicts is a `back_merge` finding on the health page until the
  conflict is gone, and is never merged. `develop` is
  the pre-release: it advances to each integration, which gets a pre-release tag. When `develop` takes changes
  only through a pull request, the factory opens its promotion from the integration branch and turns on
  auto-merge pinned to the head it saw (`pinPromotion` in `factory/promotion-merge.ts`), only on a pull request
  from the integration branch of the same repository into `develop` (`isFactoryPromotion`: never a fork, never
  another head); a clean one is merged at once with a merge commit pinned to the same head. An open promotion that nothing waits on, in a repository whose integrated work waits for a release, is pinned the same way by the `integrate-after-ci` cron (`adoptPromotions`). While it waits in
  `promotion_wait`, new integrations are held out of the integration branch until `hold_until`
  (`PROMOTION_HOLD_MS`, or `FACTORY_PROMOTION_HOLD_MS`, where 0 turns the hold off), so its checks can finish: the task waits in `done` with `awaiting_ci_sha` and
  `integration_held`, and the `integrate-after-ci` cron integrates it on the first pass after the hold expires
  or after GitHub merged the promotion. A head that moved before the pin is not merged; the next pass pins the new
  head. Nothing else merges a pull request into `develop`. The default branch
  (`main`) is the release. The factory never merges into it on its own account: a release is a promotion of
  `develop`, goes through `release()` in `factory/deliver.ts` with its refusals, and only a person, an agent's
  verdict in `FACTORY_RELEASE_MODE=auto`, or the coordinator's release train in a repository whose release mode
  is `auto` may start it. When the release branch requires status
  checks, `release()` merges nothing either: it turns on auto-merge pinned to the head it saw and records a
  `release_wait`, and the `integrate-after-ci` cron finishes the release after GitHub merges, or refuses it
  with the reason when a required check fails. A clean release pull request is merged at once, the same way. A refused release is retried only by the release train, once per head of `develop`, and only when
  its cause ends by itself (`passingRefusal`: required checks still expected, running or never reported, a head
  that moved); a second refusal on the same head stays refused, and a new head is a new attempt. An agent's
  release of a head whose release pull request already conflicted with the release branch is refused before
  anything opens (`ReleaseAlreadyRefused`), and `releaseByMode` does not record it again; a person may still ask. Every release, tagged by the factory or published by changesets, releases each finished task
  whose merge is in the promoted commit and closes its issue through `shipContained` in `factory/ship.ts`; an
  issue that will not close is recorded, never thrown. `ensureBranches` creates the two missing
  branches, never touches one that exists, and refuses the default branch as the integration branch. An integration
  or pre-release branch whose rulesets require a merge queue gets neither auto-merge nor a merge from the factory,
  which does not enqueue: `integrate`, the held integration of `integrate-after-ci` and the promotion pin refuse with
  the reason (`mergeQueueRefusal` in `factory/merge-queue.ts`) and leave the pull request open, and the doctor's
  `merge_queue` item says so.
- **A repository that keeps its own merge gets a pull request and nothing more.** With `repository.delivery` set to
  `pull_request` (the settings page, default `integrate`), the `merge-task` job opens the pull request against the
  integration branch, marks it ready (`openForMerge` in `factory/integration.ts`) and leaves the task `done` with
  `awaiting_ci_sha` and `delivery: 'pull_request'` on its `done` event. The `integrate-after-ci` cron still sends it
  back when a required check fails, never turns auto-merge on or off for it, and once someone else merges it records
  the task as integrated from that merge and closes its issue (`adoptPullRequestMerge` in `factory/await-ci.ts`). A
  waiting task follows what its `done` event recorded, not the current setting. Nothing promotes, tags or releases
  there: `release()` refuses it, the release train and `promotion-merge.ts` skip it, and a handoff makes no pre-release.
- **A tag a workflow publishes is not a release until the workflow succeeded.** In a repository whose
  `publish_mode` is `tag`, `completeRelease` pushes the tag and records a `publication` of `kind` `tag` instead
  of releasing the tasks. The `publish-changesets` cron reads the workflow runs of the tag
  (`workflowRunsOnTag`, `decideTagPublication` in `factory/tag-publication.ts`): when all passed it releases the
  contained tasks and closes their issues (`shipContained`); a failed run, or none within `NO_RUN_MS`, fails the
  publication with the reason on the task's `released` stage. The tasks of a failed one are released by the next
  release that holds their merge, and the resolved-task catch-up skips the repository until a later
  publication of it succeeded (so the repository's resolved work stays unreleased until someone releases
  another task). A task whose publication failed is `released` and asks for no release itself.
- **A repository that publishes with changesets tags its own releases.** When `.changeset/config.json` is on
  `develop` and a changeset waits, `release()` makes no tag: it promotes and records a `publication`. A changeset
  waits when it names a package (`changesetsWaiting`) and either the comparison of `develop` with the release
  branch lists it as added since their merge base, or it is still in `.changeset/` on the release branch (a failed
  publication left it unconsumed); one a past release consumed, gone from the release branch but still on `develop`,
  does not, and neither does an empty one, which releases nothing.
  With no changeset waiting, it reads what that comparison lists (`changed-packages.ts`):
  when a package changesets publishes changed, it refuses and names the package; when every change is in a
  private package, an ignored one (`ignore` in `.changeset/config.json`) or no package, the release is the
  factory's own, tagged after the highest `v` tag, since no changeset can exist for those. While a publication of
  the repository waits, `release()` refuses (`refuseWhilePublishing`), since a promotion before the Version Packages
  merge makes the workflow version again instead of publishing; a publication whose Version Packages pull request
  failed a check on its head (`stalledPublication` in `stalled-publication.ts`, the same reading of the checks the
  cron merges by) is let through, because only a promotion can bring its fix. Once that promotion lands,
  `completeRelease` ends it as `failed`, its detail starting `superseded by the promotion` (`supersedeUnmerged`),
  and the next release that contains its task's merge releases that task too (`shipContained`). The `publish-changesets` cron merges the Version Packages pull
  request (`changeset-release/<release branch>`) once the checks the release branch requires are green (every check,
  when it requires none), under the same decision, and
  only that pull request; when the workflow has published, it releases the tasks in the promoted commit and
  closes their issues with the versions. The workflow creates the releases one package at a time, so the
  publication waits for a release of every published package whose version the Version Packages merge moved
  (`versionedTags` in `changed-packages.ts`); 30 minutes after that merge it goes on with the releases that
  exist and names the missing ones in its detail. When the release workflow pushed the version branch after the promotion,
  ahead of the release branch, without opening a pull request from it, the factory opens Version Packages itself
  and the publication keeps waiting; it never ends while such a branch waits. When the run on the promoted commit
  finished without a Version Packages pull request or such a branch
  (`publication-end.ts`, after a 10 minute grace window), the publication ends: a failed
  check, or a promotion that changes a published package, fails it with the reason on the task; otherwise the
  promotion becomes the factory's own patch release. Such a repository also gets a `changeset` check,
  a script the factory writes into the sandbox before every round of checks (`changeset-check.ts`): it fails
  when a published package changed and no changeset the work added names it, and when the work added a
  changeset that names no package; a change only to private or ignored packages passes with no changeset.
  The script repeats the rules of `changesets.ts` in JavaScript a sandbox can run, so a change to which
  package counts as published goes into both.
- **The coordinator decides from a closed set and records every decision.** `coordinator/exception-facts.ts`
  reads and decides nothing; `exceptions.ts` recognises exceptions over those facts and reads nothing, and a
  fact that could not be read is an exception of kind `unknown`; `decide.ts` is a pure function from an
  exception, the decisions already recorded and the time to one action (`send_back`, `review_again`,
  `retry_from_finding`, `scope`, `release`, `prioritise`, `fix_base`, `merge_base`, `wait` or `escalate`). A `scope` gets its text from `draft.ts`, the step between deciding and
  applying, where a drafter built by `buildAssistant` answers JSON that `scope.ts` parses (an answer that does not
  parse is an `escalate`, and a draft naming a `QUALITY_CONFIGURATION`, or putting in scope what the sandbox cannot do
  (`infeasibleNamed`: a change under `.github/`, publishing a package, editing an issue or a pull request), is `refused`).
  A task files at most one follow-up, labelled `follow-up`: a second scope names the first, an open issue that is a
  follow-up of the same issue or has the same title is named instead of filing one, and the `factory` label goes only
  on the follow-up of an issue that is not itself a follow-up (`followUpOrigin`), so a chain stops at a person. The
  scope's note reaches the run with `fromReview`, so the builder is never told the checks failed; `apply.ts` is the only module with side effects and goes through the
  panel's actions (`sendBackByCoordinator`, which asks for `coordinator_send_back`, and `resolveFinding` with `automatic`, so a retry records no `decision`) and, for a release, `release()`, so
  `transitions.ts` is asked first, even before a scope's only writes of its own (the follow-up issue and
  `updateIssueBody`). A handoff records its `cause`, and an older one is recognised by the start
  of its `reason`. A handoff, like a failure, is told apart by its event (the head is `<sha>@<event id>`), so a
  second handoff on the same head is decided again. Every decision is a `coordinator_action` row, unique on task, exception kind and head except for a `trial` one, which leaves the head free for `auto`; a
  task gets at most two applied actions of each family (`MAX_APPLIED`, `FAMILY` in `decide.ts`: reworking the checks,
  or unblocking the review), then the next one of that family is escalated. A failure of the work is
  told by how the run starts its reason (`factory/failure-reasons.ts`, `NO_TIME_LEFT`, `AGENT_OUT_OF_TIME`):
  `checks_red` is sent back on its branch with what the failing checks printed on the head (`evidence`, through
  `failingOutput`, escalated when nothing was kept). An `out_of_time` on a commit the coordinator has not acted on
  gets sent back to continue without spending a checks rework. A commit with an earlier applied action,
  even on another event, or a fifth continuation on the task goes to a person (`MAX_CONTINUATIONS`).
  A `no_change` is sent back once with what the run recorded, then escalated; each is told apart by its failure
  event (the head is `<sha>@<event id>`), a task that pushed nothing is escalated, and any other failure stays a
  `failure`, escalated. `coordinator_send_back` takes a `failed` task as it takes a handed-over one. A
  `checks_unchanged` whose handoff quoted no output is sent back with the same `failingOutput`, or, when the factory
  kept none either, with what the failed checks of the pull request's head logged on GitHub (`ciFailures`, through
  `readEvidence` and `ciFailingOutput`). One whose pull request conflicts with its base is a `merge_base`
  (`mergeBaseByCoordinator`, which asks for `coordinator_merge_base` and queues the run with `mergeBase`), and so is every later conflict of the task, within `MAX_APPLIED`, never a
  send-back that asks the builder to merge (#1777); a
  merge that conflicted there before the merge agent existed failed with `baseConflict` and is still a `base_conflict`, sent back with the files; a conflict now goes to the merge agent. The handoffs
  `integrate-after-ci` writes after the automatic runs carry a cause too (`ci-wait.ts`): `pull_conflict` and
  `base_fixed` are a `merge_base`, and `ci_red` is sent back with what the handoff quoted of the failed checks, or
  what their GitHub Actions jobs logged; a required check that never reported stays a plain `handoff`. A
  `checks_broke_after_review` (the rework after a review broke the checks and `Run.restoreReviewed` put the branch back
  at the reviewed commit) is a rework of the checks, never a `scope`: it is sent back with what the checks printed on
  the commit that broke them (`brokenOutput`), or what the GitHub Actions jobs of the pull request's head logged, and
  escalated when neither kept anything. An `unknown` is a
  `wait`: the first is recorded as `deferred` (which leaves the head free and is never `seen`), later passes
  record nothing, and it is escalated once the first wait is `UNKNOWN_LIMIT_MS` old. `FACTORY_COORDINATOR_MODE`
  is `off`, `trial` (the default: decide and record, apply nothing) or `auto`. No file under `coordinator/`
  calls a merge. A new exception is a new kind in
  `EXCEPTION_KINDS` and a new entry in `BY_KIND`; a new action goes through an action of the panel, never
  around it.
  The release train is the `release_ready` playbook: `release-facts.ts` reads each enabled repository,
  `release-train.ts` decides over it and reads nothing. A repository in `auto` (its `release_mode`, or
  `FACTORY_RELEASE_MODE` when it has none) with integrated work (`done` with a `merged_sha`) that has reached `develop` (it holds commits the release branch lacks), no release or
  publication in flight (a publication stalled on a failed check of its Version
  Packages pull request does not count) and its release branch not red or still watched by
  `watch-main` gets one `release()` call per head of `develop`, as `agent:coordinator`, so `personDecisions` does
  not count it. Queued tasks, running tasks and tasks waiting for integration checks do not delay the release.
  The row is recorded on the repository's oldest such task, with the head of `develop`. The bump is
  `bumpFor`: `major` only for an issue labelled `breaking`, `minor` for one labelled `enhancement` or `feature`,
  `patch` otherwise; a changesets repository follows its changesets. A red release branch is a `release_blocked`
  exception, escalated, and nothing is called, unless the head of `develop` passed every check that failed there or
  only lacks a run of failing checks the release branch requires (`awaitsRun`, #1867): the release pull request
  runs those on that head and its pinned auto-merge waits for them; the one retry of a passing refusal is a `release_retry` exception on
  the same head. A publication that has waited `PUBLICATION_STALL_MS` (three hours) is a `publication_stalled`
  exception on the task whose release started it, escalated once per publication (the head is `publication:<id>`),
  so a train held behind it shows up for a person instead of waiting in silence. A repository in `trial` gets its decision recorded as `trial`, and one in `manual` is never read.
  `MAX_APPLIED` neither counts a release nor holds one back.
  A task held by a red integration branch (`done.detail.baseHold`, set and cleared by `integrate-after-ci`, shown
  on the panel card as `waitingOnBase`), or a failed one still red on the base past its automatic runs, is a
  `base_red` exception once the red lasts `BASE_RED_LIMIT_MS`, one decision per commit and set of checks. It is a
  `fix_base`: in `auto` `apply.ts` files one issue on the repository (`base-fix.ts` writes it; labels `factory`,
  `bug`, `priority:1`, created when missing) naming the checks, the branch and the commit, once per repository,
  branch and set of checks (`baseSignature` in `failure_signature`, through `fileOnce`, the claim Evolve uses too),
  and again only after that issue closed. The tasks keep waiting for the base, `MAX_APPLIED` does not count it, and
  in `trial` it logs the issue it would file. It changes no task, so it asks `transitions.ts` nothing.
  Evolve (`evolve.ts` pure, `evolve-facts.ts` reads, `evolve-apply.ts` writes) files a failure signature seen on
  three tasks in a week, in two incidents an hour or more apart, as a `factory` issue on this repository, once per signature (`failure_signature`, never reading a `base_red:` one), at
  most one per pass and three per week, never a designed wait (`DESIGNED_WAITS`), nothing in `trial` but a
  log line, and a week after the issue closes it records both counts and comments when the signature still
  shows up.
- **The improver proposes at most one small maintenance issue a day for each enabled repository, and opens no pull
  request.** The `improve` cron (`FACTORY_IMPROVER_MODE`: `off`, `trial` by default, `auto`) runs once a day.
  `improver/facts.ts` reads and decides nothing, `decide.ts` is pure and `apply.ts` is the only module with side
  effects. A repository is skipped, with the reason recorded, when a task of it is queued, running, waiting for an
  answer or for CI, its line is stopped, a task is held by a red base, the last issue the improver filed for it is
  still open (or could not be read), it already got a proposal this UTC day, or the pass proposed for `PER_PASS` (3)
  repositories; the repositories are taken in an order that moves one place a day. Otherwise the kind scouted least
  recently for it (`IMPROVER_KINDS`: `duplicate_code`, `missing_test`, `stale_doc`) goes to a scout, which is the
  planner agent through `runPlanner` (`factory/plan.ts`: sandbox, knowledge feed, read-only, no branch created) with
  the instruction of the kind (`agents/prompts/improver.ts`), answering `{"found":true,"target","title","body","evidence"}`
  or `{"found":false}`; an answer that does not parse is an `error` and files nothing. In `auto` the proposal is filed
  through `fileOnce` as `improve:<kind>:<target>` on the repository, labelled `factory`, `improvement` and `priority:5`;
  a signature is never reclaimed, so one whose issue closed without a merged pull request is never proposed again
  (`failure_signature` is unique per repository and signature, and Evolve never reads an `improve:` one). Every
  repository of every pass is one `improver_decision` row. No file under `improver/` merges or opens a pull request.
  The prompts are under `agents/prompts/`, so the work on them is handed over for `pnpm evals:check`.
- **Judges score a sample of finished passes, and failures that repeat become one issue, never an edit.** The
  `self-improve` cron (`FACTORY_SELF_IMPROVEMENT_MODE`: `off`, `trial` by default, `auto`) runs every ten minutes.
  `scoring/scorers.ts` holds the closed list (`SCORERS`: `efficiency`, `task_compliance`, `rework`, each with
  the roles it judges and its labels; `verbosity` is retired, `RETIRED_SCORERS`, #1947); `facts.ts` reads and decides nothing, `decide.ts` is pure and `apply.ts` is the
  only module with side effects. A scorer judges a pass of a task (never an answer to the owner or a quota stop) when
  `sampled` picks it at `FACTORY_SCORER_SAMPLE` percent (10 by default, by a hash of the pass and the scorer), once it
  is `SETTLE_MS` old and inside `JUDGE_WINDOW_MS`, at most `PER_PASS` verdicts a pass. The judge reads the
  numbers of the pass and its stored steps (`evidence.ts`, the start and the end of a long one), and the issue only for
  a scorer with `needsIssue`. A `task_compliance` judge also reads `<task-so-far>` (`taskSoFarOf`, #1946): which
  builder pass of the task it is, the passes before it and what sent it back, so it judges what that one pass owed,
  not the whole issue. It reads `<change>` too (`changeOf`, #2041): the files and patches of the commit the pass
  pushed against the commit it started from, cut to the transcript's start and end, through `redactSecrets`. The run
  adds `from` and `sha` to a builder's `push` event (`notePushed`, marked `builder`); `passCommitsOf` in
  `scoring/pass-change.ts` takes the one such push between the pass and the next builder or merger pass, and
  `comparedChange` on GitHub reads it. A push from before #2041, none, or more than one is said to be unavailable,
  never read from the task's head, its pull request or what came after. A judge on a text model is a one-round
  assistant with no tools and no knowledge (`SCORER_SPECS` in `scoring/judge.ts`, on `FACTORY_SCORER_MODEL` or the
  coordinator's model), and `parseVerdict` reads `{"label","reason","cause"}` with a label of the scorer's own;
  anything else, a failing label with no cause included, is an `error` verdict. A judge
  on `openai/gpt-6-luna` (`DECISIONS_JUDGE_MODEL`, the default for `efficiency` and `task_compliance`, over
  `FACTORY_SCORER_MODEL`; `defaultJudgeModel` in `judge-model.ts`) is OpenAI's Decisions API (`scoring/decisions.ts`,
  #1706) with `OPENAI_DECISIONS_API_KEY`: one `choice` question built from `scorerInstructions` (its label list turned
  into the choices, the could-not-tell sentence and the JSON format dropped), and `readDecision` turns the answer into
  the verdict. A refusal, or a probability of the passing labels inside the scorer's `ABSTENTION_BANDS`, is the label
  that could not tell; under the band the most probable failing label, at or above it the most probable passing one.
  Its reason only states the choice, the probabilities and the band, since Decisions gives none, and the verdict
  keeps `pass_probability` and `confidence`. A scorer with no band gets no Decisions judge. Its fingerprint covers the
  question and the band (`decisionsFingerprint`), so its calibrations and LoopTrace evaluator are never a text judge's. Every verdict is a `scorer_verdict` row, one
  per pass and scorer. A scorer with `subject: 'task'` (`rework`, #1236) judges a whole task instead of
  one pass: a task in `done` or `released` that waits for no check or integration (`awaiting_ci_sha`), whose last stage
  is in the period and `SETTLE_MS` old (`FINISHED_STAGES`, `finishedTaskPasses` in `facts.ts`), once, with its verdict on
  the task's first builder pass even when that pass ran before the period (`taskOnly`, which no scorer of a pass takes),
  so the sample, a backfill and the funnel count tasks for it. Its judge reads the issue and the task's history (`taskHistory`, `historyOf` in `evidence.ts`: the review
  rounds with their findings, lenses left out, the stages and the passes). `rework` asks no model at all (#1947,
  `judge: 'history'`, `reworkLabel` in `outcome.ts`): a task whose history shows an approved round and no rework,
  send-back or retry (`reworkSeen` false) passes, one with a send-back that stood (`isSendBack`) fails with the
  worst label, and any other history is the label that could not tell. Its verdict records `judge_model` `history`
  and no fingerprint, so it is never sent to LoopTrace; it is never calibrated, takes no person's label, gets no
  evaluator in LoopTrace (`MODEL_SCORERS` is the list that does), and its failures follow the mode as a calibrated
  judge's do. A scorer with `calibrated: false` has its proposals decided and recorded as in
  `trial` whatever the mode (`proposalMode`), so it files nothing until it is calibrated (#1235). A label that says the judge could not tell, like an error, has `judged` false and counts in no
  rate; a judge or an issue read that throws records nothing, so the next pass asks again. Failed verdicts no proposal
  covers are due for their scorer and role at `FAILURES_DUE` (10), or at `FAILURES_MIN` once the oldest waited
  `FAILURES_AGE_MS`, and never while the issue of the group's last proposal is open or unread. A proposal is an
  `improvement_proposal` row and, in `auto`, an issue on the factory's own repository through `fileOnce` as
  `self-improve:<scorer>:<role>:<oldest verdict>`, labelled `factory`, `self-improvement` and `priority:4`, whose
  verdicts are then marked covered (`proposal_id`); `trial` files nothing and records one row a week for a group.
  `proposal.ts` writes the issue: what a judge wrote about a task of another repository is left out, and the rest goes
  through `plain()` and `redactSecrets`. The issue asks for a change to an agent's instructions, which is agent
  configuration, so the work is handed over for `pnpm evals:check`. No file under `scoring/` merges or opens a pull
  request. The prompts are under `agents/prompts/scorers.ts`. The panel's Self-improvement
  page reads `panel/self-improvement-board.ts`. What the owner sets there never changes what a judge is told (#1101):
  the mode, and for each scorer whether it judges, its sample and its judge's model, are one row of `setting`
  (`scoring/settings.ts` pure, `settings-store.ts` reads and writes), put over the three environment variables, which
  stay the default for what nobody saved; the cron reads them on every pass. A backfill is a `scorer_backfill` row
  (`scoring/backfill.ts`): one scorer over the passes of a period, at a sample of its own, older than
  `JUDGE_WINDOW_MS` or not. The page shows `backfillPreview` (pairs already judged, added, left) and an estimated cost
  before the owner confirms; the cron then gives it the first `BACKFILL_FIRST` verdicts of each pass and what the
  hourly sample leaves, through the same `judgePairs`, and ends it when no pair of the period is left. A pair is never
  judged twice (`scorer_verdict` is unique per pass and scorer).
  A judge's failures file an issue only once it is calibrated against a person (#1235). The owner labels passes with
  the scorer's own judged labels (`scorer_calibration_label`, one per pass and scorer, with who and when), from
  candidates that put the passes that went badly first (`signalsOf`: sent back, which `sentBackRuns` reads from the
  `request_changes` intake events not withdrawn (`isSendBack`), on the last pass of each role a scorer judges, never
  from the attempt; an error; many review rounds; out of time), every labelled
  pass always listed. A calibration run (`scorer_calibration`) copies the labelled set into its entries
  (`scorer_calibration_result`) and pins the judge's model and `instructionsFingerprint`; the cron judges up to
  `CALIBRATION_PER_PASS` entries a pass through the same `askJudge` as a verdict, apart from `PER_PASS`, and records
  no `scorer_verdict`. `calibration.ts` is pure: `agreementOf` (exact label, pass or fail, and the false-pass rate over
  the passes a person failed) and `calibrationStatus` (`never`, `stale` for another model or other instructions,
  `insufficient` for an entry unanswered, abstentions over `ABSTENTION_MAX` (10%) of the entries or no pass a person
  failed, `above_threshold` over the owner's
  `falsePassMax`, 20% by default, counting an abstention on a pass a person failed as a false pass (#1671), or `calibrated`). A verdict records its judge's model and fingerprint, and in `auto`
  only a failure recorded by the judge a `calibrated` run was for files an issue; any other is proposed as in `trial`.
  Every scorer still judges. A run for a judge that changed before it ended is closed as it is, and `queueStale`
  queues a new one for every scorer with a labelled set whose last run was for another judge, and a first one for a
  scorer never calibrated once it has `CALIBRATION_MIN_LABELS` labelled passes, one of them failed (`rerunDue`).
  No person needs to label anything (#1659): before it queues, the cron reads what became of each settled pass of
  the last `CANDIDATE_DAYS` (`recordOutcomeLabels` in `outcome-store.ts`; `outcomeLabels` in `outcome.ts` is pure)
  and keeps an outcome label in the same table, with `source = 'outcome'`. `task_compliance` fails the last builder
  pass before a send-back that stands (not a run that only merged the base), and the last builder pass of a task whose
  merge got a revert or whose release alone a release check found broken; it passes the builder passes of a task
  released with an approval in its first round. `efficiency` fails a pass out of time or above its role's upper band
  (3 deviations over the period's mean, cost or stored steps) and passes one inside both of a finished task. An
  `efficiency` judge is shown that band (#1812): `passBandOf` in `outcome-store.ts` reads its role's mean and upper
  band of cost and steps over the same period, and whether the pass ran out of time, and `passFacts` prints them. A
  pass, the best judged label; a failure, the worst. An outcome not settled, or mixed (a finding on a release of
  several tasks), is no label. `rework` gets none: it has no judge to calibrate. A person's label always wins: `saveLabel` replaces an outcome row, and the outcome never overwrites a
  person's. A run copies every person's label and outcome ones drawn by pass and fail (#1826, `drawCalibrationSet`):
  every failure, newest first, up to half of `CALIBRATION_SET_MAX`, then the newest passes, `CALIBRATION_SET_MAX` in
  all, and records how many of each it drew (`drawn_failing`, `drawn_passing`), so a scorer whose failures are rare is
  still measured on enough of them. The set is not the production mix: the panel shows its share of failures
  (`prevalence`) beside its agreement, and LoopTrace's calibration measures the production mix. The candidates keep
  only a person's labels.
  With tracing on, LoopTrace calibrates each judge too (#1670). `recordVerdict` (`trace/verdict-store.ts`) queues an
  `export-trace` with `verdict` in the transaction that records a judged verdict, and the job sends one new span on
  the pass's trace with `eval.<evaluator>.label`, `abstain` for the label that could not tell (`trace/verdict.ts`),
  and `.score`, the verdict's `pass_probability` when its judge gave one (an abstention's too), or else the label's
  score; LoopTrace calibrates from the label alone.
  The evaluator is the judge's own (#1706): `judgeEvaluatorName` in `trace/evaluators.ts` names it after the scorer
  and the first 8 hex digits of a sha256 of the verdict's `judge_model` and `fingerprint`, inside LoopTrace's
  `^[a-z0-9_-]{1,64}$`, the span id is keyed by that name, and a verdict with no fingerprint is not sent. Each
  hour `askLoopTrace` (`scoring/looptrace-store.ts`) puts back the evaluator of each scorer's current judge in
  LoopTrace, a `rule` that is off and never runs on its own (`evaluatorBody`; LoopTrace upserts it by name), and asks
  for its calibration against the scorer's own truth, `eval.truth_<scorer>.label` read with the scorer's own pass and
  fail labels, never the task's `eval.outcome` (#1706): every write or removal of an outcome label in
  `recordOutcomeLabels` queues, in its transaction, an `export-trace` with `truth` that sends one new span on the
  pass's trace with the label, or `unsettled` for one removed (`trace/truth.ts`, `truth-store.ts`), timed and keyed by
  when it was written, and the calibration pairs the newest (`TRUTH_RESOLUTION`, `latest`), which is the label the
  factory holds. `rework`, computed from history, has no evaluator there; the evaluators of a scorer no model judges
  any more (`verbosity`, `rework`) are stopped from running on their own (`pastNativeEvaluators`) and never deleted.
  A person's label goes as well (#1890): `saveLabel` and `removeLabel` (`calibration-store.ts`) queue, in their
  transaction, an `export-trace` with `annotation`, and the job posts the label the pass holds when it runs as a
  `HUMAN` annotation `truth_<scorer>` on the pass's root span (`trace/annotation.ts`), or deletes it when the pass holds
  no person's label; the delete carries its key in the query, not a body, as LoopTrace reads it, and needs
  `observability:delete` on the factory's key. The
  period is the last `CANDIDATE_DAYS` (`calibrationPeriod`), a backfill's verdicts on older passes included, since the
  evaluator holds only its judge's verdicts. Every request is a `scorer_looptrace_calibration` row with the
  evaluator it was for (`evaluator_name`): `answered`, `refused` (the evaluator is not the factory's, or LoopTrace
  answered with another name) or `unreached` with why. `looptrace-calibration.ts` is pure: `loopTraceStatus` reads a request about any evaluator but the current judge's
  as `other_judge` (a row from before #1706 names none), and holds an answer to `MIN_PAIRS`, the
  owner's `falsePassMax`, `KAPPA_MIN` and `ABSTENTION_MAX`, and `trustedWith` never loosens: when LoopTrace answered
  the judge as it is now, both calibrations must pass; when it was never reached for it, or tracing is off, the
  factory's decides alone. An `unreached` request never replaces an answer LoopTrace gave the same judge.
  A scorer whose native evaluator's newest request passes the same limits (`handedToLoopTrace`, #1745) is judged by
  LoopTrace instead: the cron asks its own judge about none of that scorer's passes (sample and backfills), reads the
  native evaluator's `fail` evaluations of the judging window (`TRACE_ROUTES.evaluations`), keeps each on a pass with
  no verdict as a `scorer_verdict` with LoopTrace's model and prompt hash (`nativeVerdictOf`, never sent back as a
  span), and in `auto` files the failures of the judge that calibration was for. A read LoopTrace does not answer is
  an `unreached` row of the native evaluator with why, and the factory's judge takes the scorer back. Who judges
  each scorer is decided first in a pass (`judgedByLoopTrace`, #1746), so a handed scorer's calibration runs wait
  unjudged too and the pass makes no call to the Decisions API for it. Its failures file while the factory's own
  calibration passes as well, until LoopTrace answered for its native evaluator on each of the last
  `LOOPTRACE_ALONE_DAYS` (14) UTC days (`answeredStreak`, `answeredDays`); from then `trustedWith` needs LoopTrace's
  alone. A scorer LoopTrace does not judge keeps both. The Self-improvement page shows where each scorer is judged
  (`judgedBy`, `loopTraceDays`). After its asks, each pass lists LoopTrace's evaluators (`TRACE_ROUTES.evaluators`)
  and stops every native evaluator of a past judge from running on its own with a `PUT` of `autoEnabled: false`
  (`pastNativeEvaluators`, #1885): it stays, with its verdicts, and is never deleted. Beside each scorer's own
  rates the page shows the 7-day score series LoopTrace holds for its current judge's evaluator (`loopTraceScoresOf`, one read of `GET /metrics/scores`, #1893): `unknown` with why when
  LoopTrace was not reached, `off` with no trace base, and the page renders either way.
- **A release opens a release check round, and a round merges nothing.** The `release-check` cron (`FACTORY_RELEASE_CHECK_MODE`: `off`,
  `trial` by default, `auto`) opens one round for the newest release of the factory's own repository that has none,
  only when `FACTORY_RELEASE_CHECK_STAGING_URL` and `FACTORY_RELEASE_CHECK_STAGING_KEY` name a staging panel and
  a machine key of scope `release_check` on it. `release-check/facts.ts` reads and decides
  nothing, `decide.ts` is pure and `apply.ts` is the only module with side effects. A repository has one round per tag
  and one running (two unique indexes of `release_check_round`); the releases delivered meanwhile are named in
  `skipped_tags`. A round starts with every entry of `JOURNEYS` (`release-check/journeys.ts`) `planned`, its oracle copied:
  a journey says what a user does and must see, never how the code does it. A finding (`release_check_finding`) moves only
  as `nextFindingState` allows, and only a `reproduced` one may become an issue: `settleRound` asks `decideFilings`,
  which files the worst first, at most `MAX_ISSUES_PER_ROUND` (5) a round, through `fileOnce` as
  `release-check:<journey>:<symptom>` for a journey or `release-check:<symptom>:<surface>` for free exploration,
  labelled `release-check`, `bug` and `factory`. The second agent classifies the symptom from `SYMPTOMS` and gives
  the page route, which stays in the evidence for each finding grouped under that signature. A later round that
  reproduces it comments on the open issue with its evidence. A `trial` round files nothing on GitHub: what it reproduced is `held` on the board.
  An issue or comment the trust layer's guard refuses (`GuardBlocked`, #2019) holds that signature's findings with the policy and
  the guard's reason (`refused_policy`, `refused_reason`, shown on the card), the rest are still filed, the round settles and
  the job does not fail; a later round that reproduces it files it again.
  Once a round ends in any state but `running` (`trial` included), `runRound` closes the open `factory` issues opened on the
  test repositories since it started (`startedIssues`, `closeStartedIssues`, #1927), so staging cancels their tasks
  through `ingest/withdraw.ts` and none stays waiting on a question; a round the cron ends past its limit is cleaned up the same way by `releaseCheckPass` (`cleanup`), and a GitHub error there is logged and changes no result.
  In `auto` the round also reads the findings earlier rounds filed (`decideVerifications`): one whose issue is closed
  is `verified` only when the tagged commit contains the fixing task’s merge and a fresh pass repeats the finding’s
  steps and sees the expected result. A closed one reproduced again is `reopened`, its issue opened
  again with a comment. What an agent wrote is stored through `redactSecrets`. No file under `release-check/` merges or opens
  a pull request. The panel's Release check page reads `panel/release-check-board.ts` and changes
  nothing. The cron queues the `release-check-round` job, and `runRound` (`release-check/runner.ts`) gives each journey that has
  not ended to one agent, lets one agent explore, has another repeat the steps of every finding, and settles the
  round; `answer.ts` reads what an agent ended with, and an agent that did not answer leaves its journey `unknown` and
  its finding not reproduced, so a round that found nothing without seeing every journey end is `incomplete`. A pass its agent's quota
  stopped is no result: `stopForQuota` ends the round `blocked` with the quota as its reason and keeps the wait in
  `setting` (`release_check.quota_pause`, until the reset the quota gave or `QUOTA_RETRY_MS`), and `decideRound`
  opens no round, the same tag again included, until it ends. A round
  still running after `ROUND_LIMIT_MS` (six hours) is ended as `incomplete` by the next pass. A pass
  (`release-check/session.ts`) is a sandbox of the `browser` image with nothing cloned and no knowledge feed, since the
  agent is an end user and its findings become public issues: the firewall signs
  the staging host with `FACTORY_RELEASE_CHECK_STAGING_KEY` as a bearer (`stagingHeaders`), and GitHub is never
  signed. The firewall signs by ending the host's TLS with a certificate of its own, so the pass starts only the
  browser `prepareBrowser` writes (`BROWSER`): Chromium with the staging host mapped to its address, so it asks for no
  Encrypted Client Hello key, and certificate errors ignored; `session.e2e.test.ts` proves it on a real sandbox.
  `FACTORY_RELEASE_CHECK_REPOSITORIES` names the test repositories the agents are told to stay on. The prompts are
  under `agents/prompts/release-check.ts`. Every pass keeps its evidence (`release-check/evidence.ts`): the agent saves a
  screenshot of each step in `SHOTS_DIR` and names it in the `evidence` of its answer, `collectShots` reads the
  files back through the provider's file API before the sandbox stops, `keepShots` stores each PNG as a
  `release_check_shot` row, and the `evidence` column of the journey or the finding names the row. What an agent wrote is
  redacted; an image cannot be, so a screenshot is served only to the owner (`/api/panel/release-check/shots/<id>`) and
  never goes into an issue. The Release check page is a board of the round under Operations, and a card opens the
  details of its item with every piece of evidence.
- **A fix for a test that fails the repository's tasks goes ahead of them.** When one test fails on two tasks of a
  repository within six hours and a queued task's issue names it, `queue_blocked` decides `prioritise`:
  `queue-facts.ts` reads, `queue-order.ts` decides, and `queue-apply.ts` moves only that task's pending
  `run-task` job ahead of the repository's other pending jobs, by `available_at` in `loopzero_jobs` (LoopZero has no
  call for it), and holds that repository's other pending jobs back until the fix is done (verified and reviewed, without waiting for its CI), fails, waits for an answer or is handed
  to a person (only a person moves it on from there, so the others do not wait on one). The failures of the same test on
  other tasks wait for the fix too (`isHeld`, over the exception and the reason of the failure the task is in now,
  however old) while it is on its way. The decision's head is the test and the fix's job (`headOf`), so a retried
  fix is decided again and an ended hold never comes back. It is not counted by `MAX_APPLIED`, and merges nothing.
- **A red promotion stops the line.** With `FACTORY_LINE_STOP_MODE=auto`, `factory/promotion-line.ts` takes the
  failures of the integration branch's promotion away from the per-check filing: `line/decide.ts` decides over
  what was read (open, note, retry, escalate, resolve) and reads nothing, and `line/incident.ts` holds the
  `line_incident` reads and writes. One incident per repository is open at a time, with one fix issue for every
  failure of the head. While it is open, `maintainHolds` holds every other queued run of the repository
  (`holdRepository` before the fix has a task), `integrationHeldUntil` and `integrate-after-ci` hold every
  integration but the fix's, and the coordinator skips the repository's other exceptions. It ends only when every
  check of a promotion head passed; a fix that ended with the promotion still red is followed by one more, then a
  person (`MAX_ATTEMPTS`), and the line stays stopped until it is green. These holds all go through `holdingLines`:
  with `FACTORY_LINE_STOP_SCOPE=fix_first` it returns none, so the incident and its fix issue stay, the issue's
  priority label takes the fix ahead, and the rest of the repository keeps running and integrating, except that while the fix is in `merge`, `pr` or waiting to integrate the other integrations
  wait (`fixGoesFirst`), so the base does not move under it (`hold`, the
  default, is what is described above).
- **The scheduler orders the queue and holds back an issue that is not ready, and records every decision.**
  The `schedule` cron runs a pass every two minutes, one at a time on any process (`alone`, an advisory lock).
  `scheduler/facts.ts` reads the queued `run-task` jobs of tasks in `intake`, their issues and the decisions already
  recorded, and decides nothing; `order.ts` and `readiness.ts` decide and read nothing; `apply.ts` is the only module
  with side effects. First readiness: for each first run (no `decisionId`, `feedback`, `resume` or `mergeBase` in its
  input) whose issue has no verdict for its current title and body (`bodyHash`), a judge built by `buildAssistant`
  (`judge.ts`, the prompt in `agents/prompts/readiness.ts`) answers `ready` or `needs_refinement`, with what is missing
  and one question. An answer that does not parse is `ready` with its error recorded, and a judge that throws records
  nothing. A free worker takes a new task's run before any pass sees it, so the `run-task` job judges a first run
  itself before any sandbox starts (`scheduler/start-readiness.ts`, the cron's own steps with the job it holds: nothing
  is withdrawn, the task row is locked in `intake`); there a judge that throws or answers past `JUDGE_TIMEOUT_MS` is
  recorded as `ready` with its error, and the run starts. In `auto` a `needs_refinement` task asks `transitions.ts` (`needs_refinement`, `ask_owner`), its queued run
  is deleted, the question goes on the issue with `questionComment`, a `question` row with `origin` `readiness` and no
  sandbox is stored and the task enters `waiting`, all in one transaction; `poll-answers` takes the answer, puts the
  task back in `intake` and queues its first run, whose prompt carries the answers (`clarifications`). Then the order:
  among the runs that are due and not held, lower `priority:N` first (no label sorts right after `priority:5`), then a
  run that continues a task (sent back, resumed or merging the base) before a first run, then a `bug`, then the issue more queued issues name in their `Blocked by` line, then the oldest job, then the task id. In
  `auto` the sorted runs get the `available_at` times the queue already had, copied in one statement from the job
  that had each, under `HOLD_LOCK`; only rows whose time changes are written. The scheduler never touches a job a
  worker holds, that failed, that the coordinator holds (`heldFrom`, 'infinity'), that is not due, or of a task that
  left `intake`. Every decision is a `scheduler_decision` row: a `readiness` row once per task and issue version, an
  `order` row when a task's place or its reasons change. Each step has its own mode, `off`, `trial` (the default:
  decide and record, change no job, task or issue) or `auto`: `FACTORY_SCHEDULER_MODE` for the order and
  `FACTORY_READINESS_MODE` for the judge, since the order is a sort the tests prove and the judge holds back work
  only once its verdicts are compared with what became of the tasks. The panel's queued card shows its place, why and the
  verdict (`panel/queue-view.ts`).
- **The readiness judge asks whether the work can be done here, now.** A `blocked` verdict names what is missing (a file under `.github/`, a release, an issue, a branch, another repository). In `auto` a blocker that is open issues (`blockedBy`, read on GitHub first) fails the task blocked at `intake`, and `retry-due` reads it again, the issues it recorded as well as those the body declares; any other blocker asks the owner. A builder that changes nothing and says it waits for an open issue ends the run blocked by it (`refuseWhenBlocked` in `run.ts`), and one that names a release or branch that does not exist ends it as `BLOCKED_NO_CHANGE`, which the coordinator does not send back.
- **A lens is a read-only review of approved work, one entry of `LENSES`.** `factory/lens-review.ts` holds the closed
  list (now `docs`: it reports only a statement in a document the change makes false, or a file, command or symbol the
  change adds that a document's index lists its siblings of). `Run.lensed` runs each lens after the security review and
  before `merge`, in a fresh session with no edits, on the `lens` role's agent (`lensFor` in `factory/deps.ts`: the Agents
  page or `FACTORY_LENS`, `FACTORY_MODEL_LENS`, `FACTORY_EFFORT_LENS`; with nothing chosen, the reviewer's agent, model
  and effort), and stores its answer as a `review` row
  whose `reviewer` starts with `lens:` (reads of "the last review" skip those rows); its cost is an `agent_run` of role
  `lens`. `FACTORY_LENS_MODE` is `off`, `trial` (the default: run and record, send nothing back) or `auto`: a blocking
  finding then sends the builder back once (`MAX_LENS_REWORKS`), and what it still finds goes into the pull request body
  as notes. A lens never hands work over and never fails a task; an answer that does not parse is recorded `invalid`.
  `evals/run-case.ts` takes the same step. A new lens is a new entry, and its prompt is agent configuration.
- **A code session runs only in a sandbox, a turn is a job, and nothing under `code/` merges.** Code Mode
  starts its agent in a sandbox from `createIsolatedSandbox`, never in the server process. A message is a `code-turn` job
  (one writer per session, waiting in the queue for a sandbox slot). The mode (`ask`, `plan`, `code`) is enforced where
  the harness starts (`HarnessInput.ask` makes it read-only), never by the prompt alone. What leaves a session is a
  pushed branch and a draft pull request, and no file there calls a merge. Its guide
  (`guide-code`) reads sessions and events and writes nothing.
- **The factory opens a revert and never merges it.** `watch-main` may open a pull request that
  reverts a release when its merge commit goes red. Nothing in `factory/watch.ts` calls a merge, and a
  test fails if it does. The same holds after the factory integrates held agent configuration by itself (#1657):
  the `measure` cron starts a `configuration_watch` for a `done` run of the factory's own repository with a merge
  commit, a change that `heldForEvaluation` holds and no `handoff`, and reads every indicator of `metrics/config.ts`
  after it against the days before it (`configurationRegression` in `metrics/config-watch.ts`, `CONFIGURATION_WATCH`).
  One out of its band takes the watch before anything opens, so an integration gets one revert, labels the issue
  `config-regression` and comments with the indicator, the band and the deliveries counted (`factory/config-watch.ts`,
  whose GitHub calls hold no merge).
  Each watch also has a LoopTrace monitor whose signed webhook opens the same revert (`factory/watch-monitor.ts`).
  Since a webhook can be lost, every `measure` pass reads each watching watch's `breaches` (`{traceIds}`) and decides it as a
  delivery (`sweepWatchMonitors`), and deletes the monitor of a watch that ended, clearing its `monitor_id`; a delete
  needs `observability:delete` on the console key (#1887). The doctor's `watch_monitor` item shows the monitors' last
  deliveries and warns of a failed one.
- **A test checks behaviour, never the text of a document.** A test asserts what the system does or what an
  executable configuration says. No test reads or asserts the content of documentation (`README.md`,
  `CHANGELOG.md`, `docs/`, comments), so a fix to a document adds no test and a change of wording never
  turns CI red.
- **A run is `Run`, one method per step.** `factory/run.ts` holds what changes during a run (cost, the
  agent's last words, its session) and a method for each step; `run-task.ts` is only the public entry
  points. A new step is a new method, not a branch inside another. The same step goes into
  `src/server/evals/run-case.ts`, which runs evaluation cases along the factory's path without pushing:
  without it, the suite measures a factory that no longer exists. A step with a time limit (the checks, a
  review, the security review, a lens, the integration checks) calls `roomFor` before it starts: when the sandbox
  has less than that limit left the step is not started and the run fails with a reason that starts with
  `NO_TIME_LEFT`, which the coordinator reads as `out_of_time`, instead of dying with the sandbox in the provider's
  words. A lens is the exception, since it never fails a task: it is recorded as `invalid` with that reason and
  the run goes on.
- **A check that fails on the base is not the task's.** When a rework after failing checks changes nothing, or
  the same checks fail again on the next commit (`sameChecks`), `Run.refuseRedBase` runs those checks on the
  commit the work started from (`BaseProbe` in `factory/base-checks.ts`, in a checkout of its own, each check at
  most once per run). If every one fails there too, the run throws `BaseRed`: the
  failure records `baseRed`, `retryableFailure` reads it as `base`, and the task runs again on its own like an
  environment failure, from half an hour; past its automatic runs the coordinator escalates it as `base_red`.
  `run-case.ts` takes the same step and leaves such a case unmeasured.
- **Approved work is merged with the integration branch before it is integrated (#227).** `Run.mergedBeforeIntegration`
  fetches the head of the integration branch; when the work does not hold it, `mergeHead` merges it, pushes the merge
  commit and runs the checks on it, and then the repository's `integration_checks` run on the result (merged or not;
  an empty list adds none). A clean merge is the factory's own git step and keeps the approval: it is recorded for the
  merge commit (`keepApprovalForMerge`). A conflict goes to the merge agent (`merger` role, `FACTORY_MERGER`, the
  builder's agent in a fresh session unless chosen; prompt in `agents/prompts/merger.ts`), never to the builder: git
  leaves the conflicts in place, the agent resolves and stages them, the factory commits, and `resolutionProblems`
  (`factory/merge-base.ts`) refuses an unmerged file, a conflict marker, an uncommitted file or parents other than the
  work and the integration head, naming the file. A resolved merge is reviewed alone (`resolutionReviewPrompt`: the
  `--remerge-diff` of the merge commit and what follows, never the whole pull request; `Run.resolvedMerge` picks it);
  anything but an approval fails the run. A check that fails on the merge and on the fetched head is `BaseRed`
  (`BaseProbe`). `merge-task` is pinned to the commit that was checked, merge or not. A conflict found later
  (`conflict_rerun` from `retry-due`, `send_back_conflict` from `integrate-after-ci`) queues a merge-only run
  (`mergeBase: true`, no feedback), which starts no builder session; `conflictBuilderSessions`
  (`metrics/conflict-sessions.ts`) counts the tasks that still ran one for a conflict. `run-case.ts` mirrors only the
  integration checks, since a case runs on its own base and there is nothing to merge.
- **A conflict with the integration branch is merged by the factory first, and in turn.** A send-back for a conflict
  (`CONFLICT_NOTE_OPENING`) makes the run call `mergeIntegration` before any agent (`Run.mergeWithoutAgent`): a Markdown
  file whose two sides both only added lines to the common ancestor keeps both (`merge-base.ts`), and the merge is
  checked and reviewed like any work. Any other conflict aborts the whole merge and goes to the agent as before. A task
  whose pull request was refused for a conflict `CONFLICT_LIMIT` times is owed a turn (`factory/conflict-turn.ts`): the
  repository's other integrations wait (`integrationHeldUntil`, `held` in `await-ci.ts`) until it merges, fails, is
  handed over or stops moving for `TURN_STALE_MS`; the lowest task number goes first.
- **A merge of the base is not the task's change.** The review and `diffFacts` measure the change from
  `reviewBase` (`factory/diff-facts.ts`): the merge base of HEAD and the integration branch fetched before each
  review. A later round reads what the task changed since the reviewed commit through `changedSinceCommand`
  (`factory/review.ts`): the task's own commits, with no merge commit and nothing the integration branch brought
  in, never a plain diff between the two commits. A run that only merges the base (`mergeBase`, or a conflict send-back) keeps the last approval when
  `samePatch` finds the task's patch unchanged, and records it for the merge without asking the reviewer
  (`Run.approvalKept`). Reworks for failing checks (`MAX_CHECK_REWORKS`) and review rounds (`reviewAllowsRework`
  over the rounds) are separate budgets, and `automaticRunsSincePerson` leaves out `Blocked by` checks and, up to
  `FREE_BASE_RUNS`, the runs that only bring the base in.
- **Whether a stage allows an event is asked of `factory/transitions.ts`.** The table there declares the
  outcome of every pair of stage and event: the action, `ignored` or `refused`, with the reason a person
  reads. A panel action or a cron that checks a stage calls `outcome()` instead of comparing stages itself,
  and a new stage or event gets a row for every pair, which the types and a test require. Events nothing
  acts on yet are listed in `NOT_WIRED`.
- **The factory never integrates a change to its own agents or its gates.** When a task of the factory's own
  repository (`FACTORY_REPOSITORY` in `evals/cases.ts`, `ownRepository` for a fork) touches a file in
  `AGENT_CONFIGURATION` or under `src/server/agents/` (`heldForEvaluation`), or a quality gate or the test guard in
  `QUALITY_GATES` (`heldForReview`), approved work is handed over (`cause: agent_configuration`) as a draft pull
  request. A gate or any `CHECK_IMPLEMENTATION` file always goes straight to a person. For configuration alone,
  `FACTORY_EVALUATION_MODE=trial` (default) queues one `evaluate-change` at a time before handover. The host reads
  `evals/cases.json` and `evals/baseline.json` at its own build commit, which the integration branch or the release
  branch (a release tag is a merge commit only it holds) must hold, judges
  the bundles and records the comparison in the handover; an unavailable evaluation names its cause there and in the
  log. Trial receipts never count as deploy passes. An evaluation whose worker the self-deploy drained (its
  `evaluate-change` recorded the worker, so `recordDrainSql` names the job) is queued again for the same head on
  every deploy that drained it (`deployRetry` on the new pending event); only one interrupted with no drain record is
  handed over.
  With `FACTORY_EVALUATION_MODE=auto`, the draft also keeps the `merge` detail the work would have been approved with
  (none when the issue asks for approval). An evaluation that passes (`evaluationPassed`) enters `merge` through
  `recordMerge`, pinned to the evaluated head, once the issue still has no `needs-approval` label, and its comparison
  and cost notes go on the pull request. To pass, the comparison must refuse nothing, leave nothing unmeasured and
  count every case as passed; only the judge's `passed` attests a pass (`failed`, `unverified` and `unmeasured` are
  reported and never count). `judgeCase` (`evals/judge-case.ts`) answers `passed` only from reports the delivery
  cannot write: its trusted reporter runs in Vitest's main process, starts every worker in a bubblewrap jail of its
  own (new PID namespace, a tmpfs over the report directory), and writes the report outside the phase's writable
  root with a nonce the host made for that run. Vitest's main process loads only the factory's packed runner and
  its own config (`--config`, never the project's config, plugins, `globalSetup` or PostCSS config), is started
  without a package manager and in no jail itself: the workers' jails are the only namespace layer, since Ubuntu's
  AppArmor profile for bubblewrap refuses a jail nested in another. Every step starts with only standard input, output
  and error open (`ALONE`), since bubblewrap hands a jail every descriptor it inherits. A jail that cannot start makes the case
  `unverified` with bubblewrap's error in the reason. The `pre` and `post` scripts a package manager would run around the check run
  apart in a jail of their own that cannot see the report directory either; delivered Vitest configs, setup files, reporters and `package.json`
  are `unverified`, naming the file, and a pass needs no unhandled error and the reference's exit code. The delivery's
  code runs in the same worker and realm as the reference tests, so the judge's config, made for each run and kept
  beside the report where no worker can read it, appends a tripwire to Vitest's transformed copy of each withheld file
  (never the file on disk): tests of its own, with names and values fresh for the run, whose one assertion must fail,
  which the trusted reporter takes out before anything counts them; and after each test, under that test's name,
  assertions that must fail. A tripwire test that is missing or passes, or a probe that passes, makes the case
  `unverified`. That stops a delivery that disables `expect` or `assert` on import, for every test or only for the
  reference's by name, path or state, and one that forces failing results to pass. The fs module cache is off, since
  it lives in the checkout. What it does not stop: same-realm code that tells the tripwire from the withheld tests
  (by reading the withheld file or the transformed module, the stack, the shape of the names, or the values its own
  functions returned) and rewrites only the withheld tests' results, through Vitest's runner state or the worker's
  IPC channel. That takes code written against the judge itself, and the work still goes to a person for review. One whose integration head moved since it started is queued again,
  and anything else is handed over as in trial.
  Use a spending-limited `FACTORY_EVALUATION_E2B_API_KEY`, a dedicated `FACTORY_EVALUATION_CLAUDE_TOKEN` and
  `FACTORY_EVALUATION_GITHUB_TOKEN` with read access only to the factory and case repositories. With the trust layer
  on, an evaluation also needs `FACTORY_EVALUATION_TRUST_TOKEN`, a console key of its own holding only the guard's
  scope: the VM runs the candidate's code, so the factory's `FACTORY_TRUST_TOKEN` is never on its firewall.
  In `off` the owner runs `pnpm evals:check` manually. Only the owner merges. The coordinator escalates that
  handoff unless the pull request conflicts with the integration branch. A conflict is a `pull_conflict` in the checks family. Each allowed attempt merges the
  base into the work branch (`merge_base`) and leaves the protected work on hold (#1345). The unblocker cannot
  override an evaluation hold or a pull request targeting another branch. A retargeted checks handoff keeps its
  checks family and a separate decision key so the coordinator can reconsider it when its base is corrected.
  Once a person merges the pull request a handoff left, the `integrate-after-ci` cron integrates the task from that
  merge (`adoptMergedHandoffs` in `factory/await-ci.ts`, the `merged_by_person` event): the pre-release is made as
  after the factory's own merge, and the release train or a person releases it and closes its issue. It starts no
  release itself.
- **A terminal is only for a stopped agent, and it pushes nothing.** `open_terminal` (`factory/transitions.ts`) is
  allowed where a stopped agent takes a message (`waiting`, `handoff`, `done`, `failed`). `factory/terminal-session.ts`
  starts the harness's own CLI (`interactive(sessionId)`) on the role's kept session in a sandbox built like a
  conversation's, with the knowledge feed, under a pseudo-terminal (`TerminalBackend`, `terminals()` in `sandbox.ts`). A task has one open `terminal_session` row (a unique index), which is its one writer:
  `run-task`, `resume-task` and `conversation` jobs wait in the queue while it is open (`deferJobWhileTerminal`) and
  `claimNext` takes no message. The session ends on a closed socket, 15 minutes without a key or two hours: the role's
  session is saved, the sandbox stopped and the row closed, its cost null. Nothing the terminal changed in the checkout
  is committed or pushed. The websocket (`ws/panel/terminal.ts`) refuses a caller who is not the owner or whose
  `Origin` is not the panel's.
- **The factory reaches the LoopScale trust layer only as a console customer (#1955).** One base that ends in
  `/v1/trust` (`FACTORY_TRUST_BASE_URL`) and a console key (`FACTORY_TRUST_TOKEN`), refused at startup otherwise
  (`trustCheck` in `trust/contract.ts`); with neither set nothing calls it. Every call is an entry of `TRUST_ROUTES`
  and goes through `trust/client.ts`: the key only as a bearer token, no key in any error, and a 429 or a 503 with
  `Retry-After` is `TrustRateLimited`, a wait. The doctor's `trust` item names the build `GET version` answered.
- **An agent's tool calls in the sandbox pass the trust layer's inline guard (#1957).** With the trust layer on,
  `harnessRegistry` builds Claude Code with `toolGuardOf(env)`: `installClaude` writes the `factory-trust` plugin
  (`agents/hooks/tool-guard.ts`) on every pass, whose `PreToolUse` and `PostToolUse` hooks POST the tool's input
  (`tool_input`) and output (`tool_output`) to `TRUST_ROUTES.guard` with no key: the trust host is on the
  sandbox's allowlist and the firewall attaches `Authorization: Bearer` (`trustEgress`), so only an https base works.
  The firewall signs every path of the host, so it signs with `FACTORY_TRUST_GUARD_TOKEN`, a key holding only the
  guard's scope, never `FACTORY_TRUST_TOKEN` or the delete key; with it unset, equal to one of them or not a console
  key, Claude Code does not start (`trustGuardKey`).
  A `block` refuses the call with the guard's reason; a `modify` of an output replaces it through
  `updatedToolOutput`, which must keep the tool's shape (Claude Code uses the original otherwise), so a replacement
  that cannot is withheld; a `modify` of an input refuses the call. A guard that cannot be reached refuses the call
  (fail closed). The guard's `pii_exposure` blocks any bare run of 10 to 16 digits, which code is full of, so a call
  blocked under it (`DIGIT_RUN_POLICY`) is judged again with those runs swapped for markers and that answer decides:
  a credential beside them is still masked, with the digits put back in the rewrite. The hook logs each decision; `Run.settle` turns each refusal into an `enforcement` transcript event,
  adds the counts to the current stage's detail (`toolGuard` by role, `addToolGuardCounts`), and fails the run with
  `TrustGuardUnreached` after an outage, a failure of the environment (`retryableFailure`), never of the work. `run-case.ts` takes the same step, and the evaluation VM's firewall signs the
  guard with `FACTORY_EVALUATION_TRUST_TOKEN`, never the factory's key (`candidate-sandbox.ts`). A terminal runs no
  guard hook, so its firewall drops the trust rule (`withoutTrustKey`). Codex and LoopCode run unguarded, recorded as `unguarded` on the stage: Codex's
  `PostToolUse` replaces only an MCP tool's output, and LoopCode runs a hook only once a person approved its
  fingerprint.
- **Every text the factory publishes passes the trust layer's inline guard (#1956).** The writers of
  `github/pulls.ts` (pull request title and body, revert, ready-for-review title, review, issue comment, release
  name and notes), `github/issues-api.ts` (new issue, issue body, comment edit) and `linear/source.ts` (comment)
  call `guard` (`trust/guard.ts`, injectable, `guardOutput` by default) after the caller's `plain()` and
  `redactSecrets`, and post only what it answers: `allow` the text as it was, `modify` the rewritten text. A 422
  `POLICY_BLOCKED` throws `GuardBlocked` (policy and reason, never the text; a run records `policyBlocked` and the
  task goes to the owner), and anything else throws `GuardUnreached`, read as the environment's and retried; both
  are kept in `setting` (`trust/guard-store.ts`) and the doctor's `trust_guard` item shows the last failure. With
  the trust layer off the text passes as it is. `trust/guard-coverage.test.ts` fails on a text write anywhere else.
- **The factory's own secret validators are declared only in `trust/validators.ts` (#1958)**, each pattern for RE2, and
  the `trust-validators` cron syncs them once per process (`trust/sync.ts`): it creates the missing ones after `POST
validators:test` matched each one's sample, and deletes the `loopfactory-` ones the file no longer declares, never
  another. A delete goes with `FACTORY_TRUST_DELETE_TOKEN` (only `trust:delete`); without it nothing is deleted. A
  refusal with a code (`INVALID_SPEC`) stops the sync as `TrustValidatorRefused`, naming the validator and the code.
- **What the factory refuses or rewrites on its own is an enforcement event of the trust layer (#1960).** A tool
  `onlyTools` refuses, agent text `plain()` changes in a public question or handoff, a transcript step `redactSecrets`
  changes, and an overlay adjustment refused for loosening a gate are each one event built by `enforcementEvent`
  (`trust/enforcement.ts`): its kind, its policy, the task or session, and never the text. It is queued as a
  `report-enforcement` job under the event's key, only when the trust layer is on, and posted as the document's
  `EnforcementEventRequest` (`enforcementRequest`, #2039): `decision`, `direction`, a `redacted` marker of the key,
  `validatorName` (the policy) and `category`. The service keeps no key, so the queue is the only deduplication.
  The doctor's `trust_events` item counts the last day's events of `GET enforcement-events` per `validatorName`.
  `trust-openapi.test.ts` checks every `TRUST_ROUTES` entry against the recorded document `RECORDED_TRUST` names.
- **The factory's conversations go to the trust layer's observation plane (#1959)**: the owner's chats with the
  assistant (one left alone for 30 minutes is taken as ended), each answered message to a stopped task's agent and
  each recorded pass. The `trust-conversations` cron (`trust/conversations.ts`) queues one `send-conversation` job
  for each, never the run, and records it in `trace_sent` under `trustDestination`, the console's host and a
  fingerprint of the key, so a second sweep queues nothing and another tenant gets the last 30 days again. Every text is
  redacted before it leaves; a wait or an outage gives the record back for the next sweep. The panel's Trust page
  (`panel/trust-board.ts`) reads `policy-violations`, `themes` and `trends`, links a violation to its task by the
  conversation id it names (`loopfactory:<source>:<id>`) and says `unknown` with why when the layer does not answer.
  No route needs `trust:content`: the factory never reads conversation text back.
- **A finished agent pass is exported to Looptrace by the `export-trace` job, never by the run.** `recordPass`
  (`trace/record.ts`) stores the `agent_run` row and, only when `FACTORY_TRACE_BASE_URL` is set, queues the job under
  `trace-<run id>`; `trace/spans.ts` turns the stored, redacted steps into OTLP JSON with ids derived from the run and
  `seq`, and only the job calls `trace/export.ts` (`factory/` never imports it). Looptrace is never reachable through the tunnel: the spans hold private code.
  The factory reaches LoopTrace only as a customer of the LoopScale Console (`trace/contract.ts`): one base that ends
  in `/v1/lens`, refused at startup otherwise, a console key as a bearer token, and every call is an entry of
  `TRACE_ROUTES`, which `looptrace-openapi.test.ts` checks against a recorded copy of LoopTrace's `openapi.json`
  (`src/test/recorded/`). A new call is a new entry there, and a newer LoopTrace is a newly recorded document.
  The key is chosen by the route, only in `traceHeaders(env, route)` (#1925): a `DELETE` goes with
  `FACTORY_TRACE_DELETE_TOKEN`, a console key that holds only `observability:delete`, and every other call with
  `FACTORY_TRACE_TOKEN` (read and write). With no delete key a `DELETE` is not sent: `TraceDeleteKeyMissing` names
  the variable, and a delete key outside the console prefix stops the factory at startup.
  Looptrace never replaces a span it has seen, so a task's outcome reaches it as one new span per pass on the pass's
  trace (`trace/outcome.ts`, `eval.outcome.label/score/explanation`): the `self-improve` cron reads the outcomes
  that settled (`settleOutcomes` in `trace/outcome-store.ts`) and claims each pass and outcome in `trace_outcome`,
  which is what sends it once, queuing `export-trace` with `outcome` in the same transaction.
  That job also tags the pass's trace (`POST /traces/{traceId}/tags`, `trace/tags.ts`, #1891): `outcome:<label>`,
  `reverted` for a reverted merge, and `config:<sha>` of the newest `configuration_watch` integrated before the pass.
  The same cron tags `reverted` on every pass recorded between a reverted configuration watch's integration and its
  revert, and on its task's last builder pass (`tagRevertedConfigurations` in `trace/tags-store.ts`, once per
  destination in `trace_sent`).
  A pass of a task still `cancelled`, with no other outcome, carries `cancelled` with the reason of its `cancelled`
  stage event and no `eval.outcome.score` (#1847): `trace_outcome.score` holds a placeholder for it, so a reader of
  scores filters by outcome (`isScored`, `SCORED_LABELS`), as `outcomesBefore` in `factory/watch-monitor.ts` does.
  A refusal for the Console's rate limit (a 429, or a 503 with `Retry-After`) is a wait, not a failure (#1906):
  `exportTrace` and `tagTrace` throw `TraceRateLimited`, and `sendUnderLimit` (`trace/rate-limit.ts`) closes the
  destination's gate in `setting` (`trace.rate_limit`, `trace/rate-limit-store.ts`) and queues the same input again
  for after it, under a key of its own, with the attempts it spent in `spent`, so the wait spends none. Every export to
  that destination waits for the gate without sending; once it ends one probes and the others wait `PROBE_GAP_MS` more.
  The job's `defineJob` is `defineTraceExportJob` (`trace/rate-limit-job.ts`), which runs its handler under that gate;
  a `LoopTraceRateLimited` of another route the job calls (an annotation's) closes the gate too.
  What is queued is also recorded per destination, the host of the base (`traceDestination`), in `trace_sent`
  (`trace/sent-store.ts`, #1748). When the factory moves to another LoopTrace, the owner's `POST
/api/panel/trace/resend` (`trace/resend.ts`) queues again a period of at most `CANDIDATE_DAYS`: its passes, then
  their outcomes, verdicts and outcome labels as truth, with the same keys, skipping what that destination already got.
- **A push is sent once per item and device.** `push-attention` reads the inbox and sends each new item
  (`<task id>:<kind>`) to every subscription in `push_subscription`, recording it in `push_sent` until the item leaves
  the inbox (its time moves with every event of its task, so it never makes an item new; one that leaves and comes
  back is sent again); a 404 or 410 deletes the device, any other failure is retried next pass. `push/send.ts` is the only
  module that calls the network and uses the `web-push` package because LoopZero ships no push sender (to be filed on
  `getloopscale/loopzero`). The private VAPID key is never logged or returned. A crash between the push service
  accepting a message and its `push_sent` row can send it twice.
- **Commits carry no co-author trailer.** A repository's commit author (`repository.commit_author`, #1551) is the
  author of every commit the factory makes there: `gitConfig` puts it in `[author]` of the identity file, written
  again before each of the factory's own commits, and `rewriteAuthors` (`factory/commit-author.ts`) gives it to any
  other outgoing commit (a merge the agent made itself) before the push, never to one the integration branch or
  GitHub already has. The App's bot stays committer, and the commits are unsigned, so GitHub shows no Verified badge.
- **Validate at the boundary.** A route validates input with Zod once, then trusts it.
- **Side effects get a human.** A tool that touches the real world is gated with `.approval(...)`
  in `chat.ts`, not with a check buried inside the tool.

## The two context files

|          | `AGENTS.md` (this file)                     | `.loopzero/LOOPZERO.md`             |
| -------- | ------------------------------------------- | ----------------------------------- |
| Audience | agents that **write** this code             | the agent your **users** talk to    |
| Content  | commands, layout, conventions               | product facts, domain vocabulary    |
| Read by  | many tools (root, walks up to the git root) | LoopZero only, this directory       |
| Priority | 10, anything else can override it           | 60, the strongest file-layer source |

Because `LOOPZERO.md` wins conflicts, keep facts there and preferences here.
