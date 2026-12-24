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
  if (listed(QUALITY_GATES, path)) return `${path} is a quality gate`
  if (listed(CHECK_IMPLEMENTATION, path)) return `${path} implements the evaluation check`
  if (path.startsWith('src/server/evals/')) return `${path} is part of the evaluation suite`
  if (SECURITY_REVIEW.includes(path)) return `${path} is the security review`
  if (listed(AGENT_CONFIGURATION, path)) return `${path} is agent configuration`
  return undefined
}

// Only compare the proposed rule with the defect. The removal list and replacement tests
// are expected to mention the old recogniser. A structured contract can still be decoded.
const PROSE = /\b(?:prose|free[- ]?text|unstructured (?:text|input)|natural language)\b/i
// A message with a declared encoding is not free text, in either the defect or the rule.
const STRUCTURED_MESSAGE = /\b(?:JSON|structured|schema[- ]validated) (?:chat )?messages?\b/gi
const CHAT = /\b(?:chat|messages?|conversation)\b/i
const BODY =
  /\b(?:issue (?:body|bodies|text|description)|phrases?|phrase (?:and waiver )?rules?)\b/i
const TRACE = /\b(?:runtime|traces?|instrument\w*|execution logs?)\b/i
const IMPLICIT_RECOGNITION = /\b(?:files? named in prose|approval phrases?|reading intent)\b/i
const RECOGNITION =
  /\b(?:pars\w*|match\w*|extract\w*|recogni[tsz]\w*|infer\w*|detect\w*|scan\w*|heuristic\w*|regex\w*|instrument\w*|observ\w*|deriv\w*|misread\w*|phrase (?:and waiver )?rules?)\b/i

// A rule can refer back to the input implicitly ("fall back to parsed values").
// Do not mistake instructions to discard the old recogniser for instructions to keep it.
const FALLBACK = /\b(?:parsed (?:values?|defaults?|results?)|fallback parser|stricter parser)\b/i
const STRUCTURED =
  /^(?:only )?(?:the |a )?(?:(?:declared|structured|explicit) )?(?:JSON|form|schema-validated) (?:fields?|array|envelope|contract|list|payload|object|document)\b/i
const DECLARED =
  /^(?:only )?(?:the |a )?(?:declared|structured|explicit) (?:fields?|array|envelope|contract|list)\b/i
const REMOVAL = /\b(?:stop|remove|drop|eliminate|ignore|disable|avoid|replace)\b/i
const NEGATION =
  /\b(?:instead of|rather than|without)\b|\b(?:no|never|not|don't|no longer)(?:\s+(?:use|allow|fall back to|fallback to)\b.*)?\s*$/i

// A passive subject or noun modifier names the input ("chat is parsed", "chat
// title extraction"). An introductory phrase before an active verb need not.
const NOMINAL = /(?:tion|ing|ence|ment|er|heuristic|regex)s?$/i
const PASSIVE = /\b(?:is|are|was|were|be|been|being)(?:\s+\w+ly)?\s*$/i
const DISCARDED =
  /^(?:is|are|must be|will be) (?:removed|disabled|eliminated|forbidden|not allowed)\b/i

function recognitionInput(before: string, action: string, object: string): string | undefined {
  const nominal = NOMINAL.test(action)
  if (nominal && (/^\s*no\b/i.test(before) || DISCARDED.test(object))) return undefined
  const subject = nominal || PASSIVE.test(before) ? before.trim() : ''
  // A leading "from" belongs to the following operation, just like a trailing one.
  const source =
    /\bfrom\s+(.+)/i.exec(object)?.[1] ?? /(?:^|,)\s*from\s+([^,]+),?\s*$/i.exec(before)?.[1]
  if (source && (STRUCTURED.test(source) || DECLARED.test(source))) return undefined

  // For a decoder the payload is the input and a message may just carry it.
  // For inference the fields are outputs, so their names cannot exempt the source.
  const input = source ?? [subject, action, object].join(' ')
  const payload = PASSIVE.test(before) ? subject : object
  if (
    !PROSE.test(input) &&
    ((/^pars/i.test(action) && (STRUCTURED.test(payload) || DECLARED.test(payload))) ||
      (/^extract/i.test(action) && STRUCTURED.test(payload)))
  )
    return undefined
  return input
}

// A prohibition governs the rest of a list, including a fallback introduced
// by a verb such as "use". A new condition or a contrast starts a fresh action.
const COORDINATED =
  /(?:,|\b(?:and|or|nor))\s*(?:(?:fall back to|use|allow|rely on|default to)\s+(?:(?:a|the)\s+)?(?:fallback\s+)?)?$/i

// Check each operation independently. Keep shared objects ("repository and title") together,
// but exclude a following instruction that only mentions the old input.
function recognitionInputs(rule: string): string[] {
  const inputs: string[] = []
  const clauses = rule
    .replace(STRUCTURED_MESSAGE, '')
    .split(
      /[.;\n]|\b(?:but|otherwise|then|with|and (?:ignore|disregard|leave|remove|drop))\b|(?=\b(?:instead of|rather than)\b)/i,
    )
  for (const clause of clauses) {
    const actions = [...clause.matchAll(new RegExp(RECOGNITION, 'gi'))]
    let start = 0
    let negated = false
    let shared = false
    for (const [i, action] of actions.entries()) {
      const link = clause.slice(start, action.index)
      const before = link.split(/\b(?:and|or)\b/i).at(-1)!
      start = action.index + action[0].length
      // A comma ends this object's span but can still connect the next verb
      // to a shared prohibition or separate a fronted source from its verb.
      const object = clause
        .slice(start, actions[i + 1]?.index)
        .split(',', 1)[0]
        .trim()
      // A relative clause may describe the recogniser being removed ("the parser that
      // extracts ..."). A new independent operation gets its own polarity.
      // "Never parse or extract" shares a prohibition. "Remove the parser and
      // extract" instead gives two independent instructions.
      shared =
        NEGATION.test(before) ||
        (shared && COORDINATED.test(link) && !/\b(?:if|when|unless|except|instead)\b/i.test(link))
      negated =
        shared ||
        (negated && /^\s*(?:that|which|to)\b/i.test(before)) ||
        REMOVAL.test(before) ||
        /^(?:nothing|none|no|neither|not)\b/i.test(object)
      if (negated) continue
      const input = recognitionInput(before, action[0], object)
      if (input) inputs.push(input)
    }
  }
  return inputs
}

function keepsRecogniser(defect: string, rule: string): boolean {
  if (!RECOGNITION.test(defect) && !IMPLICIT_RECOGNITION.test(defect)) return false
  const original = defect.replace(STRUCTURED_MESSAGE, '')
  const sources = [CHAT, BODY, TRACE].filter((source) => source.test(original))
  const prose = PROSE.test(original)
  if (!sources.length && !prose) return false

  return recognitionInputs(rule).some((input) => {
    if (FALLBACK.test(input)) return true
    if (sources.some((source) => source.test(input))) return true
    // Generic prose can refer to either text source, but chat and issue bodies are distinct.
    if (prose && !sources.length) return PROSE.test(input) || CHAT.test(input) || BODY.test(input)
    return PROSE.test(input) && !TRACE.test(original) && !CHAT.test(input) && !BODY.test(input)
  })
}

/** File protection uses only declared paths. Check the replacement rule separately against
 * the judge's original defect, even when the draft describes it differently. */
export function redesignRefusal(draft: RedesignDraft, defect = draft.defect): string | undefined {
  for (const declared of draft.files) {
    const normal = normalisedPath(declared)
    if (!normal.ok) return `the design change declares a path it may not: ${normal.error}`
    const why = pathRefusal(normal.path)
    if (why) return `the design change declares ${why}`
  }
  if (keepsRecogniser(defect, draft.rule))
    return 'the rule keeps recognising the same unstructured input. Use an explicit signal or no inference'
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
