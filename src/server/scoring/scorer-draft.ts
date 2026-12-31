import { z } from 'zod'

import {
  SCORED_ROLES,
  SCORER_KEYS,
  labelProblems,
  type LabelProblem,
  type Scorer,
  type ScorerLabel,
} from './scorers'

/**
 * A scorer written on the Self-improvement page (#1102), and the source changes that add it the way a hand-written
 * one is added. Pure: it reads the files it is given and writes nothing. A rubric is agent configuration, so what
 * this produces only ever goes into a draft pull request the owner merges after `pnpm evals:check`.
 */

/** The files a scorer lives in: its entry, its rubric, and its names in the panel's two languages. */
export const SCORER_FILES = {
  scorers: 'src/server/scoring/scorers.ts',
  prompts: 'src/server/agents/prompts/scorers.ts',
  en: 'src/app/lib/copy/en.ts',
  ptBR: 'src/app/lib/copy/pt-BR.ts',
} as const
export type ScorerFiles = Record<keyof typeof SCORER_FILES, string>

const text = (max: number) => z.string().max(max)

/** The shape of the form. What it must say to be a scorer is `scorerFormRefusal`'s, so a refusal names its field. */
export const ScorerForm = z.object({
  name: text(60),
  question: text(300),
  roles: z.array(z.enum(SCORED_ROLES)).max(SCORED_ROLES.length),
  needsIssue: z.boolean(),
  assess: text(2000),
  outOfScope: text(2000),
  labels: z
    .array(
      z.object({
        name: text(60),
        score: z.number(),
        meaning: text(500),
        cannotTell: z.boolean(),
      }),
    )
    .max(8),
})
export type ScorerForm = z.infer<typeof ScorerForm>

export type ScorerField = 'name' | 'question' | 'roles' | 'assess' | 'outOfScope' | 'labels'
export type ScorerRefusalReason =
  'empty' | 'invalid' | 'taken' | 'none' | 'label_name' | LabelProblem

/** Why a form is not a scorer, and the field that says so. */
export type ScorerRefusal = { field: ScorerField; reason: ScorerRefusalReason }

export class ScorerFormRefused extends Error {
  constructor(readonly refusal: ScorerRefusal) {
    super(`the scorer was refused: ${refusal.field} (${refusal.reason})`)
    this.name = 'ScorerFormRefused'
  }
}

/** The files on the base no longer have the places a scorer is added to: a person has to add it by hand. */
export class ScorerBaseChanged extends Error {
  constructor(what: string) {
    super(`the scorer cannot be added: ${what}`)
    this.name = 'ScorerBaseChanged'
  }
}

const IDENTIFIER = /^[a-z][a-z0-9_]{1,39}$/

/** The key of a name: lower case, letters and digits, words joined by `_`, accents dropped. */
export const keyOf = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

/** One line of text: what a name or a label is shown as. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

/** The labels of a form as a scorer holds them: the one the judge uses when it cannot tell scores 0. */
const labelsOf = (form: ScorerForm): ScorerLabel[] =>
  form.labels.map((label) => ({
    value: keyOf(label.name),
    score: label.cannotTell ? 0 : label.score,
    judged: !label.cannotTell,
  }))

/**
 * The first reason a form is not a scorer, or undefined when it is one. `taken` are the keys that already exist;
 * the deployed `SCORER_KEYS` by default.
 */
export function scorerFormRefusal(
  form: ScorerForm,
  taken: readonly string[] = SCORER_KEYS,
): ScorerRefusal | undefined {
  const key = keyOf(form.name)
  if (oneLine(form.name) === '') return { field: 'name', reason: 'empty' }
  if (!IDENTIFIER.test(key)) return { field: 'name', reason: 'invalid' }
  if (taken.includes(key)) return { field: 'name', reason: 'taken' }
  if (form.question.trim() === '') return { field: 'question', reason: 'empty' }
  if (form.roles.length === 0) return { field: 'roles', reason: 'none' }
  if (form.assess.trim() === '') return { field: 'assess', reason: 'empty' }
  if (form.outOfScope.trim() === '') return { field: 'outOfScope', reason: 'empty' }
  const nameless = form.labels.some(
    (label) => !IDENTIFIER.test(keyOf(label.name)) || label.meaning.trim() === '',
  )
  if (nameless) return { field: 'labels', reason: 'label_name' }
  const [problem] = labelProblems(labelsOf(form))
  return problem ? { field: 'labels', reason: problem } : undefined
}

/** The scorer a valid form describes, as its entry in `SCORERS` holds it. */
export function scorerOfForm(form: ScorerForm): Omit<Scorer, 'key'> & { key: string } {
  return {
    key: keyOf(form.name),
    title: oneLine(form.name),
    roles: SCORED_ROLES.filter((role) => form.roles.includes(role)),
    labels: labelsOf(form),
    needsIssue: form.needsIssue,
  }
}

/** The rubric a valid form describes, as `RUBRICS` holds it. */
export function rubricOfForm(form: ScorerForm) {
  return {
    assess: form.assess.trim(),
    outOfScope: form.outOfScope.trim(),
    labels: Object.fromEntries(
      form.labels.map((label) => [keyOf(label.name), oneLine(label.meaning)]),
    ),
  }
}

// The source is written as prettier writes it (`.prettierrc`), so the pull request passes `format:check`.
const WIDTH = 100

/** A string literal, in the quotes that need fewer escapes, single ones when it is even. */
export function literal(value: string): string {
  const singles = (value.match(/'/g) ?? []).length
  const doubles = (value.match(/"/g) ?? []).length
  const quote = singles > doubles ? '"' : "'"
  const body = value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(new RegExp(quote, 'g'), `\\${quote}`)
  return `${quote}${body}${quote}`
}

/** A template literal: prettier never breaks one, so a long text stays on its line as the existing rubrics do. */
const template = (value: string) =>
  '`' + value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${') + '`'

/** `key: value,` at an indent, the value on a line of its own when the line would be too long. */
function property(indent: string, key: string, value: string): string {
  const line = `${indent}${key}: ${value},`
  return line.length <= WIDTH ? line : `${indent}${key}:\n${indent}  ${value},`
}

/** A label of `SCORERS`: a key is at most 40 characters, so its line is never too long for one. */
const labelSource = (label: ScorerLabel) =>
  `      { value: ${literal(label.value)}, score: ${label.score}, judged: ${label.judged} },`

/** The entry of a scorer in `SCORERS`. */
export function scorerEntrySource(scorer: ReturnType<typeof scorerOfForm>): string {
  return [
    '  {',
    property('    ', 'key', literal(scorer.key)),
    property('    ', 'title', literal(scorer.title)),
    property('    ', 'roles', `[${scorer.roles.map(literal).join(', ')}]`),
    '    labels: [',
    ...scorer.labels.map(labelSource),
    '    ],',
    property('    ', 'needsIssue', String(scorer.needsIssue)),
    '  },',
  ].join('\n')
}

/** The entry of a rubric in `RUBRICS`. */
export function rubricEntrySource(key: string, rubric: ReturnType<typeof rubricOfForm>): string {
  return [
    `  ${key}: {`,
    `    assess: ${template(rubric.assess)},`,
    `    outOfScope: ${template(rubric.outOfScope)},`,
    '    labels: {',
    ...Object.entries(rubric.labels).map(([value, meaning]) =>
      property('      ', value, literal(meaning)),
    ),
    '    },',
    '  },',
  ].join('\n')
}

/** `source` with `insert` put before the first `close` after `open`; a missing place is `ScorerBaseChanged`. */
function insertBefore(source: string, open: string, close: string, insert: string, what: string) {
  const start = source.indexOf(open)
  const end = start === -1 ? -1 : source.indexOf(close, start + open.length)
  if (end === -1) throw new ScorerBaseChanged(`${what} is not where it was`)
  return source.slice(0, end) + insert + source.slice(end)
}

const KEYS = /export const SCORER_KEYS = \[([^\]]*)\] as const/

/** The keys `SCORER_KEYS` holds in a `scorers.ts`. */
export function keysIn(source: string): string[] {
  const found = KEYS.exec(source)
  if (!found) throw new ScorerBaseChanged('SCORER_KEYS is not where it was')
  return [...found[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
}

function keysSource(keys: string[]): string {
  const line = `export const SCORER_KEYS = [${keys.map(literal).join(', ')}] as const`
  if (line.length <= WIDTH) return line
  return [
    'export const SCORER_KEYS = [',
    ...keys.map((k) => `  ${literal(k)},`),
    '] as const',
  ].join('\n')
}

function scorersFile(source: string, form: ScorerForm): string {
  const scorer = scorerOfForm(form)
  const keyed = source.replace(KEYS, keysSource([...keysIn(source), scorer.key]))
  return insertBefore(
    keyed,
    'export const SCORERS: readonly Scorer[] = [\n',
    '\n]\n',
    `\n${scorerEntrySource(scorer)}`,
    'SCORERS',
  )
}

function promptsFile(source: string, form: ScorerForm): string {
  return insertBefore(
    source,
    'const RUBRICS: Record<JudgedKey, Rubric> = {\n',
    '\n}\n',
    `\n${rubricEntrySource(keyOf(form.name), rubricOfForm(form))}`,
    'RUBRICS',
  )
}

const SECTION = '\n  selfImprovement: {\n'
const CLOSE = '\n    } as Record<string, string>,'

/** Adds entries to one map of the copy's `selfImprovement`, leaving out a key the map already has. */
function addToMap(source: string, map: string, entries: [string, string][]): string {
  const section = source.indexOf(SECTION)
  const sectionEnd = section === -1 ? -1 : source.indexOf('\n  },\n', section)
  const open = `\n    ${map}: {\n`
  const start = section === -1 ? -1 : source.indexOf(open, section)
  const end = start === -1 ? -1 : source.indexOf(CLOSE, start)
  if (end === -1 || end > sectionEnd)
    throw new ScorerBaseChanged(`selfImprovement.${map} of the copy is not where it was`)
  const block = source.slice(start, end)
  const fresh = entries.filter(([key]) => !new RegExp(`\\n {6}${key}:`).test(block))
  const lines = fresh.map(([key, value]) => `\n${property('      ', key, literal(value))}`)
  return source.slice(0, end) + lines.join('') + source.slice(end)
}

/**
 * A copy file with the scorer's names. Both languages get what the owner wrote, in the language they wrote it:
 * the pull request is the place to translate it.
 */
function copyFile(source: string, form: ScorerForm): string {
  const key = keyOf(form.name)
  const maps: [string, [string, string][]][] = [
    ['scorers', [[key, oneLine(form.name)]]],
    ['about', [[key, oneLine(form.question)]]],
    ['assesses', [[key, oneLine(form.assess)]]],
    ['labels', form.labels.map((label) => [keyOf(label.name), oneLine(label.name)])],
  ]
  return maps.reduce((text, [map, entries]) => addToMap(text, map, entries), source)
}

export type FileChange = { path: string; content: string }

/**
 * The changes that add the scorer of a form to the files as they are on the base. A form that is not a scorer is
 * `ScorerFormRefused`, a key the base already holds included; a base whose files moved is `ScorerBaseChanged`.
 */
export function scorerChanges(form: ScorerForm, base: ScorerFiles): FileChange[] {
  const refusal = scorerFormRefusal(form, keysIn(base.scorers))
  if (refusal) throw new ScorerFormRefused(refusal)
  return [
    { path: SCORER_FILES.scorers, content: scorersFile(base.scorers, form) },
    { path: SCORER_FILES.prompts, content: promptsFile(base.prompts, form) },
    { path: SCORER_FILES.en, content: copyFile(base.en, form) },
    { path: SCORER_FILES.ptBR, content: copyFile(base.ptBR, form) },
  ]
}
