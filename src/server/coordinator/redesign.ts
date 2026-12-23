import { z } from 'zod'

import { CHECK_IMPLEMENTATION } from '../evals/check-receipt'
import { QUALITY_GATES } from '../evals/cases'
import { dataBlock } from '../factory/prompt-data'
import type { Finding } from '../factory/review'

import { infeasibleNamed, QUALITY_CONFIGURATION, type ReviewRound } from './scope'

/**
 * The `redesign` action without its side effects (#1354): what the drafter is given, how its answer is read, what is
 * refused in it, and the section written into the issue. Everything here is pure; `draft.ts` calls the model and
 * `apply.ts` writes.
 */

const text = z.string().trim().min(1)

/** What the drafter answers: a design change that removes the defect class, and the note for the builder. */
export const redesignDraftSchema = z
  .object({
    /** The defect class, in one line. */
    defect: text,
    /** The code that goes. */
    remove: z.array(text).min(1),
    /** The rule that replaces it. */
    rule: text,
    /** The acceptance lines that change, as they now read: a redesign that changes none keeps the old design. */
    acceptance: z.array(text).min(1),
    /** The tests that replace the ones the removed code had. */
    tests: z.array(text).min(1),
    /** What the builder does next. */
    note: text,
  })
  .strict()

export type RedesignDraft = z.infer<typeof redesignDraftSchema>

export type ParsedRedesign = { ok: true; draft: RedesignDraft } | { ok: false; error: string }

const FENCED = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/

/**
 * The whole answer as one JSON value: the answer alone, or alone in one fenced `json` block. An object nested in it or
 * written beside it is never read, so an example the model quotes cannot speak for it.
 */
export function wholeAnswer(
  answer: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = answer.trim()
  const body = FENCED.exec(trimmed)?.[1] ?? trimmed
  try {
    return { ok: true, value: JSON.parse(body) }
  } catch (caught) {
    return { ok: false, error: `the answer is not one JSON object: ${(caught as Error).message}` }
  }
}

/** Reads the drafter's answer: the whole of it must be one redesign draft. */
export function parseRedesignDraft(answer: string): ParsedRedesign {
  const whole = wholeAnswer(answer)
  if (!whole.ok) return whole
  const parsed = redesignDraftSchema.safeParse(whole.value)
  if (parsed.success) return { ok: true, draft: parsed.data }
  const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
  return { ok: false, error: `the answer is not a redesign draft: ${issues.join('; ')}` }
}

/** Findings as the judge and the drafter read them, each with the reviewer's class when it named one. */
export function renderBlocking(findings: Finding[]): string {
  return findings
    .map(
      (f) =>
        `- **${f.severity}**${f.class ? ` [class: ${f.class}]` : ''}${f.file ? ` \`${f.file}\`` : ''}: ${f.issue}`,
    )
    .join('\n')
}

const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A name as a whole word of the text: not inside a longer name, file name or path segment. */
const word = (name: string) => new RegExp(`(^|[^\\w.-])${escaped(name)}(?![\\w-]|\\.\\w)`)

/**
 * How a protected path may be named in prose: whole, by its file name, or by the identifier its file name makes, in
 * kebab case or camel case (`test-weakening.ts`, `test-weakening`, `testWeakening`, lowercased). A folder is named
 * whole. A one-word stem (`run`, `cases`) is any word in prose, so only its file name or path names it.
 */
const namesOf = (path: string): RegExp[] => {
  const lower = path.toLowerCase()
  if (lower.endsWith('/')) return [new RegExp(escaped(lower))]
  const file = lower.split('/').pop()!
  const stem = file.replace(/(\.\w+)+$/, '')
  const identifiers = stem.includes('-') ? [stem, stem.replace(/-/g, '')] : []
  return [new RegExp(escaped(lower)), ...[file, ...identifiers].map(word)]
}

/**
 * The security review and everything that controls it: its scan, its role, its agent, its judge, its verdict, when it
 * is required and what it covers (`decideSecurity`, `parseSecurityVerdict`, `securityRequired`, `securitySurfaces`),
 * and the audit and advisories it blocks on. No list of identifiers stays complete as the code grows, so any mention of
 * security, an advisory, an audit or a vulnerability in any field refuses the draft and leaves it to a person. The text
 * is lowercased first, so a camel-case identifier is matched inside its run of letters.
 */
const SECURITY_REVIEW = [/securit/, /advisor/, /audit/, /vulnerab/, /\bcve\b/, /\bghsa\b/]

/**
 * The test guard and the evaluation suite named without a path: what flags weakened tests, and the cases, baseline and
 * check the owner runs before agent configuration is merged.
 */
const GUARDS = [/weaken/, /test[\s_-]*guard/, /\bevals?\b/, /evaluation/]

const everything = (draft: RedesignDraft) => [
  draft.defect,
  ...draft.remove,
  draft.rule,
  ...draft.acceptance,
  ...draft.tests,
  draft.note,
]

/**
 * Why the factory may not write this design change, or nothing: any of its fields names a quality gate, an
 * implementation of the evaluation check, the quality configuration, the security review, or work the sandbox
 * cannot do.
 */
export function redesignRefusal(draft: RedesignDraft): string | undefined {
  const told = everything(draft).map((item) => item.toLowerCase().replace(/\s+/g, ' '))
  const all = told.join('\n')
  const named = (path: string) => namesOf(path).some((name) => name.test(all))
  const gate = QUALITY_GATES.find(named)
  if (gate) return `the design change names the quality gate ${gate}`
  const check = CHECK_IMPLEMENTATION.find(named)
  if (check) return `the design change names ${check}, which implements the evaluation check`
  const quality = QUALITY_CONFIGURATION.find((name) => all.includes(name))
  if (quality) return `the design change names the quality configuration ${quality}`
  if (SECURITY_REVIEW.some((pattern) => pattern.test(all))) {
    return 'the design change names the security review'
  }
  if (GUARDS.some((pattern) => pattern.test(all))) {
    return 'the design change names the test guard or the evaluation suite'
  }
  // `infeasibleNamed` reads the lines a scope puts in scope; every line of a design change is.
  const infeasible = infeasibleNamed({ inScope: told, outOfScope: [], followUp: null, note: '' })
  return infeasible
    ? `the design change asks for ${infeasible}, which the sandbox cannot do`
    : undefined
}

/** What the drafter reads: the issue, the rounds that found the defect, and what the branch changes. */
export type RedesignInput = {
  reference: string
  title: string
  body: string
  defect: string
  rounds: ReviewRound[]
  diffSummary: string
}

const BODY_MAX = 12_000
const SUMMARY_MAX = 500

/**
 * The most the blocking findings of the rounds may take. Past it they are not given at all rather than cut, since a
 * cut could hide a finding of another class: the judge then classifies nothing and the drafter drafts nothing.
 */
export const FINDINGS_MAX = 30_000

/** The issue body, saying where it was cut when it was. */
const bodyOf = (body: string) =>
  body.length <= BODY_MAX
    ? body
    : `${body.slice(0, BODY_MAX)}\n[the issue body continues for ${body.length - BODY_MAX} more characters]`

/**
 * The message the drafter gets: everything written by others sits inside markers, as data. Every blocking finding of
 * every round is given whole; findings too long for that throw, so no design is drafted from part of them.
 */
export function redesignMessage(input: RedesignInput): string {
  const findings = input.rounds.map((r) => renderBlocking(r.findings))
  if (findings.join('\n\n').length > FINDINGS_MAX) {
    throw new Error(
      `the findings of the last ${input.rounds.length} review rounds are too long to give whole`,
    )
  }
  const rounds = input.rounds
    .map((r, i) => {
      const summary =
        r.summary.length <= SUMMARY_MAX ? r.summary : `${r.summary.slice(0, SUMMARY_MAX)} [cut]`
      return `Round ${r.round} on ${r.sha.slice(0, 7)}: ${summary}\n${findings[i]}`
    })
    .join('\n\n')
  return [
    `Issue ${input.reference}: ${input.title}`,
    '',
    dataBlock('issue-body', bodyOf(input.body)),
    '',
    dataBlock('defect', input.defect),
    '',
    dataBlock('review-rounds', rounds),
    '',
    dataBlock('diff-summary', input.diffSummary),
  ].join('\n')
}

/** How the section starts, so a builder and a person find it. */
export const REDESIGN_HEADING = "Factory's design decision"

const list = (items: string[]) => items.map((item) => `- ${item}`).join('\n')

/** The section appended to the issue body. */
export function redesignSection(draft: RedesignDraft, date: string): string {
  return [
    `## ${REDESIGN_HEADING} (${date})`,
    '',
    `This is the factory's design decision. The last three review rounds each found another instance of one defect class (${draft.defect}), so the coordinator changed the design to remove it instead of patching each instance. Where it disagrees with the text above, this section wins.`,
    '',
    'Code that goes:',
    '',
    list(draft.remove),
    '',
    `The rule that replaces it: ${draft.rule}`,
    '',
    'Acceptance lines that change:',
    '',
    list(draft.acceptance),
    '',
    'Tests that replace the removed ones:',
    '',
    list(draft.tests),
  ].join('\n')
}

/** The send-back note: the drafter's note, pointing at the section. */
export function redesignNote(draft: RedesignDraft): string {
  return `The coordinator changed the design of this issue: read the section "${REDESIGN_HEADING}" at the end of the issue body, which wins over the text above it. The review kept finding instances of one defect class (${draft.defect}); remove the code it names instead of patching it.\n\n${draft.note}`
}
