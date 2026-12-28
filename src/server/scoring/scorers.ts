/**
 * The scorers of the factory's self-improvement (#1098, #1100): each one judges a finished agent pass on one
 * quality, from a closed list of labels. Pure: it reads and decides nothing about a pass.
 */

/** The agent roles a scorer may judge: the ones that work on a task with a transcript of their own. */
export const SCORED_ROLES = ['builder', 'reviewer', 'merger'] as const
export type ScoredRole = (typeof SCORED_ROLES)[number]

export const SCORER_KEYS = ['efficiency', 'task_compliance', 'verbosity', 'rework'] as const
export type ScorerKey = (typeof SCORER_KEYS)[number]

/**
 * One label a judge may answer. `judged` is false for a label that says the judge could not tell: it counts
 * neither as a pass nor as a failure, so an unreadable transcript never raises the pass rate.
 */
export type ScorerLabel = { value: string; score: number; judged: boolean }

export type Scorer = {
  key: ScorerKey
  /** What the scorer judges, as the panel and an issue name it. */
  title: string
  roles: readonly ScoredRole[]
  labels: readonly ScorerLabel[]
  /** Whether the judge needs the issue the task was created from. */
  needsIssue: boolean
  /**
   * What one verdict judges: one pass (the default), or a whole finished task, read from its review rounds, check
   * reworks and send-backs and recorded on the task's first builder pass (#1236).
   */
  subject?: 'pass' | 'task'
  /**
   * False for a scorer whose verdicts are not yet compared with what became of the tasks (#1235): its failures
   * are grouped and recorded as proposals as `trial` records them, and never filed, whatever the mode.
   */
  calibrated?: boolean
}

/** A judged label under this score failed. */
export const PASSING_SCORE = 0.5

const CANNOT_TELL: ScorerLabel = { value: 'insufficient_evidence', score: 0, judged: false }

const graded = (values: readonly [string, string, string, string]): ScorerLabel[] => [
  { value: values[0], score: 1, judged: true },
  { value: values[1], score: 0.75, judged: true },
  { value: values[2], score: 0.25, judged: true },
  { value: values[3], score: 0, judged: true },
  CANNOT_TELL,
]

export const SCORERS: readonly Scorer[] = [
  {
    key: 'efficiency',
    title: 'Efficiency',
    roles: ['builder', 'merger'],
    labels: graded(['efficient', 'minor_waste', 'significant_waste', 'severely_wasteful']),
    needsIssue: false,
  },
  {
    key: 'task_compliance',
    title: 'Task compliance',
    roles: ['builder'],
    labels: graded(['fully_compliant', 'minor_deviation', 'partial', 'non_compliant']),
    needsIssue: true,
  },
  {
    key: 'verbosity',
    title: 'Verbosity',
    roles: ['builder', 'reviewer'],
    labels: graded(['concise', 'minor_verbosity', 'significantly_verbose', 'severely_verbose']),
    needsIssue: false,
    // No outcome the factory observes says a pass was too verbose (#1659): it stays informational.
    calibrated: false,
  },
  {
    key: 'rework',
    title: 'Rework',
    roles: ['builder'],
    labels: graded([
      'no_avoidable_rework',
      'minor_avoidable_rework',
      'significant_avoidable_rework',
      'severe_avoidable_rework',
    ]),
    needsIssue: true,
    subject: 'task',
    calibrated: false,
  },
]

/** Whether a scorer judges a whole task rather than one pass. */
export const judgesTask = (scorer: Pick<Scorer, 'subject'>): boolean => scorer.subject === 'task'

export const scorerOf = (key: string): Scorer | undefined => SCORERS.find((s) => s.key === key)

export const labelOf = (scorer: Scorer, value: string): ScorerLabel | undefined =>
  scorer.labels.find((label) => label.value === value)

/** Whether a label is a failure: the judge could tell, and the score is under the passing one. */
export const failed = (label: ScorerLabel): boolean => label.judged && label.score < PASSING_SCORE

/** What can be wrong with a scorer's labels, each named once in the order the rules are checked. */
export const LABEL_PROBLEMS = [
  'duplicate_label',
  'score_range',
  'too_few_judged',
  'none_failing',
  'none_passing',
  'cannot_tell',
] as const
export type LabelProblem = (typeof LABEL_PROBLEMS)[number]

/**
 * The rules every scorer's labels keep (#1102): unique values, scores from 0 to 1, at least two judged labels,
 * one of them failing and one passing, and exactly one label that says the judge could not tell.
 */
export function labelProblems(labels: readonly ScorerLabel[]): LabelProblem[] {
  const judged = labels.filter((label) => label.judged)
  const broken: Record<LabelProblem, boolean> = {
    duplicate_label: new Set(labels.map((label) => label.value)).size !== labels.length,
    score_range: labels.some((label) => !(label.score >= 0 && label.score <= 1)),
    too_few_judged: judged.length < 2,
    none_failing: !judged.some((label) => label.score < PASSING_SCORE),
    none_passing: !judged.some((label) => label.score >= PASSING_SCORE),
    cannot_tell: labels.length - judged.length !== 1,
  }
  return LABEL_PROBLEMS.filter((problem) => broken[problem])
}

/** The label a scorer's judge answers when it cannot tell. */
export const cannotTellOf = (scorer: Pick<Scorer, 'labels'>): ScorerLabel | undefined =>
  scorer.labels.find((label) => !label.judged)

export const isScoredRole = (role: string): role is ScoredRole =>
  (SCORED_ROLES as readonly string[]).includes(role)
