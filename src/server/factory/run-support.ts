import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

import { FACTORY_SIGNATURE } from '../../shared/personas'
import type { RiskAssessment } from '../../shared/panel'
import { describeSize, type ChangeSize } from './change-size'
import { renderRisk } from './risk'
import type { EgressRule } from './sandbox'
import type { CheckResult } from './evidence'
import {
  MAX_ATTEMPTS,
  renderFindings,
  renderTests,
  type Finding,
  type ReviewVerdict,
  type TestRun,
} from './review'
import type { RunResult } from './run-types'
import { quotaResumesAt } from './quota-reset'
import type { GithubStep } from './credential-renewal'
import { plain } from './public-text'
import { outcome, type Facts, type TransitionEvent } from './transitions'

/** A request to wait for the owner is a condition on integration, independent of the review verdict. */
export function requestsOwnerApproval(issue: { title: string; body: string }): boolean {
  const ownerApproval =
    /\b(?:owner(?:['’]s)? (?:for )?(?:explicit )?approval|owner (?:(?:must|needs to|to) )?(?:explicitly )?approves?|owner (?:has|must have) (?:explicitly )?approved|approval from (?:the )?(?:repository )?owner)\b/i
  const mergeCondition =
    /\b(?:(?:do not|don['’]t|never) merge\b.{0,100}?\b(?:until|without)|(?:only merge|merge(?: [\w./-]+){0,4} only)\b.{0,100}?\b(?:after|when|once|with))\b/i
  const ask =
    /\b(?:wait for|request|requires?|needs?|ask(?: for)?|seek|obtain|get|over for|make sure|ensure|(?:do not|don['’]t|never) skip) (?:the )?(?:explicit )?(?:repository )?$/i
  const required =
    /\b(?:owner approval (?:is )?(?:required|needed|mandatory)|owner (?:must|needs to) (?:have )?(?:explicitly )?approved?)\b/i
  const description =
    /^(?:please )?(?:document|explain|describe|write|add|edit|change (?!requires?|needs?)|update|include|mention|tell|remind)\b|\b(?:(?:ask|tell|remind|instruct) (?:the )?\w+ to|how to|instructions for|example of|documentation (?:on|about|for))\b/i
  const waived =
    /\b(?:no need to|no (?:explicit )?(?:repository )?owner approval|(?:never|not|no longer|don['’]t|doesn['’]t) (?:need|wait|request|require|ask|obtain|get|hand|seek))\b/i
  const timing =
    /\b(before|after|once) (?:(?:you )?merg(?:ing|e)|the merge|(?:the |this )?(?:pr|pull request|change|it) (?:merges|(?:is|has been) merged))\b/i

  const afterMerge = (clause: string) => {
    const when = timing.exec(clause)
    return when !== null && when[1].toLowerCase() !== 'before'
  }

  const requestsApproval = (clause: string) => {
    const owner = ownerApproval.exec(clause)
    if (!owner) return false
    const prefix = clause.slice(0, owner.index)
    if (description.test(prefix) || waived.test(clause)) return false
    const condition = mergeCondition.exec(prefix)
    if (condition) {
      const remaining = prefix.slice(condition.index + condition[0].length)
      return !/\bwithout (?:requiring |waiting for |getting |seeking )?(?:the )?(?:explicit )?(?:repository )?$/i.test(
        remaining,
      )
    }
    if (afterMerge(clause)) return false
    if (ask.test(prefix) || required.test(clause.slice(owner.index))) return true
    if (/\bhave (?:the )?(?:repository )?$/i.test(prefix) && /approve$/i.test(owner[0])) return true
    return /^(?:the )?(?:repository )?owner approval before (?:you )?merg(?:e|ing)(?: (?:the |this )?(?:pull request|pr|it))?$/i.test(
      clause,
    )
  }

  // Treat line wrapping as whitespace. A new directive after a completed editing
  // request can also start on its own line, without a full stop or conjunction.
  const directive =
    /^(?:note|please|before|after|do|don['’]t|never|only|merge|wait|ask|require|request|have|seek|obtain|get|hand|make sure|ensure|document|explain|describe|update|add|notify|(?:the )?(?:repository )?owner (?:must|needs|approval (?:before|is|required)))\b/i
  const continuation =
    /(?::|\b(?:to|for|should|must|can|and|not|about|on|the|a|an|this|with|that|request|require|ask|get|requesting|explain|document|describe|merge|only|before|after))$/i
  const sentenceRequiresApproval = (sentence: string) => {
    const text = sentence.replace(/\n/g, ' ')
    let start = 0
    let merged = false
    for (const match of sentence.matchAll(/[,—–]|\b(?:then|but|and)\b|\n|$/gi)) {
      const clause = text.slice(start, match.index).trim()
      const end = match.index + match[0].length
      if (match[0] === '\n' || /^and$/i.test(match[0])) {
        const next = text.slice(end).trimStart()
        if (!directive.test(next)) continue
        if (match[0] === '\n' && (!description.test(clause) || continuation.test(clause))) continue
        // A coordinated step in instructions for readers belongs to the edit.
        if (
          description.test(clause) &&
          (/\b(?:instructions for|to (?:tell|remind|mention|say)) (?!…).+/i.test(clause) ||
            (/^and$/i.test(match[0]) && /\bhow to\b/i.test(clause) && /^merge\b/i.test(next)))
        )
          continue
      }
      start = end
      if (!merged && requestsApproval(clause)) return true
      if (
        /^(?:please )?merge\b/i.test(clause) ||
        (/^(?:after|once)\b/i.test(clause) && afterMerge(clause))
      )
        merged = true
      if (/^but$/i.test(match[0])) merged = false
    }
    return false
  }

  // Quotes alone can emphasize an instruction. Mask only text supplied as
  // the content of an edit, including punctuation and soft wraps inside it.
  const literal = /"[^"]*"|“[^”]*”|‘[^’]*’|`[^`]*`|(?<!\w)'[^']*'(?!\w)/g
  return [issue.title, issue.body].some((text) =>
    text
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n\s*/g, '\n')
      .replace(literal, (quote: string, offset: number, source: string) => {
        const prefix =
          source
            .slice(Math.max(0, offset - 256), offset)
            .split(/[!?;,]|\.(?=\s)|\b(?:then|but|and)\b/i)
            .at(-1)
            ?.trim() ?? ''
        const edit = prefix.replace(/\s+/g, ' ')
        if (/\b(?:say|read|insert|example):?$/i.test(edit)) return '…'
        const line = prefix.lastIndexOf('\n')
        if (
          line >= 0 &&
          directive.test(prefix.slice(line + 1)) &&
          !continuation.test(prefix.slice(0, line))
        )
          return quote
        return description.test(edit) ? '…' : quote
      })
      .replace(/\n\s*(?:[-*+]|\d+\.)\s+/g, '; ')
      .split(/[!?;]|\.(?=\s|$)/)
      .some(sentenceRequiresApproval),
  )
}

export const INSTANCE = 'work'
export const GITCONFIG = '/tmp/factory.gitconfig'
export const COMMIT_MESSAGE = '/tmp/factory-commit-message.txt'

/**
 * The reworks a run gives failing checks, counted apart from the review's rounds: a run whose first commits
 * failed the checks still gets every review round `reviewAllowsRework` grants (#347).
 */
export const MAX_CHECK_REWORKS = MAX_ATTEMPTS - 1

/** Thrown inside a stage so the run can report which stage failed. */
export class StageFailure extends Error {}

/**
 * The sandbox has too little time left for what the run would start next, so the run stops before starting it.
 * The reason starts with `NO_TIME_LEFT`, which the coordinator reads as a run out of time.
 */
export class OutOfSandboxTime extends StageFailure {}

/** The agent asked a person something and the run is parked: not a failure, and not done. */
export class Asked extends Error {
  constructor(readonly result: RunResult) {
    super('waiting for an answer')
  }
}

/**
 * The checks the work failed on fail on the head of the integration branch too: the failure is the base's, and
 * no rework of this task fixes it. The task waits and runs again on its own (#219).
 */
export class BaseRed extends StageFailure {
  constructor(
    readonly checks: string[],
    readonly baseSha: string,
    integration: string,
  ) {
    const names = checks.map((name) => `"${name}"`).join(', ')
    super(
      `${names} ${checks.length === 1 ? 'fails' : 'fail'} on ${integration} at ${baseSha.slice(0, 7)} too, so the failure is the base's, not this work's; the task runs again on its own later`,
    )
  }
}

/**
 * Merging the integration branch into the work branch with no agent (`Run.mergeBase`) conflicted: the branch is
 * as it was, and the files are named so the coordinator can send the merge to the agent.
 */
export class BaseConflict extends StageFailure {
  constructor(
    readonly branch: string,
    readonly files: string[],
    merging: string,
    into: string,
  ) {
    super(
      `merging ${merging} into ${into} conflicts in ${files.join(', ')}, which a person resolves`,
    )
  }
}

/** The agent's account is out of quota. It is recorded as such, because waiting fixes it. */
export class QuotaStop extends StageFailure {
  constructor(
    message: string,
    readonly resetsAt?: string,
  ) {
    super(message)
  }
}

/**
 * What a quota stop leaves in the failure: the agent's own words for when it comes back, and the instant
 * they mean, read against the moment it failed. A reader later cannot rebuild the instant: it would have to
 * guess the zone and the day.
 */
export function quotaDetail(stop: QuotaStop, failedAt: Date) {
  const resumes = quotaResumesAt(stop.resetsAt, failedAt)
  return {
    quota: true as const,
    resetsAt: stop.resetsAt,
    ...(resumes ? { resumesAt: resumes.toISOString() } : {}),
  }
}

/**
 * One list of firewall rules from several agents. A domain two agents share must be signed the same
 * way by both, because the firewall holds one rule per domain.
 */
export function mergeEgress(lists: EgressRule[][]): EgressRule[] {
  const byDomain = new Map<string, EgressRule>()
  for (const rule of lists.flat()) {
    const known = byDomain.get(rule.domain)
    if (known && JSON.stringify(known.headers ?? null) !== JSON.stringify(rule.headers ?? null)) {
      throw new Error(`two agents sign ${rule.domain} differently`)
    }
    byDomain.set(rule.domain, rule)
  }
  return [...byDomain.values()]
}

/**
 * Where the git directory of the factory's own fetch, push and ls-remote for a checkout goes: one per checkout,
 * under this folder. It holds a config of its own (empty) and links to the checkout's objects, refs and
 * `FETCH_HEAD`, so what they fetch lands in the checkout while nothing written in the checkout's `.git/config` (a
 * remote URL, an `insteadOf`, a hook, a helper) decides what they run: the agent can write that file, and these
 * steps run with the GitHub credential on the firewall.
 */
export const NETWORK_GIT_ROOT = '/tmp/factory-git'

/**
 * What a git step that reaches GitHub runs as. `prepare` is a local command, run before the credential goes on:
 * it builds the step's git directory afresh for `repoDir`, with HEAD copied from the checkout. `git` is the prefix
 * of the step itself: no system or global config, the hooks off, and `origin` set to `url` on the command line,
 * the one place it is read from.
 */
export function networkGit(repoDir: string, url: string): { prepare: string; git: string } {
  const net = shellEscapePosix(`${NETWORK_GIT_ROOT}${repoDir.startsWith('/') ? '' : '/'}${repoDir}`)
  const dotGit = `${repoDir}/.git`
  const link = (name: string) => `ln -s -- ${shellEscapePosix(`${dotGit}/${name}`)} ${net}/${name}`
  const prepare = [
    `rm -rf -- ${net}`,
    `mkdir -p -m 700 -- ${net}`,
    ...['objects', 'refs', 'packed-refs', 'shallow', 'FETCH_HEAD'].map(link),
    `cp -- ${shellEscapePosix(`${dotGit}/HEAD`)} ${net}/HEAD`,
    `: > ${net}/config`,
  ].join(' && ')
  const settings = [
    'core.bare=true',
    'core.hooksPath=/dev/null',
    'gc.auto=0',
    'maintenance.auto=false',
    'protocol.ext.allow=never',
    `remote.origin.url=${url}`,
  ]
  const git = `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_DIR=${net} git ${settings
    .map((setting) => `-c ${shellWord(setting)}`)
    .join(' ')}`
  return { prepare, git }
}

/** A word as the shell reads it: as it is when it holds nothing a shell treats specially, quoted otherwise. */
const shellWord = (word: string) => (/^[\w.,/:=@+-]+$/.test(word) ? word : shellEscapePosix(word))

/** The URL the factory's own git uses for `repository` on GitHub. */
export const githubUrl = (repository: string) => `https://github.com/${repository}.git`

const PUSH_ATTEMPTS = 6

/**
 * Pushes the same commit up to six times, waiting twice as long after each failure (5, 10, 20, 40 and 80
 * seconds with the default delay). GitHub now and then answers a push with an internal error
 * (`fatal error in commit_refs`, a 500), and during an incident it keeps doing so for minutes: giving up
 * after a few seconds threw away a whole agent run for something that passes by itself. The push is
 * idempotent: it sends one commit to one branch the run created. Only the push is retried. `online` attaches the
 * GitHub credential for each attempt alone, so the waits between them run without it.
 */
export async function pushWithRetry(
  backend: SandboxBackend,
  command: string,
  delayMs: number,
  online: GithubStep = (step) => step(),
) {
  for (let attempt = 1; ; attempt++) {
    try {
      // Each attempt has the credential for itself: the wait before the next one runs without it.
      return await online(() => must(backend, command))
    } catch (error) {
      if (attempt >= PUSH_ATTEMPTS) throw error
      await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** (attempt - 1)))
    }
  }
}

export async function must(backend: SandboxBackend, command: string) {
  const result = await backend.execute(command)
  if (result.exitCode !== 0) {
    const output = (result.stderr || result.stdout).trim().slice(-500)
    throw new StageFailure(`\`${command}\` exited ${result.exitCode}: ${output}`)
  }
  return result
}

export type StoredCheck = Pick<CheckResult, 'name' | 'command' | 'passed' | 'durationMs' | 'output'>

export function checkSummary(rows: StoredCheck[]): string {
  return rows
    .map((r) => `- ${r.passed ? 'passed' : 'failed'}: \`${r.command}\` (${seconds(r.durationMs)})`)
    .join('\n')
}

/** The panel's origin from `FACTORY_PANEL_URL`, or nothing when it is unset or not an http(s) address. */
function panelOrigin(): string | undefined {
  const raw = process.env.FACTORY_PANEL_URL?.trim()
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

/**
 * One markdown bullet for each stored file, its name as inline code: the name came from the sandbox, so it is never
 * link text of its own. With `FACTORY_PANEL_URL` set the code span is linked to the file on the panel (the address
 * is built from the numbers, never from the name).
 */
export function artifactLinks(files: { id?: number; path: string }[], taskId?: number): string[] {
  const origin = panelOrigin()
  return files.map((f) => {
    const name = f.path.replace(/\s+/g, ' ')
    const longest = Math.max(0, ...(name.match(/`+/g) ?? []).map((r) => r.length))
    const fence = '`'.repeat(longest + 1)
    const code = `${fence} ${name} ${fence}`
    return origin && taskId !== undefined && f.id !== undefined
      ? `- [${code}](${origin}/api/panel/tasks/${taskId}/artifacts/${f.id})`
      : `- ${code}`
  })
}

/**
 * The decisions a person can take on a handed-over task, each with the name the panel's button has
 * (`taskActions` in `app/lib/copy/en.ts`, which `run-support.test.ts` keeps in step). `transitions.ts` says which
 * of them the task's stage allows.
 */
export const HANDOFF_DECISIONS: readonly { event: TransitionEvent; label: string; does: string }[] =
  [
    {
      event: 'approve',
      label: 'Approve this commit',
      does: 'the factory takes this commit to the integration branch',
    },
    {
      event: 'request_changes',
      label: 'Ask for changes',
      does: 'the agent continues from its branch with your note',
    },
    {
      event: 'merge_base_by_owner',
      label: 'Merge the integration branch',
      does: "the factory brings the integration branch into the task's branch",
    },
    {
      event: 'retry',
      label: 'Try again',
      does: 'the branch and its pull request are deleted and the task starts over',
    },
    {
      event: 'resolve',
      label: 'Resolved another way',
      does: 'you say where the issue was resolved, and the task is marked delivered',
    },
  ]

/**
 * The comment on the issue when a run hands its work to a person: why, where the work is, what the reviewer still
 * found, and the decisions the owner can take on the task in the panel, only those `outcome()` allows for its facts
 * (#1096). For a public issue by an untrusted author (`untrusted`), what came from an agent goes through `plain()`;
 * the decisions and the panel's address are the factory's own text, built from numbers.
 */
export function handoffComment(input: {
  taskId: number
  facts: Facts
  headline: string
  reason: string
  pullRequestUrl: string
  /** The reviewer's findings, or its summary when it listed none. */
  findings: Finding[]
  summary: string
  untrusted?: boolean
}): string {
  const safe = (text: string) => (input.untrusted ? plain(text) : text)
  const allowed = HANDOFF_DECISIONS.filter(
    (decision) => outcome(input.facts, decision.event).kind === 'action',
  )
  const origin = panelOrigin()
  const where = origin
    ? `the panel, on task ${input.taskId}: ${origin}/tasks/${input.taskId}`
    : `the panel, on task ${input.taskId}`
  return [
    `${input.headline}: ${safe(input.reason)}.`,
    '',
    `Its work is in the draft pull request ${input.pullRequestUrl}, with the checks that passed and what the reviewer still found.`,
    '',
    safe(input.findings.length > 0 ? renderFindings(input.findings) : input.summary),
    ...(allowed.length > 0
      ? [
          '',
          `What you can decide, in ${where}`,
          '',
          ...allowed.map((d) => `- **${d.label}**: ${d.does}.`),
        ]
      : []),
  ].join('\n')
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

/**
 * How a review is named. "Independent" only when another agent than the builder's reviewed it (#1179); the
 * builder's own agent in a fresh session is named as such, since it shares the builder's blind spots.
 */
export function reviewLabel(reviewer: string, builder?: string): string {
  if (builder === undefined || builder === reviewer) {
    return `Review by ${reviewer}${builder === undefined ? '' : ", the builder's own agent in a fresh session"}`
  }
  return `Independent review by ${reviewer} (the builder was ${builder})`
}

/** The tests the reviewer ran, or a line saying it listed none, so an approval without them shows. */
export function testsSection(tests: TestRun[] | undefined): string[] {
  if (tests === undefined || tests.length === 0) return ['', 'The reviewer listed no test it ran.']
  return ['', 'Tests the reviewer ran:', '', renderTests(tests)]
}

/**
 * The review as it is recorded on the pull request in GitHub (#1180): who reviewed, the verdict, the tests it ran
 * and what it found. It is posted as a review on the reviewed commit, so it shows in the pull request's reviews
 * and not only in its description.
 */
export function reviewRecord(input: {
  reviewer: string
  builder?: string
  attempt: number
  outcome: ReviewVerdict
}): string {
  const { outcome } = input
  return [
    `${reviewLabel(input.reviewer, input.builder)}, attempt ${input.attempt}: ${outcome.verdict}. ${outcome.summary}`,
    ...testsSection(outcome.tests),
    ...(outcome.findings.length > 0 ? ['', renderFindings(outcome.findings)] : []),
    '',
    FACTORY_SIGNATURE,
  ].join('\n')
}

export function pullRequestBody(input: {
  issueNumber: number
  /** How the body names the item when it is not a GitHub issue: a link to the tracker. */
  item?: string
  sha: string
  rows: StoredCheck[]
  agentSummary: string
  review: { reviewer: string; attempt: number; outcome: ReviewVerdict; builder?: string }
  handoff?: string
  /** The plan the builder wrote before it changed anything, as markdown. */
  plan?: string
  repository?: string
  /** The files the checks wrote for this commit, named; the panel's address is never written here. */
  artifacts?: string[]
  /** The task whose page on the panel holds them. */
  taskId?: number
  /** The size of the change at the reviewed commit. */
  change?: ChangeSize
  /** The risk of the change at the reviewed commit, with its reasons (#470). */
  risk?: RiskAssessment
  /** What a read-only lens still found after its one send-back (`Run.lensed`): notes, never a block. */
  lensNotes?: Finding[]
}): string {
  const { review } = input
  const remaining = review.outcome.findings
  const plan = input.plan
    ? ['<details><summary>Plan</summary>', '', input.plan, '', '</details>', '']
    : []
  return [
    // No closing keyword: where the integration branch is the repository's default one, GitHub would close
    // the issue at integration. The factory closes it when a release ships the change, naming the version.
    `For ${input.item ?? `#${input.issueNumber}`}. The factory closes the issue when a release ships this change.`,
    '',
    ...(input.handoff ? [`**This needs a person:** ${input.handoff}.`, ''] : []),
    `Checks the factory ran on \`${input.sha.slice(0, 7)}\`:`,
    '',
    checkSummary(input.rows),
    '',
    ...(input.artifacts && input.artifacts.length > 0
      ? [
          `Files the checks wrote, in the page of task #${input.taskId ?? '?'} on the panel (owner-only, kept as long as the transcripts):`,
          '',
          ...input.artifacts,
          '',
        ]
      : []),
    ...(input.change ? [`Size of the change: ${describeSize(input.change)}.`, ''] : []),
    ...(input.risk ? [renderRisk(input.risk), ''] : []),
    `${reviewLabel(review.reviewer, review.builder)}, attempt ${review.attempt}: ${review.outcome.verdict}. ${review.outcome.summary}`,
    ...testsSection(review.outcome.tests),
    ...(remaining.length > 0 ? ['', renderFindings(remaining)] : []),
    ...(input.lensNotes && input.lensNotes.length > 0
      ? [
          '',
          'Notes from the documentation review, which the work did not settle:',
          '',
          renderFindings(input.lensNotes),
        ]
      : []),
    '',
    ...plan,
    '<details><summary>What the agent said</summary>',
    '',
    input.agentSummary.slice(0, 3_000),
    '',
    '</details>',
    '',
    FACTORY_SIGNATURE,
    '',
  ].join('\n')
}

/**
 * The comment that closes an issue the code already resolved: the commit, the checks that passed there, the
 * reviewer's confirmation and what the agent found, so whoever opened it can check it and reopen it.
 */
export function resolvedComment(input: {
  sha: string
  claim: string
  reviewer: string
  /** The builder's agent, so the comment says whether the review was by another one. */
  builder?: string
  review: string
  rows: StoredCheck[]
  repository?: string
}): string {
  return [
    `The factory found this already resolved at ${input.sha}, so it changed nothing and is closing the issue.`,
    '',
    `Checks the factory ran on \`${input.sha.slice(0, 7)}\`:`,
    '',
    checkSummary(input.rows),
    '',
    `${reviewLabel(input.reviewer, input.builder)}: ${input.review}`,
    '',
    '<details><summary>What the agent found</summary>',
    '',
    input.claim.slice(0, 3_000),
    '',
    '</details>',
    '',
    'If something the issue asks for is still missing, reopen it and say what.',
    '',
  ].join('\n')
}

export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The title of the squash commit that integrates an issue's work: the issue's title on one line, and its number. */
export const squashTitle = (issueTitle: string, issueNumber: number, identifier?: string) =>
  `${oneLine(issueTitle)} (${identifier ?? `#${issueNumber}`})`

/** The task's item as a person reads it: `#4` for a GitHub issue, `ENG-12` for a Linear one. */
export const itemIdentifier = (row: { source: string; displayIdentifier: string | null }) =>
  row.source === 'linear' ? (row.displayIdentifier ?? undefined) : undefined

/** The item as the pull request body links it: a Linear item links to the tracker, a GitHub issue is `#4`. */
export const itemLink = (row: {
  source: string
  displayIdentifier: string | null
  itemUrl: string | null
}): string | undefined =>
  row.source === 'linear' && row.displayIdentifier
    ? row.itemUrl
      ? `[${row.displayIdentifier}](${row.itemUrl})`
      : row.displayIdentifier
    : undefined

/** The commit identity as a git config file. Newlines would start a new setting, so refuse them. */
export function gitConfig(author: { name: string; email: string }): string {
  if (/[\r\n]/.test(author.name + author.email)) {
    throw new StageFailure('the commit author must be a single line')
  }
  return `[user]\n\tname = ${author.name}\n\temail = ${author.email}\n`
}

/** A run that continues on the branch the agent pushed, with what to change. */
export type Continuation = {
  feedback: string
  /** The factory sent the work back with its own note, not a person: the repository's checks, or the coordinator. */
  fromChecks?: boolean
  /**
   * The note is the coordinator's decision on a review that did not converge (`scope`), not what failed checks
   * reported: the builder is never told the checks failed.
   */
  fromReview?: boolean
  /** The run only continues a branch an earlier run pushed before it finished: nobody asked for anything. */
  plain?: boolean
  /**
   * The required checks failed only because the integration branch failed them too, and it passes them now
   * (`merge_base` in ci-wait.ts): the run merges that branch into the work branch itself, with no agent, and
   * checks and reviews the merge.
   */
  mergeBase?: boolean
  /**
   * The owner's guidance (`conversation` event): the run resumes the builder's stored session with the note,
   * and the checks and the review then read the result like any work.
   */
  conversation?: boolean
}

/**
 * How a queued run starts: on the branch the agent pushed, with feedback, when a person asked for changes
 * or the factory sent the work back with its own note (the repository's checks failed); from the beginning
 * otherwise.
 */
export function runContinuation(
  decided: { kind: string; note: string } | undefined,
  feedback: string | undefined,
  resume?: boolean,
  mergeBase?: boolean,
  fromReview?: boolean,
  conversation?: boolean,
): Continuation | undefined {
  if (mergeBase) return { feedback: '', mergeBase: true }
  if (decided?.kind === 'request_changes') {
    return { feedback: decided.note, ...(conversation ? { conversation: true } : {}) }
  }
  if (feedback) return { feedback, fromChecks: true, ...(fromReview ? { fromReview: true } : {}) }
  return resume ? { feedback: '', plain: true } : undefined
}

/**
 * Who the builder's prompt says sent the work back: the required checks only for their own feedback. The prompt
 * has no words yet for the coordinator's decision on a review (they belong in `harness.ts`, which is agent
 * configuration), so that one is read as a request for changes, which is what the review made.
 */
export const feedbackSource = (sentBack: Continuation | undefined): 'person' | 'checks' =>
  sentBack?.fromChecks && !sentBack.fromReview ? 'checks' : 'person'

/** What the builder is told when the owner guides it: its own session continues, with the owner's words. */
export function guidePrompt(text: string): string {
  return `The owner of the factory writes to you about this task, in the session you already have, and asks for a change.
Do what they ask on the branch you already have. Do not run git commit, git push or any other git command that
writes: the factory commits and pushes, then runs the checks and the review on the result.
Do not edit anything under .github/. Finish with a short summary of what you changed.

The owner writes:

${text}
`
}
