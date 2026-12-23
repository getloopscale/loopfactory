import { z } from 'zod'

import { CHECK_IMPLEMENTATION } from '../evals/check-receipt'
import { QUALITY_GATES } from '../evals/cases'
import { dataBlock } from '../factory/prompt-data'
import { jsonObjects, renderFindings } from '../factory/review'

import { infeasibleIn, QUALITY_CONFIGURATION, type ReviewRound } from './scope'

/**
 * The `redesign` action without its side effects (#1354): what the drafter is given, how its answer is read, what is
 * refused in it, and the section written into the issue. Everything here is pure; `draft.ts` calls the model and
 * `apply.ts` writes.
 */

const text = z.string().trim().min(1)

/** What the drafter answers: a design change that removes the defect class, and the note for the builder. */
export const redesignDraftSchema = z.object({
  /** The defect class, in one line. */
  defect: text,
  /** The code that goes. */
  remove: z.array(text).min(1),
  /** The rule that replaces it. */
  rule: text,
  /** The acceptance lines that change, as they should read now. */
  acceptance: z.array(text),
  /** The tests that replace the ones the removed code had. */
  tests: z.array(text).min(1),
  /** What the builder does next. */
  note: text,
})

export type RedesignDraft = z.infer<typeof redesignDraftSchema>

export type ParsedRedesign = { ok: true; draft: RedesignDraft } | { ok: false; error: string }

/** Reads the drafter's answer: the last JSON object in it that is a redesign draft. */
export function parseRedesignDraft(answer: string): ParsedRedesign {
  const candidates = jsonObjects(answer)
  if (candidates.length === 0) return { ok: false, error: 'the answer holds no JSON object' }
  let error = ''
  for (const candidate of [...candidates].reverse()) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch (caught) {
      error ||= `the answer is not JSON: ${(caught as Error).message}`
      continue
    }
    const parsed = redesignDraftSchema.safeParse(value)
    if (parsed.success) return { ok: true, draft: parsed.data }
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
    error ||= `the answer is not a redesign draft: ${issues.join('; ')}`
  }
  return { ok: false, error }
}

/** How a path may be named in prose: whole, or by its last two segments (`factory/run.ts`). */
const namesOf = (path: string) => {
  const lower = path.toLowerCase()
  if (lower.endsWith('/')) return [lower]
  const parts = lower.split('/')
  return parts.length > 2 ? [lower, parts.slice(-2).join('/')] : [lower]
}

/** The security review, its scan and its judge: a design change never touches what blocks on an advisory. */
const SECURITY_REVIEW = [
  /\bsecurity[ -](review|scan|role|judge|judgement)\b/,
  /\b(npm|pnpm|yarn) audit\b/,
]

const everything = (draft: RedesignDraft) => [
  draft.defect,
  ...draft.remove,
  draft.rule,
  ...draft.acceptance,
  ...draft.tests,
  draft.note,
]

/**
 * Why the factory may not write this design change, or nothing: it names a quality gate, an implementation of the
 * evaluation check, the quality configuration, the security review, or work the sandbox cannot do.
 */
export function redesignRefusal(draft: RedesignDraft): string | undefined {
  const told = everything(draft).map((item) => item.toLowerCase().replace(/\s+/g, ' '))
  const all = told.join('\n')
  const gate = QUALITY_GATES.find((path) => namesOf(path).some((name) => all.includes(name)))
  if (gate) return `the design change names the quality gate ${gate}`
  const check = CHECK_IMPLEMENTATION.find((path) => namesOf(path).some((n) => all.includes(n)))
  if (check) return `the design change names ${check}, which implements the evaluation check`
  const quality = QUALITY_CONFIGURATION.find((name) => all.includes(name))
  if (quality) return `the design change names the quality configuration ${quality}`
  if (SECURITY_REVIEW.some((pattern) => pattern.test(all))) {
    return 'the design change names the security review'
  }
  const infeasible = infeasibleIn(told)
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
const ROUND_MAX = 2_500
const DIFF_MAX = 4_000

/** The message the drafter gets: everything written by others sits inside markers, as data. */
export function redesignMessage(input: RedesignInput): string {
  const rounds = input.rounds
    .map((r) =>
      `Round ${r.round} on ${r.sha.slice(0, 7)}: ${r.summary}\n${renderFindings(r.findings)}`.slice(
        0,
        ROUND_MAX,
      ),
    )
    .join('\n\n')
  return [
    `Issue ${input.reference}: ${input.title}`,
    '',
    dataBlock('issue-body', input.body.slice(0, BODY_MAX)),
    '',
    dataBlock('defect', input.defect),
    '',
    dataBlock('review-rounds', rounds),
    '',
    dataBlock('diff-summary', input.diffSummary.slice(0, DIFF_MAX)),
  ].join('\n')
}

/** How the section starts, so a builder and a person find it. */
export const REDESIGN_HEADING = "Factory's design decision"

const list = (items: string[]) =>
  (items.length > 0 ? items : ['none']).map((item) => `- ${item}`).join('\n')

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
