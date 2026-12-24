import { win32 } from 'node:path'

import { z } from 'zod'

import { CHECK_IMPLEMENTATION } from '../evals/check-receipt'
import { AGENT_CONFIGURATION, QUALITY_GATES } from '../evals/cases'
import type { Acceptance, ChangePlan } from '../factory/change-plan'
import { dataBlock } from '../factory/prompt-data'
import type { Finding } from '../factory/review'

import type { ReviewRound } from './scope'

/**
 * The `redesign` action without its side effects (#1354): what the drafter is given, how its answer is read, what is
 * refused in it, and the section written into the issue. Everything here is pure: `draft.ts` calls the model and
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
    /** Only these plan entries are superseded. Older answers without a plan need no IDs. */
    replaces: z.array(text).optional(),
    /** The tests that replace the ones the removed code had. */
    tests: z.array(text).min(1),
    /** What the builder does next. */
    note: text,
    /** The repository paths the redesign will change: what the refusal compares, never the prose. */
    files: z.array(text).min(1),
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

/** The security review's own files, protected whether or not a list above names them. */
const SECURITY_REVIEW = [
  'src/server/factory/security-review.ts',
  'src/server/factory/security-role.ts',
]

/** A declared path as the repository names it, or why it cannot be one: `./` dropped, `..` and absolute paths refused. */
export function normalisedPath(
  path: string,
): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = path.trim().replace(/\\/g, '/')
  if (win32.isAbsolute(trimmed))
    return { ok: false, error: `${path} is not a path of the repository` }
  // The review plan interprets '*' as a pattern covering multiple files.
  if (trimmed.includes('*')) return { ok: false, error: `${path} is a pattern, not a file` }
  const segments = trimmed.split('/')
  if (segments.includes('..')) return { ok: false, error: `${path} leaves its folder` }
  if (!trimmed || trimmed.endsWith('/') || segments.at(-1) === '.')
    return { ok: false, error: `${path} names no file` }
  const normal = segments.filter((s) => s !== '.' && s !== '').join('/')
  return { ok: true, path: normal }
}

/** A path of a protected list: equal to a file, or under a folder (an entry that ends in `/`). */
const listed = (list: readonly string[], path: string) =>
  list.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry))

/** Why the factory may not write a change to this path, or nothing. */
function pathRefusal(path: string): string | undefined {
  if (path.startsWith('.github/'))
    return `${path} is under .github/, which the sandbox cannot change`
  // The lists overlap. Report the most specific reason for the hold.
  if (SECURITY_REVIEW.includes(path)) return `${path} is the security review`
  if (listed(CHECK_IMPLEMENTATION, path)) return `${path} implements the evaluation check`
  if (listed(QUALITY_GATES, path)) return `${path} is a quality gate`
  if (path.startsWith('src/server/evals/')) return `${path} is part of the evaluation suite`
  if (listed(AGENT_CONFIGURATION, path)) return `${path} is agent configuration`
  return undefined
}

/**
 * Why the factory may not write this design change, or nothing: one of the files it declares is protected. Only the
 * declared paths are compared, exactly, never the prose (#1354): matching words against identifiers cannot be
 * complete. The list is the first line, not the only one: whatever the draft declared, a run whose change touches a
 * quality gate or agent configuration is handed over by `heldForReview` and `heldForEvaluation`.
 */
export function redesignRefusal(draft: RedesignDraft): string | undefined {
  for (const declared of draft.files) {
    const normal = normalisedPath(declared)
    if (!normal.ok) return `the design change declares a path it may not: ${normal.error}`
    const why = pathRefusal(normal.path)
    if (why) return `the design change declares ${why}`
  }
  return undefined
}

/** What the drafter reads: the issue, the rounds that found the defect, and what the branch changes. */
export type RedesignInput = {
  reference: string
  title: string
  body: string
  defect: string
  rounds: ReviewRound[]
  acceptance?: Acceptance[]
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
    `Issue ${input.reference}`,
    '',
    dataBlock('issue-title', input.title),
    '',
    dataBlock('issue-body', bodyOf(input.body)),
    '',
    dataBlock('plan-acceptance', JSON.stringify(input.acceptance ?? [])),
    '',
    dataBlock('defect', input.defect),
    '',
    dataBlock('review-rounds', rounds),
    '',
    dataBlock('diff-summary', input.diffSummary),
  ].join('\n')
}

/** Preserve unrelated requirements, including those checked only after publication. Never reuse an old ID. */
export function redesignedPlan(
  plan: ChangePlan | undefined,
  draft: RedesignDraft,
): ChangePlan | undefined {
  const entries = plan?.acceptance ?? []
  const replaced = new Set(draft.replaces)
  if (replaced.size !== (draft.replaces?.length ?? 0)) return undefined
  if (entries.some((entry) => entry.where !== 'after_publish') && !replaced.size) return undefined
  for (const id of replaced) {
    const matches = entries.filter((entry) => entry.id === id)
    if (matches.length !== 1 || matches[0].where === 'after_publish') return undefined
  }
  const acceptance = entries.filter((entry) => !replaced.has(entry.id))
  const evidence = draft.tests.join('; ')
  let next = 1
  for (const statement of draft.acceptance) {
    while (entries.some((entry) => entry.id === 'R' + next)) next++
    acceptance.push({ id: 'R' + next++, statement, evidence })
  }
  const files = [...(plan?.files ?? [])]
  for (const declared of draft.files) {
    const file = normalisedPath(declared)
    if (!file.ok) return undefined
    if (!files.some((f) => f.path === file.path)) files.push({ path: file.path, why: draft.rule })
  }
  return {
    order: [],
    risks: [],
    outOfScope: [],
    ...plan,
    files,
    acceptance,
    proof: draft.tests,
  }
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
    draft.replaces?.length
      ? `Acceptance lines replacing ${draft.replaces.join(', ')}:`
      : 'Acceptance lines that change:',
    '',
    list(draft.acceptance),
    '',
    'Tests that replace the removed ones:',
    '',
    list(draft.tests),
    '',
    'Files it changes:',
    '',
    list(draft.files.map((file) => `\`${file}\``)),
  ].join('\n')
}

/** The send-back note: the drafter's note, pointing at the section. */
export function redesignNote(draft: RedesignDraft): string {
  return `The coordinator changed the design of this issue: read the section "${REDESIGN_HEADING}" at the end of the issue body, which wins over the text above it. The review kept finding instances of one defect class (${draft.defect}); remove the code it names instead of patching it.\n\n${draft.note}`
}
