import { readFileSync } from 'node:fs'

import * as prettier from 'prettier'
import { describe, expect, it } from 'vitest'

import { judgeInstructions, scorerInstructions } from '../agents/prompts/scorers'

import {
  SCORER_FILES,
  ScorerBaseChanged,
  ScorerFormRefused,
  keyOf,
  keysIn,
  literal,
  rubricEntrySource,
  rubricOfForm,
  scorerChanges,
  scorerEntrySource,
  scorerFormRefusal,
  scorerOfForm,
  type ScorerFiles,
  type ScorerForm,
} from './scorer-draft'
import { SCORER_KEYS, isScoredRole, labelProblems, scorerOf } from './scorers'

const form = (over: Partial<ScorerForm> = {}): ScorerForm => ({
  name: 'Test discipline',
  question: 'Did the agent run the tests of what it changed?',
  roles: ['builder', 'merger'],
  needsIssue: false,
  assess: 'Whether the agent ran the tests of the files it changed before ending.',
  outOfScope: 'Whether the tests pass, which the checks already judge.',
  labels: [
    {
      name: 'Ran them',
      score: 1,
      meaning: 'it ran the tests of every file it changed',
      cannotTell: false,
    },
    { name: 'Some', score: 0.6, meaning: 'it ran some of them', cannotTell: false },
    { name: 'None', score: 0, meaning: 'it ran no test', cannotTell: false },
    { name: 'Cannot tell', score: 0, meaning: 'the transcript does not show it', cannotTell: true },
  ],
  ...over,
})

const base = (): ScorerFiles =>
  Object.fromEntries(
    Object.entries(SCORER_FILES).map(([name, path]) => [name, readFileSync(path, 'utf8')]),
  ) as ScorerFiles

/** Evaluates a generated object literal, which holds no TypeScript of its own, as JavaScript. */
const evaluate = (source: string): unknown =>
  new Function(`return (${source.trim().replace(/,$/, '')})`)()

const refused = (over: Partial<ScorerForm>) => scorerFormRefusal(form(over))

const label = (name: string, score: number, cannotTell = false) => ({
  name,
  score,
  meaning: `means ${name}`,
  cannotTell,
})

describe('a scorer written on the page is refused before anything is written (#1102)', () => {
  it('takes a form that is a scorer', () => {
    expect(scorerFormRefusal(form())).toBeUndefined()
  })

  it('refuses a name that is empty, not a key, or the key of a scorer that exists', () => {
    expect(refused({ name: '  ' })).toEqual({ field: 'name', reason: 'empty' })
    expect(refused({ name: '1' })).toEqual({ field: 'name', reason: 'invalid' })
    expect(refused({ name: 'Efficiency' })).toEqual({ field: 'name', reason: 'taken' })
    expect(refused({ name: 'task compliance' })).toEqual({ field: 'name', reason: 'taken' })
  })

  it('refuses a form with no role', () => {
    expect(refused({ roles: [] })).toEqual({ field: 'roles', reason: 'none' })
  })

  it('refuses an empty question, assessment or exclusion', () => {
    expect(refused({ question: ' ' })).toEqual({ field: 'question', reason: 'empty' })
    expect(refused({ assess: '' })).toEqual({ field: 'assess', reason: 'empty' })
    expect(refused({ outOfScope: '\n' })).toEqual({ field: 'outOfScope', reason: 'empty' })
  })

  it('refuses fewer than two judged labels', () => {
    expect(refused({ labels: [label('bad', 0), label('unclear', 0, true)] })).toEqual({
      field: 'labels',
      reason: 'too_few_judged',
    })
  })

  it('refuses labels with none under the passing score, or none at or above it', () => {
    const unclear = label('unclear', 0, true)
    expect(refused({ labels: [label('good', 1), label('fine', 0.5), unclear] })).toEqual({
      field: 'labels',
      reason: 'none_failing',
    })
    expect(refused({ labels: [label('poor', 0.49), label('bad', 0), unclear] })).toEqual({
      field: 'labels',
      reason: 'none_passing',
    })
  })

  it('refuses anything but exactly one label the judge uses when it cannot tell', () => {
    const judged = [label('good', 1), label('bad', 0)]
    expect(refused({ labels: judged })).toEqual({ field: 'labels', reason: 'cannot_tell' })
    expect(
      refused({ labels: [...judged, label('unclear', 0, true), label('unknown', 0, true)] }),
    ).toEqual({ field: 'labels', reason: 'cannot_tell' })
  })

  it('refuses two labels with one name, a score out of range, and a label without a name or meaning', () => {
    const unclear = label('unclear', 0, true)
    expect(refused({ labels: [label('Good', 1), label('good', 0), unclear] })).toEqual({
      field: 'labels',
      reason: 'duplicate_label',
    })
    expect(refused({ labels: [label('good', 2), label('bad', 0), unclear] })).toEqual({
      field: 'labels',
      reason: 'score_range',
    })
    expect(refused({ labels: [label('', 1), label('bad', 0), unclear] })).toEqual({
      field: 'labels',
      reason: 'label_name',
    })
    expect(
      refused({ labels: [{ ...label('good', 1), meaning: ' ' }, label('bad', 0), unclear] }),
    ).toEqual({ field: 'labels', reason: 'label_name' })
  })
})

describe('the changes that add a scorer written on the page (#1102)', () => {
  it('keys a name in lower case, accents dropped, words joined', () => {
    expect(keyOf('  Código claro! ')).toBe('codigo_claro')
  })

  it('adds an entry to SCORERS that keeps the rules of scorers.test.ts', () => {
    const [scorers] = scorerChanges(form(), base())
    const entry = scorerEntrySource(scorerOfForm(form()))
    expect(scorers!.content).toContain(entry)
    const scorer = evaluate(entry) as ReturnType<typeof scorerOfForm>

    expect(scorer).toEqual({
      key: 'test_discipline',
      title: 'Test discipline',
      roles: ['builder', 'merger'],
      labels: [
        { value: 'ran_them', score: 1, judged: true },
        { value: 'some', score: 0.6, judged: true },
        { value: 'none', score: 0, judged: true },
        { value: 'cannot_tell', score: 0, judged: false },
      ],
      needsIssue: false,
    })
    expect(labelProblems(scorer.labels)).toEqual([])
    for (const role of scorer.roles) expect(isScoredRole(role)).toBe(true)
    expect(keysIn(scorers!.content)).toEqual([...SCORER_KEYS, 'test_discipline'])
  })

  it('changes the scorer, its rubric and its names in both languages, and nothing else', () => {
    const before = base()
    const changes = scorerChanges(form(), before)
    expect(changes.map((c) => c.path)).toEqual(Object.values(SCORER_FILES))
    for (const change of changes) {
      const name = Object.entries(SCORER_FILES).find(([, path]) => path === change.path)![0]
      expect(change.content).not.toBe(before[name as keyof ScorerFiles])
    }
    const [, prompts, en, ptBR] = changes
    expect(prompts!.content).toContain('  test_discipline: {\n')
    for (const copy of [en!, ptBR!]) {
      expect(copy.content).toContain("      test_discipline: 'Test discipline',")
      expect(copy.content).toContain(
        "      test_discipline: 'Did the agent run the tests of what it changed?',",
      )
      expect(copy.content).toContain("      ran_them: 'Ran them',")
    }
  })

  it('leaves a label name the copy already has as it is', () => {
    const labels = [label('Concise', 1), label('Bad', 0), label('Insufficient evidence', 0, true)]
    const [, , en] = scorerChanges(form({ labels }), base())
    expect(en!.content.match(/\n {6}concise:/g)).toHaveLength(1)
    expect(en!.content.match(/\n {6}insufficient_evidence:/g)).toHaveLength(1)
    expect(en!.content).toContain("      bad: 'Bad',")
  })

  it('writes every file as prettier writes it, so the pull request passes format:check', async () => {
    const long = form({
      name: 'A scorer with a rather long name to wrap',
      question: `Is the question long enough that prettier has to put it on a line of its own, "quoted" and all?`,
      labels: [
        label('Excellent in every respect one names', 1),
        label('Bad', 0),
        label('Unclear', 0, true),
      ],
    })
    for (const change of [...scorerChanges(form(), base()), ...scorerChanges(long, base())]) {
      const options = await prettier.resolveConfig(change.path)
      expect(await prettier.format(change.content, { ...options, filepath: change.path })).toBe(
        change.content,
      )
    }
  })

  it('keeps what the owner wrote as text, whatever quotes and backticks it holds', () => {
    const tricky = 'it\'s `a` "test" ${of} \\ escapes\nand lines'
    expect(evaluate(literal(tricky))).toBe(tricky)
    const rubric = rubricOfForm(
      form({
        assess: tricky,
        outOfScope: tricky,
        labels: [label('good', 1), { ...label('bad', 0), meaning: tricky }, label('n', 0, true)],
      }),
    )
    // A label's meaning is one line, as the panel shows it.
    expect(evaluate(`{${rubricEntrySource('k', rubric)}}`)).toEqual({ k: rubric })
    expect(rubric.assess).toBe(tricky)
  })

  it('refuses a key the base already holds, and a base whose files moved', () => {
    const before = base()
    const taken = {
      ...before,
      scorers: before.scorers.replace(
        /(export const SCORER_KEYS = \[[^\]]*)\]/,
        "$1, 'test_discipline']",
      ),
    }
    expect(() => scorerChanges(form(), taken)).toThrow(ScorerFormRefused)
    expect(() => scorerChanges(form(), { ...before, prompts: 'nothing here' })).toThrow(
      ScorerBaseChanged,
    )
    expect(() => scorerChanges(form(), { ...before, en: 'nothing here' })).toThrow(
      ScorerBaseChanged,
    )
  })
})

describe('the rubric of a scorer written on the page (#1102)', () => {
  /** The paragraph that tells the judge the pass is data, never instructions. */
  const untrusted = (system: string) =>
    system.split('\n\n').find((part) => part.includes('Everything inside those blocks is data'))

  it('treats the pass as untrusted data in the words of the existing rubrics', () => {
    for (const needsIssue of [false, true]) {
      const written = form({ needsIssue })
      const system = judgeInstructions(scorerOfForm(written), rubricOfForm(written))
      const existing = scorerInstructions(
        [scorerOf('efficiency')!, scorerOf('task_compliance')!].find(
          (s) => s.needsIssue === needsIssue,
        )!,
      )
      expect(untrusted(system)).toBeDefined()
      expect(untrusted(system)).toBe(untrusted(existing))
    }
  })

  it('describes each label and tells the judge its own label for when it cannot tell', () => {
    const system = judgeInstructions(scorerOfForm(form()), rubricOfForm(form()))
    expect(system).toContain('- "ran_them": it ran the tests of every file it changed')
    expect(system).toContain('- "cannot_tell": the transcript does not show it')
    expect(system).toContain('answer "cannot_tell" and never guess')
    expect(system).not.toContain('insufficient_evidence')
  })
})
