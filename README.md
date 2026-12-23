# LoopFactory

**Label a GitHub issue. Get back a pull request that already passed its checks and a review by a
second agent.**

LoopFactory is a software factory: coding agents (Claude Code or Codex) take issues labelled
`factory`, each in an isolated sandbox, and open a pull request only when the checks are green on
the pushed commit and a reviewer approved the change. When an agent needs a decision,
it asks on the issue and waits for someone with write access.

<p align="center">
  <img src="assets/loopfactory-flow.svg" alt="An issue labelled factory runs in an isolated sandbox, a coding agent works on it, checks must pass on the pushed commit and a reviewer must approve before the pull request opens" width="100%">
</p>

Watch a recorded run, from a labelled issue to the release, on the
[LoopFactory page](https://www.getloopscale.com/loopfactory/).

It is open source (Apache-2.0), single-tenant and self-hosted, with support for several projects. LoopScale uses
it on its own repositories, this one included. Built with
[LoopZero](https://github.com/getloopscale/loopzero).

## What works today

- An issue with the `factory` label reaches a pull request. The pull request opens only with green
  checks on the pushed commit and the approval of a reviewer, with up to three rework attempts in
  the same agent session.
- The reviewer is another agent than the builder when you connect both Claude Code and Codex
  (Codex reviews the work of Claude Code, and the other way round). With only one connected, the
  builder's own agent reviews in a fresh session, and the pull request says so instead of calling
  the review independent. The reviewer runs the tests that cover the change and lists them; a
  high-risk change it approved without a passing run goes to a person. The review is also posted
  as a review on the pull request in GitHub.
- Claude Code works with an API key or with a subscription. Codex also completes an issue, as
  builder and as reviewer.
- When the agent needs a decision, it asks on the issue, and the task waits for an answer from
  someone with write access.
- The panel (board, inbox, detail, approve, request changes and retry) shows everything live.
- Every repository has three branches. `workspace` integrates: the factory merges its own pull
  request there, without governance, when the checks pass and the review approves. `develop` is the
  pre-release: it advances on every integration, with a pre-release tag. `main` is the release, a
  promotion of `develop` made by a human from the panel or by an agent, according to
  `FACTORY_RELEASE_MODE`.
- After a release, a watcher looks at the checks of the merge on `main` and, if they turn red, opens
  a revert pull request that the factory never merges.
- The Health page shows the cost per run and what the supervisor found wrong (`stalled`,
  `orphaned`).

## Before you start

You need Node 22.12 or later, pnpm 12 (`corepack enable` gives you the version the repository pins)
and Docker for the local Postgres.

The panel runs with none of the accounts below, and its Setup page says which one is missing. A
task needs them all:

| For                      | You need                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Reading issues, pushing  | A GitHub App you register for your account or organization with `pnpm github-app:setup`                                              |
| Receiving the issues     | A public URL for the webhook, such as a Cloudflare Tunnel, and `GITHUB_WEBHOOK_SECRET`                                               |
| Running the agents       | A sandbox: Vercel Sandbox by default (`VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`); `.env.example` lists the other options |
| Writing the code         | Claude Code (`ANTHROPIC_API_KEY` or a subscription token) or Codex (an OpenAI key or a ChatGPT login)                                |
| "Help me say it" buttons | `ANTHROPIC_API_KEY`                                                                                                                  |

The agents and the sandboxes are billed by their providers; the Health page shows what each run
cost. To see a task run before you have any of these accounts, finish the quick start and press
"Watch the sample run" on the Setup page: it replays a recorded task, from the issue to the release.

## Quick start

```bash
git clone https://github.com/getloopscale/loopfactory.git loopfactory && cd loopfactory
pnpm install
docker compose up -d                 # Postgres 17 on port 54329 (127.0.0.1 only)
cp .env.example .env                 # DATABASE_URL already points at Compose
```

Set `FACTORY_PANEL_TOKEN` and `FACTORY_PANEL_SECRET` in `.env`, each at least 32 characters
(`openssl rand -base64 36`). Without them the panel refuses everyone. Then:

```bash
pnpm db:migrate
pnpm dev
```

Open `http://localhost:3000` (the next free port when 3000 is taken; the terminal says which) and
sign in with your `FACTORY_PANEL_TOKEN`. To sign in with GitHub or Google instead, set the
`FACTORY_PANEL_URL`, `FACTORY_OWNER_*` and `FACTORY_*_OAUTH_*` lines of `.env.example`: only the
accounts listed there get in. The panel follows your browser's language, English or Portuguese.

| Route             | Response                                                            |
| ----------------- | ------------------------------------------------------------------- |
| `GET /api/health` | 200 whenever the process is up                                      |
| `GET /api/ready`  | 200 when Postgres answers, 503 when it does not (reason in the log) |

`/api/health` also names the commit the build was made from (`commit`, written by `pnpm build`; `null` when it
was built outside a git checkout). A release check round runs only on a staging that names its tag's commit, and
the round moves the staging checkout to that tag first: fetch, check out, install, build, migrate the staging
database and restart the staging unit (the variables are in `.env.example`). Once staging serves the commit, the
round signs in with `FACTORY_RELEASE_CHECK_STAGING_TOKEN` and reads staging's own Setup (`GET /api/panel/setup`):
when it reports the GitHub App, the webhook secret or the sandbox missing, the round ends `incomplete` with what
Setup said, and no agent runs. It then reads staging's Repositories list (`GET /api/panel/repositories`): unless
one of the repositories named in `FACTORY_RELEASE_CHECK_REPOSITORIES` (any repository, when none is named) is
listed and reachable by staging's App, the round ends `incomplete` the same way, since no journey could open an
issue. Staging needs its own GitHub App installed on the test repositories named in
`FACTORY_RELEASE_CHECK_REPOSITORIES`, its own `GITHUB_WEBHOOK_SECRET` and a working sandbox, set in the staging
checkout's `.env.local`; after a change, its Repositories page lists the test repositories and Setup shows them
as set.

### Automatic production deployment

The production server checks the newest ten version tags (`vMAJOR.MINOR.PATCH`, by version) every
minute. It gates them oldest first and deploys the newest one whose gate passed on the commit its tag
points at now and that contains the current build. A pass that cannot read the tags, a commit or a
comparison (a refusal for the rate limit included) does nothing
and says why on Health; the next pass reads again. A gate has 15 minutes
including installation and build. The long release check keeps its own staging instance and files
reproduced findings independently.

The gate needs a browser sandbox on the production server. Set `FACTORY_SANDBOX=docker`
with Docker available, or `FACTORY_SANDBOX=e2b` with `E2B_API_KEY` and the browser template
built by `pnpm e2b:template --browser`. The default Vercel provider cannot run the browser
image. The release waits for configuration and remains eligible on the next pass.

1. Create a second staging checkout with its own database and a dedicated HTTPS host reachable
   by the browser sandbox. Give its `.env.local` a separate `DATABASE_URL`, `FACTORY_PANEL_TOKEN`
   and `FACTORY_PANEL_SECRET`. Use a staging database with at least one non-sensitive task visible
   on the engineering board. The gate opens that task and checks the queue, which may be empty.
2. Fill in `@ROOT@` and `@NODE_BIN@` in `ops/systemd/aifactory-gate.service` and install it as
   `~/.config/systemd/user/aifactory-gate.service`. Route the gate host to loopback port 3200.
   The gate installs, builds, migrates, checks migrations and restarts this service. It uses the
   staging remote configured for release checks, defaulting to the checkout's origin.
3. On production set `FACTORY_GATE_DIR`, `FACTORY_GATE_URL` and `FACTORY_GATE_TOKEN` from that
   checkout and panel. Leave the existing `FACTORY_RELEASE_CHECK_STAGING_*` values for long rounds.
   On the production server and workers set `FACTORY_GATE_DATABASE` and
   `FACTORY_RELEASE_CHECK_STAGING_DATABASE` to the corresponding staging URLs without credentials
   (for example `postgres://localhost:54329/gate` and `postgres://localhost:54329/staging`).
   Each deployment checks its own database against that identity. Without a peer identity,
   isolation depends on reading the other checkout's `.env.local`.
   Use `FACTORY_SELF_DEPLOY_MODE=trial` to exercise staging without restarting production.
4. After checks pass, install the updated production service template with its existing paths,
   run `systemctl --user daemon-reload` and restart the production server. Its default is `auto`.
   An explicit `.env.local` setting wins, so remove a trial override or set it to `auto`.
   Use `off` to stop new gates and deploys. Pending results still settle.

On Health, compare the served commit with the latest attempt and the release tag. Workers stop
accepting jobs and have two minutes to finish. Interrupted jobs follow their existing stopped-work
rules when their leases expire. A failed health check rolls production back and verifies the previous
commit. A rolled-back tag requires manual intervention to deploy again.

### Running staging as one service

Use `ops/systemd/aifactory-staging.service` for a staging host with a single service. It runs the panel,
crons and one job worker together, taking one job at a time. The production `aifactory.service` leaves
every job to separate workers, so using that unit alone lets requests appear in Cockpit but leaves
them queued in intake.

1. Fill in `@ROOT@` with the absolute staging checkout path and `@NODE_BIN@` with the directory containing
   Node and pnpm. For `@STAGING_PORT@`, use loopback port 3100 unless the staging proxy uses another port.
   Install the filled-in unit as `~/.config/systemd/user/aifactory-staging.service` on the staging host.
2. Set a dedicated staging `DATABASE_URL` in that checkout's `.env.local`. The file can override `PORT`.
   Remove `FACTORY_JOBS=off` and leave `FACTORY_JOBS` unset so the worker runs. Remove `FACTORY_SERVER_ONLY=1`
   and `FACTORY_WORKER_ONLY=1` too, although the service overrides both at startup even if set in the file.
3. Set `FACTORY_RELEASE_CHECK_STAGING_SERVICE=aifactory-staging.service` on the factory running release
   checks. The deploy restarts the installed unit without copying the template. Once staging is built
   and migrated, run the following as the staging user.

```bash
systemctl --user daemon-reload
systemctl --user enable aifactory-staging.service
systemctl --user restart aifactory-staging.service
journalctl --user -u aifactory-staging.service -n 50
```

Look for `worker polling` in the latest startup log. A restart waits for active work to finish.

Before running a round, check that staging's own Setup page is ready. Two items need the staging host itself.

- **Webhook secret.** Put `GITHUB_WEBHOOK_SECRET` in the staging checkout's `.env.local`, with the secret of the
  GitHub App whose webhook points at staging (never the production App's, and never a new random one unless you
  set the same value in that App's settings). Keep the file readable only by the unit's user (`chmod 600`), never
  pass the secret on a command line, and restart the unit (`systemctl --user restart aifactory-staging.service`).
- **Sandbox.** With `FACTORY_SANDBOX=docker`, the Docker daemon must answer the unit's user: `docker info` run as
  that user succeeds (start the daemon, or add the user to the `docker` group and log in again). With `e2b` or
  Vercel, the provider's variables go in the same `.env.local`.

Setup then shows both as ready; a delivery GitHub redelivers from the App's settings gets a 2xx.

Last, enable a test repository: on staging's Repositories page, press Refresh, then enable one of the
repositories named in `FACTORY_RELEASE_CHECK_REPOSITORIES` (the App reaches it, but a labelled issue becomes a task
only in an enabled repository). To check, open an issue there with the `factory` label: a task for it appears on
staging's panel. With a free sandbox and no earlier work, confirm the task leaves intake and reaches the sandbox
stage in Cockpit. If the queue stays idle, check `journalctl --user -u aifactory-staging.service` for startup
errors and the panel for a stopped line, a coordinator hold or a sandbox provider pause before restarting
anything. Setup counts the enabled repositories but does not name them, so check the test repository on the
Repositories page itself.

To verify job processing with a free sandbox and questions enabled, create work with **Start now** selected.
Ask for a README welcome line whose exact wording the owner must choose. Within 20 minutes, check that the task
leaves intake and the wording question appears on the issue and in the inbox. Reply on the issue, then verify
that the inbox question clears and the pull request uses the supplied wording.

The end to end tests, the evals and `pnpm e2b:template` read `.env.local` instead of `.env`.

## Register the GitHub App

```bash
GITHUB_TOKEN=$(gh auth token) pnpm github-app:setup    # APP_OWNER=<organization> for an App your organization owns
```

Open the address it prints in a browser signed in to GitHub and press "Create GitHub App". The private
key goes to `.secrets/<name>.pem` and the `GITHUB_APP_*` variables and `GITHUB_WEBHOOK_SECRET` to `.env.<name>`,
both ignored by git; move every line of it into `.env`, the webhook secret included, restart the factory and install
the App from the Repositories page.
`WEBHOOK_URL` sets the webhook when the factory already has a public address; without it the webhook
starts inactive and you set it in the App's settings later. `GITHUB_TOKEN` is only used to read the App's bot user; without it GitHub may refuse that read, and the
command then prints how to fill `GITHUB_APP_BOT_USER_ID` yourself.

A staging panel needs a GitHub App of its own, or its Repositories page says the App is not connected and a
release check round cannot enable a repository. Run the command again from the staging checkout with a name of
its own (production's App and key stay production's), move every line of `.env.<name>`, the `GITHUB_APP_*` ones
and `GITHUB_WEBHOOK_SECRET`, into that checkout's `.env.local` (the file the staging deploy reads), with `GITHUB_APP_PRIVATE_KEY_PATH` pointing to a key the
staging service's user can read, restart the staging unit, and install the App from staging's Repositories page
on the test repositories named in `FACTORY_RELEASE_CHECK_REPOSITORIES`. Staging's Setup page then stops asking
for the App, and Refresh lists those repositories.

## First steps, from the panel

1. On the Setup page, press "Watch the sample run" to see a recorded task go from the issue to the
   release, with nothing connected.
2. The Setup page shows what is missing and takes you to the page that fixes it.
3. In Repositories, the "Install on GitHub" button opens GitHub, where you choose the account or the
   organization and what the App can reach, and the panel notices when the installation finishes.
   Enable the repositories the factory may work on and adjust the checks, the domains and the
   agents of each one. When you enable a repository, the doctor examines it and says what blocks
   it (Issues turned off, silent CI, a required check with no counterpart in the factory), with the
   repair and the link.
4. In Plans, write the goal, review the issues the agent proposes and create them, started or not.
5. The New job button on the board opens a single issue.
6. Follow the work on the board, approve, request changes and release.

Every text box has a "Help me say it" button (or "Set this up for me", on a repository's checks):
say what you want in your own words and the assistant writes what the factory needs. Nothing
changes until you press "Use this".

## Running it for real

The production systemd user units in `ops/systemd/` include `aifactory.service`, one `aifactory-worker@<n>` per run at once,
a Cloudflare Tunnel and a daily backup (`pnpm backup`). Fill in `@ROOT@`, `@HOME@`, `@NODE_BIN@` and
`@CLOUDFLARED@`, copy them to `~/.config/systemd/user` and enable them. A first install runs `pnpm db:migrate`
before it starts them, since no process migrates on start (`pnpm db:check`). `pnpm deploy:local` installs,
builds, backs up, migrates and restarts them.

## Commands

```bash
pnpm dev                # development server
pnpm build && pnpm start
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test               # unit
pnpm test:integration   # needs Postgres and DATABASE_URL exported
pnpm test:e2e           # real GitHub, Vercel Sandbox and Postgres; needs .env.local
FACTORY_LIVE=1 pnpm test:e2e -t "real agent"   # with the real Claude Code; costs cents
pnpm db:generate        # drizzle-kit: generates migrations from the schema
pnpm db:migrate
pnpm github-app:setup   # register the factory's GitHub App through GitHub's manifest flow
pnpm backup             # dump the database into ~/backups/aifactory; pnpm backup:check restores the newest one
pnpm e2b:template       # build the E2B sandbox template from ops/sandbox/Dockerfile (--browser for the browser one)
```

The integration tests fail when `DATABASE_URL` is not set. A suite skipped in silence would pass
for green. They never run on the factory's database: a setup file points the suites at
`<name>_test` on the same server, which is created automatically, because they truncate the tables
and the real database holds the tasks.

## Structure

```
src/app/              the panel interface (React, file routing)
src/server/
  db/                 Postgres: config, pool, Drizzle schema and health probe
  ingest/             decision on each GitHub delivery and persistence of ingress and task
  factory/            running a task: isolated sandbox, agent, push of factory/<n>, stages
  github/             GitHub App authentication and issue reading
  panel/              queries, actions, session and events of the panel
  crons/              poll-answers (answers), watch-main (watcher of main) and supervise (health)
  routes/             HTTP routes (health, ready, webhooks/github)
src/shared/           contracts that the server and the interface read
drizzle/              migrations generated by drizzle-kit
ops/                  the sandbox image and the systemd units
.loopzero/            agent context (LOOPZERO.md, rules, personalities), versioned
loopzero.config.ts    LoopZero configuration, including the `storage` block
```

## Context for agents

`AGENTS.md` describes the code for whoever writes it. `.loopzero/LOOPZERO.md` describes the product
for the agent that talks to users. The second one is still the scaffold text, because the factory
has no agent.
