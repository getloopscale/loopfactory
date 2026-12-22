import { and, count, desc, eq, isNotNull } from 'drizzle-orm'

import type {
  AutomationDecisionView,
  AutomationModeView,
  AutomationsView,
  AutomationView,
} from '../../shared/panel'
import type { Database } from '../db'
import {
  coordinatorAction,
  dogfoodRound,
  improverDecision,
  knowledgeCuration,
  repository,
  schedulerDecision,
  scorerVerdict,
  selfDeploy,
} from '../db/schema'
import { readSaved } from '../scoring/settings-store'

/** The decision tables an automation records its decisions in. */
export const DECISION_TABLES = [
  'coordinator_action',
  'scheduler_decision',
  'improver_decision',
  'knowledge_curation',
  'dogfood_round',
  'scorer_verdict',
  'self_deploy',
] as const
export type DecisionTable = (typeof DECISION_TABLES)[number]

const OFF_TRIAL_AUTO = ['off', 'trial', 'auto'] as const

/** A setting of an automation: the variable, the words it takes and the one it has when nothing sets it. */
type ModeSpec = {
  variable: string
  values: readonly string[]
  fallback: string
  /** The self-improvement mode the owner saved on its page goes over the variable (#1101). */
  saved?: true
  /** A repository may choose its own release mode over the variable. */
  perRepository?: true
}

const offTrialAuto = (variable: string): ModeSpec => ({
  variable,
  values: OFF_TRIAL_AUTO,
  fallback: 'trial',
})

const RELEASE_MODE: ModeSpec = {
  variable: 'FACTORY_RELEASE_MODE',
  values: ['manual', 'trial', 'auto'],
  fallback: 'manual',
  perRepository: true,
}

export type Automation = {
  /** The cron's name, which is its file under `crons/`, or the name of a step of every run. */
  id: string
  kind: 'cron' | 'step'
  schedule?: string
  modes: ModeSpec[]
  history?: DecisionTable
}

const cron = (
  id: string,
  schedule: string,
  modes: ModeSpec[] = [],
  history?: DecisionTable,
): Automation => ({ id, kind: 'cron', schedule, modes, history })

/**
 * What the factory does on its own: every cron under `crons/` (a test fails for one with no entry, or with a
 * schedule other than its file's), and the steps of a run that have a mode of their own. What each one does is
 * said by the panel's copy, under `automations.about`, in both languages.
 */
export const AUTOMATIONS: readonly Automation[] = [
  cron(
    'coordinate',
    '*/10 * * * *',
    [
      offTrialAuto('FACTORY_COORDINATOR_MODE'),
      offTrialAuto('FACTORY_REVIEW_PATTERN_MODE'),
      RELEASE_MODE,
    ],
    'coordinator_action',
  ),
  cron(
    'schedule',
    '*/2 * * * *',
    [offTrialAuto('FACTORY_SCHEDULER_MODE'), offTrialAuto('FACTORY_READINESS_MODE')],
    'scheduler_decision',
  ),
  cron('improve', '17 4 * * *', [offTrialAuto('FACTORY_IMPROVER_MODE')], 'improver_decision'),
  cron(
    'knowledge-curator',
    '*/30 * * * *',
    [offTrialAuto('FACTORY_KNOWLEDGE_CURATOR_MODE')],
    'knowledge_curation',
  ),
  cron('dogfood', '*/5 * * * *', [offTrialAuto('FACTORY_DOGFOOD_MODE')], 'dogfood_round'),
  cron('self-deploy', '*/10 * * * *', [offTrialAuto('FACTORY_SELF_DEPLOY_MODE')], 'self_deploy'),
  cron(
    'self-improve',
    '3-59/10 * * * *',
    [{ ...offTrialAuto('FACTORY_SELF_IMPROVEMENT_MODE'), saved: true }],
    'scorer_verdict',
  ),
  cron('watch-promotions', '*/5 * * * *', [
    offTrialAuto('FACTORY_LINE_STOP_MODE'),
    { variable: 'FACTORY_LINE_STOP_SCOPE', values: ['hold', 'fix_first'], fallback: 'hold' },
  ]),
  { id: 'lens', kind: 'step', modes: [offTrialAuto('FACTORY_LENS_MODE')] },
  cron('integrate-after-ci', '*/2 * * * *'),
  cron('publish-changesets', '* * * * *'),
  cron('watch-main', '* * * * *'),
  cron('retry-due', '*/5 * * * *'),
  cron('catch-up', '*/5 * * * *'),
  cron('poll-answers', '* * * * *'),
  cron('supervise', '*/5 * * * *'),
  cron('measure', '17 * * * *'),
  cron('knowledge-sync', '* * * * *'),
  cron('push-attention', '* * * * *'),
  cron('conversation-recover', '*/5 * * * *'),
  cron('code-idle', '* * * * *'),
  cron('prune-transcripts', '17 3 * * *'),
  cron('prune-ingress', '37 3 * * *'),
]

/** What the page needs besides the environment: what was saved, what repositories chose, and each newest decision. */
export type AutomationFacts = {
  savedSelfImprovementMode?: string
  releaseOverrides: number
  latest: Partial<Record<DecisionTable, AutomationDecisionView | null>>
}

/** The value of a setting in force. A word the factory refuses is shown as `invalid`, never as a default. */
export function modeOf(
  spec: ModeSpec,
  env: NodeJS.ProcessEnv,
  facts: Pick<AutomationFacts, 'savedSelfImprovementMode' | 'releaseOverrides'>,
): AutomationModeView {
  const overrides = spec.perRepository ? { overrides: facts.releaseOverrides } : {}
  if (spec.saved && facts.savedSelfImprovementMode)
    return {
      variable: spec.variable,
      value: facts.savedSelfImprovementMode,
      source: 'saved',
      ...overrides,
    }
  const raw = env[spec.variable]
  if (!raw)
    return { variable: spec.variable, value: spec.fallback, source: 'default', ...overrides }
  if (!spec.values.includes(raw))
    return { variable: spec.variable, value: 'invalid', raw, source: 'environment', ...overrides }
  return { variable: spec.variable, value: raw, source: 'environment', ...overrides }
}

/** Every automation with its settings in force and its newest decision. Reads nothing. */
export function automationsView(env: NodeJS.ProcessEnv, facts: AutomationFacts): AutomationsView {
  return {
    automations: AUTOMATIONS.map((a): AutomationView => {
      const view: AutomationView = {
        id: a.id,
        kind: a.kind,
        modes: a.modes.map((spec) => modeOf(spec, env, facts)),
      }
      if (a.schedule) view.schedule = a.schedule
      if (a.history) view.lastDecision = facts.latest[a.history] ?? null
      return view
    }),
  }
}

const iso = (at: Date) => at.toISOString()
const words = (...parts: (string | null | undefined)[]) =>
  parts.filter((part): part is string => Boolean(part)).join(' · ')

/** Each decision table's newest row, said in a line: the words are the table's own values, as stored. */
export const DECISION_OF = {
  coordinator_action: (r: {
    action: string
    exceptionKind: string
    outcome: string
    taskId: number
    reason: string
    at: Date
  }): AutomationDecisionView => ({
    table: 'coordinator_action',
    at: iso(r.at),
    summary: words(r.action, r.exceptionKind, r.outcome, `task ${r.taskId}`),
    reason: r.reason,
  }),
  scheduler_decision: (r: {
    kind: string
    mode: string
    taskId: number
    createdAt: Date
  }): AutomationDecisionView => ({
    table: 'scheduler_decision',
    at: iso(r.createdAt),
    summary: words(r.kind, r.mode, `task ${r.taskId}`),
  }),
  improver_decision: (r: {
    outcome: string
    mode: string
    repository: string
    kind: string
    reason: string
    createdAt: Date
  }): AutomationDecisionView => ({
    table: 'improver_decision',
    at: iso(r.createdAt),
    summary: words(r.outcome, r.mode, r.repository, r.kind),
    reason: r.reason,
  }),
  knowledge_curation: (r: {
    action: string
    mode: string
    status: string
    repository: string
    createdAt: Date
  }): AutomationDecisionView => ({
    table: 'knowledge_curation',
    at: iso(r.createdAt),
    summary: words(r.action, r.mode, r.status, r.repository),
  }),
  dogfood_round: (r: {
    tag: string
    mode: string
    state: string
    repository: string
    startedAt: Date
  }): AutomationDecisionView => ({
    table: 'dogfood_round',
    at: iso(r.startedAt),
    summary: words(r.tag, r.mode, r.state, r.repository),
  }),
  scorer_verdict: (r: {
    scorer: string
    role: string
    label: string | null
    outcome: string
    createdAt: Date
  }): AutomationDecisionView => ({
    table: 'scorer_verdict',
    at: iso(r.createdAt),
    summary: words(r.scorer, r.role, r.label ?? r.outcome),
  }),
  self_deploy: (r: {
    tag: string | null
    mode: string
    outcome: string
    reason: string
    createdAt: Date
  }): AutomationDecisionView => ({
    table: 'self_deploy',
    at: iso(r.createdAt),
    summary: words(r.outcome, r.mode, r.tag),
    reason: r.reason,
  }),
}

const or = <T>(row: T | undefined, as: (row: T) => AutomationDecisionView) => (row ? as(row) : null)

/** Reads what `automationsView` needs: the saved self-improvement mode, the release overrides and each newest row. */
export async function readAutomationFacts(db: Database): Promise<AutomationFacts> {
  const [saved, overrides, coordinator, scheduler, improver, curation, round, verdict, deploy] =
    await Promise.all([
      readSaved(db),
      db
        .select({ n: count() })
        .from(repository)
        .where(and(eq(repository.enabled, true), isNotNull(repository.releaseMode))),
      db.select().from(coordinatorAction).orderBy(desc(coordinatorAction.at)).limit(1),
      db.select().from(schedulerDecision).orderBy(desc(schedulerDecision.createdAt)).limit(1),
      db.select().from(improverDecision).orderBy(desc(improverDecision.createdAt)).limit(1),
      db.select().from(knowledgeCuration).orderBy(desc(knowledgeCuration.createdAt)).limit(1),
      db.select().from(dogfoodRound).orderBy(desc(dogfoodRound.startedAt)).limit(1),
      db.select().from(scorerVerdict).orderBy(desc(scorerVerdict.createdAt)).limit(1),
      db.select().from(selfDeploy).orderBy(desc(selfDeploy.createdAt)).limit(1),
    ])
  return {
    savedSelfImprovementMode: saved.mode,
    releaseOverrides: overrides[0]?.n ?? 0,
    latest: {
      coordinator_action: or(coordinator[0], DECISION_OF.coordinator_action),
      scheduler_decision: or(scheduler[0], DECISION_OF.scheduler_decision),
      improver_decision: or(improver[0], DECISION_OF.improver_decision),
      knowledge_curation: or(curation[0], DECISION_OF.knowledge_curation),
      dogfood_round: or(round[0], DECISION_OF.dogfood_round),
      scorer_verdict: or(verdict[0], DECISION_OF.scorer_verdict),
      self_deploy: or(deploy[0], DECISION_OF.self_deploy),
    },
  }
}
