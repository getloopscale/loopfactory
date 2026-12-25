import { passSkills } from './skill-catalog'
import { and, eq } from 'drizzle-orm'

import type { Database } from '../db'
import { plan, planItem } from '../db/schema'
import type { GithubApp } from '../github/app'
import type { GithubApi } from '../github/pulls'
import { KnowledgeFeed } from '../knowledge/feed'
import { personaPreamble } from '../agents/prompts/personas'
import { knowledgeRules } from '../knowledge/prompt'
import type { KnowledgeSource } from '../knowledge/source'

import { cloneRepository } from './clone'
import { dropGithubCredential, githubEgress } from './credential-renewal'
import {
  FORBIDDEN_PATHS,
  forbiddenPathsRule,
  type CodingHarness,
  type HarnessResult,
} from './harness'
import { jsonObjects } from './review'
import { ensureBranches, integrationBranch } from './branches'
import { loadRepoConfig, labelsWithRepoChoice } from './repo-config'
import { mergeEgress } from './run-support'
import type { Recipient } from '../knowledge/store'
import { createIsolatedSandbox, type IsolatedSandboxProvider, type SandboxOwner } from './sandbox'

/** More than this is not a plan an owner will read, and each item is a run that costs money. */
export const MAX_ITEMS = 10
const TITLE_MAX = 120
const BODY_MAX = 6_000
const SUMMARY_MAX = 600

export type PlanDraft = {
  summary: string
  items: { title: string; body: string }[]
}

/** What the planning agent is told. It reads the repository and writes nothing. */
export function planPrompt(input: { repo: string; goal: string; knowledgeDir?: string }): string {
  return `${personaPreamble('planner')}
You are planning work for the repository ${input.repo}. The owner wants this:

${input.goal}

Read the repository first: its layout, its conventions, its tests and what is already there. Do not change anything, and do not run anything that writes.

Break the goal into at most ${MAX_ITEMS} GitHub issues, each one a coding agent will implement on its own, in a branch of its own, from the default branch. So:
- Each issue must stand alone: it must not depend on another issue being merged first.
- Each one must be small enough for one pull request.
- Each body says what to build and where, then lists acceptance criteria as behavior someone can check ("the function returns X for Y", "the test for Z passes"), never as effort or file counts.
- Name the files and the existing code the agent should look at when you know them.
The builder has these restrictions:
${forbiddenPathsRule()}
- Do not create or edit GitHub Actions workflows, publish packages, or edit GitHub issues or pull requests.
List each restricted request in leftToPerson, describing what a person must do. Use an empty array if none. Keep this work out of issue titles, bodies and acceptance criteria. Keep independent coding work such as writing tests in issues. If only a person can do the work, return an empty issues array.
${input.knowledgeDir ? `- Keep each issue within the owner's rules; name the rule when it decides how something is built.\n\n${knowledgeRules(input.knowledgeDir)}\n` : ''}
Finish with one JSON object on its own, and nothing after it:

{"summary":"one or two sentences on how you split the work","issues":[{"title":"short imperative title","body":"markdown body"}],"leftToPerson":["work only a person can do"]}
`
}

// Match the object of a change. In "update the issue details page" the object is the
// page, whereas in "update the issue to describe the fix" it ends before "to".
const targetEnd =
  /^(?:$|[.:"]| \(| (?:to|for|on|in|at|from|by|via|using|with|that|which|so|when|as|under|into|named|called|directly|and|or)\b)/
const workflowChange =
  /\b(?:add|set up|setup|create|configure|enable|implement|install|change|edit|update|modify|remove|delete|fix|define|rewrite|replace|rename) (?:an? |the )?(?:new |existing |current )?(github actions(?: [\w-]+){0,3} workflows?|github actions|ci workflows?|workflows?|ci)\b/g
const issueChange =
  /\b(?:edit|update|modify|change|rewrite|rename|close|reopen) (?:an? |the )?(?:(?:title|body|description) of (?:an? |the )?)?(?:github )?(?:(?:issues?|pull requests?|prs?)(?: #\d+)?|#\d+)(?:'s)?(?: (?:title|body|description))?\b/g

function changesWorkflow(text: string) {
  for (const match of text.matchAll(workflowChange)) {
    const purpose = text
      .slice(match.index + match[0].length)
      .replace(/^ (?:ya?ml )?(?:files?|definitions?|configuration|ya?ml)\b/, '')
    if (
      !targetEnd.test(purpose) &&
      !/^ (?:running|triggered|executing|building|testing)\b/.test(purpose)
    )
      continue
    if (/^(?:github actions|ci workflows?)/.test(match[1]) || /\bgithub actions\b/.test(purpose))
      return true
  }
  return false
}

// Read Markdown destinations as paths. Adding a link to a document changes the
// document, while removing the linked file itself changes the repository.
function changesPath(text: string, path: string) {
  for (let i = text.indexOf(path); i !== -1; i = text.indexOf(path, i + path.length)) {
    const before = text.slice(0, i).replace(/(?:https?:\/\/[^\s()]*\/|(?:\.\/)+)$/, '')
    const after = text.slice(i).replace(/^\S+/, '')
    if (
      /\b(?:links? (?:pointing )?to|badges? for|reference to|read|inspect|parse|document|describe|explain|display|show) (?:the )?(?:existing )?(?:file )?$/.test(
        before,
      )
    )
      continue
    if (
      /\buse $/.test(before) &&
      /^ as (?:an? |the )?(?:fixture|example|reference|input|template)\b/.test(after)
    )
      continue
    if (/^ (?:to|from|in) (?:the )?(?:readme\b|docs?\b|documentation\b|\S+\.md\b)/.test(after))
      continue
    return true
  }
  return false
}

function changesIssue(text: string) {
  for (const match of text.matchAll(issueChange)) {
    const rest = text.slice(match.index + match[0].length)
    if (!targetEnd.test(rest)) continue
    if (
      /^ (?:in|on|within|for) (?:the )?(?:[\w-]+ ){0,3}(?:ui|sidebar|panel|page|view|screen|component|widget|dialog|preview|card|table|list|header|modal|form)\b/.test(
        rest,
      )
    )
      continue
    return true
  }
  return false
}

function publishesPackage(text: string) {
  if (/(?:^|\b(?:run|execute|invoke) |: )(?:npm|pnpm|yarn) publish\b/.test(text))
    return (
      / --(?:no-dry-run|dry-run=false)\b/.test(text) ||
      !/ --dry-run(?:=true)?(?:\s|\.?$)/.test(text)
    )
  return /\bpublish(?:es|ing)?\b[^.]*\b(?:packages?|npm|registry)\b/.test(text)
}

function personReason(title: string, body: string) {
  const clauses = `${title}\n${body}`
    .toLowerCase()
    .replace(/[`*]/g, '')
    .replace(/\[([^\]\n]*)\]\(([^)\n]+)\)/g, (_, label: string, url: string) =>
      FORBIDDEN_PATHS.some((prefix) => url.includes(prefix))
        ? /\blink$/.test(label)
          ? `link to ${url}`
          : url
        : label,
    )
    // Carry the verb across a list of deliverables such as "add tests and a CI workflow".
    .replace(
      /\b(add|create|implement) ([^,.;\n]+?) and (?=(?:an? |the )?(?:new )?(?:ci workflow|github actions))/g,
      '$1 $2 and $1 ',
    )
    .split(
      /[\n,;!?]|&&|\|\||\.\s+|\s+(?:and then|then|but|and(?= (?:npm|pnpm|yarn|add|create|edit|update|publish|run|configure)\b))\s+/,
    )
  for (const clause of clauses) {
    const text = clause
      .trim()
      .replace(/^[-+\d.]+ /, '')
      .replace(/\s+/g, ' ')
      .split(/\b(?:do not|don't|never|without|how to)\b/, 1)[0]
      .trim()
    const path = FORBIDDEN_PATHS.find((prefix) => changesPath(text, prefix))
    if (path) return `a change under ${path}`
    if (changesWorkflow(text)) return 'a GitHub Actions workflow'
    if (changesIssue(text)) return 'editing an issue or a pull request on GitHub'
    if (publishesPackage(text)) return 'publishing a package'
  }
}

/** Keep the explanation visible even when the agent uses the entire summary budget. */
function planSummary(summary: string, left: Set<string>) {
  if (!left.size) return summary.slice(0, SUMMARY_MAX)
  const notice = `Left to a person: ${[...left].join('; ')}`
  if (notice.length > SUMMARY_MAX) return notice.slice(0, SUMMARY_MAX - 1) + '…'
  return `${notice}\n\n${summary}`.slice(0, SUMMARY_MAX).trim()
}

/** A draft with only work for a person explains why there are no issues to confirm. */
export function parsePlan(text: string): PlanDraft | undefined {
  for (const candidate of jsonObjects(text).reverse()) {
    let parsed: { summary?: unknown; issues?: unknown; leftToPerson?: unknown }
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (!Array.isArray(parsed.issues)) continue
    const left = new Set<string>()
    if (Array.isArray(parsed.leftToPerson)) {
      for (const entry of parsed.leftToPerson) {
        if (typeof entry === 'string' && entry.trim()) left.add(entry.trim())
      }
    }
    const items: PlanDraft['items'] = []
    for (const issue of parsed.issues) {
      if (typeof issue?.title !== 'string' || typeof issue.body !== 'string') continue
      const title = issue.title.trim()
      const body = issue.body.trim()
      if (!title || !body) continue
      const reason = personReason(title, body)
      if (reason) left.add(`${title.slice(0, TITLE_MAX)} (${reason})`)
      else if (items.length < MAX_ITEMS)
        items.push({ title: title.slice(0, TITLE_MAX), body: body.slice(0, BODY_MAX) })
    }
    if (!items.length && !left.size) continue
    return { summary: planSummary(String(parsed.summary ?? '').trim(), left), items }
  }
  return undefined
}

export type PlanDeps = {
  db: Database
  github: GithubApp
  /** Used to make sure the repository has its integration branch before it is read. */
  api: Pick<GithubApi, 'defaultBranch' | 'branchHead' | 'createBranch'>
  sandbox: IsolatedSandboxProvider
  harness: (labels: string[]) => CodingHarness
  timeoutMs?: number
  /** Where the knowledge base comes from, the same source the runs read. */
  knowledge?: KnowledgeSource
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type PlannerSession = {
  repository: string
  owner: SandboxOwner
  /** Whom the knowledge feed records its deliveries for. */
  recipient: Recipient
  /** Create the integration and release branches when missing. A reader that must write nothing leaves it off. */
  ensureBranches: boolean
  prompt: (knowledgeDir: string | undefined) => string
}

/**
 * The path every read-only agent that studies a repository takes: a sandbox with the firewall, a clone of the
 * integration branch, the knowledge feed and the planner agent. The sandbox is always stopped. Throws on a
 * failure, so each caller records it its own way.
 */
export async function runPlanner(
  deps: PlanDeps,
  session: PlannerSession,
): Promise<{ result: HarnessResult; agentName: string }> {
  const { repository } = session
  let stop: (() => Promise<void>) | undefined
  try {
    const config = await loadRepoConfig(deps.db, repository)
    const agent = deps.harness(labelsWithRepoChoice([], config))
    const { token } = await deps.github.installationToken(repository)
    const integration = integrationBranch(config)
    if (session.ensureBranches) {
      await ensureBranches(deps.api, repository, token, {
        integration,
        release: config.releaseBranch,
      })
    } else if (!(await deps.api.branchHead(repository, token, integration))) {
      throw new Error(`${repository} has no ${integration} branch`)
    }
    const egress = [
      githubEgress(token),
      ...mergeEgress([await agent.egress()]),
      { domain: 'registry.npmjs.org' },
      ...config.egress.map((domain) => ({ domain })),
    ]
    const sandbox = await createIsolatedSandbox(deps.sandbox, {
      owner: session.owner,
      cacheKey: repository,
      timeoutMs: (deps.timeoutMs ?? 15 * 60_000) + 5 * 60_000,
      egress,
    })
    stop = () => sandbox.stop().catch(() => {})
    // Refused before the clone, so no sandbox that would keep the credential reads a byte of the repository.
    if (!sandbox.updateEgress) await dropGithubCredential(sandbox, egress)
    const { repoDir } = await cloneRepository(sandbox.backend, {
      repoUrl: `https://github.com/${repository}.git`,
      ref: integration,
      instanceId: 'plan',
    })
    // The clone was the one step that needed GitHub: the agent reads it with no credential on the firewall.
    await dropGithubCredential(sandbox, egress)
    await agent.prepare?.(sandbox.backend)
    const feed = await KnowledgeFeed.open(
      deps.knowledge,
      sandbox.backend,
      repository,
      session.recipient,
    )
    // Stopping the sandbox stops the feed first, so no copy goes into a sandbox that is gone.
    stop = () =>
      feed
        .attachTo(sandbox)
        .stop()
        .catch(() => {})
    const result = await agent.run(sandbox.backend, {
      cwd: repoDir,
      timeoutMs: deps.timeoutMs ?? 15 * 60_000,
      role: 'planner',
      skills:
        agent.name === 'loopcode'
          ? []
          : await passSkills(deps.db, sandbox.backend, repoDir, repository, 'planner', true),
      // Read-only where the harness starts, not only in the prompt.
      ask: true,
      prompt: session.prompt(feed.dir),
    })
    return { result, agentName: agent.name }
  } finally {
    await stop?.()
  }
}

/**
 * Fails a plan whose `plan-run` job was delivered again because the worker that ran it stopped: the plan says so,
 * and the owner asks again from the panel, as for any failed plan. Only a plan still `planning` changes.
 */
export async function failStoppedPlan(
  db: Database,
  planId: number,
  reason: string,
): Promise<boolean> {
  const failed = await db
    .update(plan)
    .set({ status: 'failed', error: reason, updatedAt: new Date() })
    .where(and(eq(plan.id, planId), eq(plan.status, 'planning')))
    .returning({ id: plan.id })
  return failed.length > 0
}

/**
 * Has an agent read the repository and split the goal into issues. It runs in a sandbox like any other
 * agent, with the same firewall, and what it produces is a draft the owner edits: nothing reaches
 * GitHub from here. A failure is recorded on the plan, never thrown, because a plan is not a task and
 * nobody retries it from a queue.
 */
export async function runPlan(deps: PlanDeps, planId: number): Promise<void> {
  const { db } = deps
  const [row] = await db.select().from(plan).where(eq(plan.id, planId))
  if (!row || row.status !== 'planning') return

  const finish = (values: Partial<typeof plan.$inferInsert>) =>
    db
      .update(plan)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(plan.id, planId))

  try {
    const { result, agentName } = await runPlanner(deps, {
      repository: row.repository,
      owner: { owner: 'plan', planId },
      recipient: { planId },
      ensureBranches: true,
      prompt: (knowledgeDir) => planPrompt({ repo: row.repository, goal: row.goal, knowledgeDir }),
    })
    const cost = result.costUsd ?? 0
    if (result.quota) {
      await finish({
        status: 'failed',
        costUsd: cost,
        error: `the ${agentName} quota ran out: ${result.quota.message}`,
      })
      return
    }
    const draft = result.ok ? parsePlan(result.summary) : undefined
    if (!draft) {
      const why = result.ok
        ? 'the agent did not end with a usable plan'
        : `the agent did not finish: ${result.summary}`
      await finish({ status: 'failed', costUsd: cost, error: why.slice(0, 600) })
      return
    }
    if (!draft.items.length) {
      await finish({ status: 'failed', costUsd: cost, error: draft.summary })
      return
    }
    await db
      .insert(planItem)
      .values(draft.items.map((item, position) => ({ planId, position, ...item })))
    await finish({ status: 'ready', summary: draft.summary, costUsd: cost })
  } catch (error) {
    await finish({ status: 'failed', error: message(error).slice(0, 600) })
  }
}
