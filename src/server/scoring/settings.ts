import { z } from 'zod'

import { modeFromEnv, type CoordinatorMode } from '../coordinator/mode'

import { DEFAULT_FALSE_PASS_MAX } from './calibration'
import { sampleRate } from './decide'
import { defaultJudgeModel } from './judge-model'
import { SCORERS, SCORER_KEYS, type ScorerKey } from './scorers'

/**
 * What the owner set on the Self-improvement page (#1101): the mode, and for each scorer whether it judges,
 * how much it samples and on which model. Pure: it reads and writes nothing. A value nobody saved comes from
 * the environment, so a factory with nothing saved runs as it did before the page had settings.
 */

/** A model as a provider names it: letters, digits and the marks a model id uses, nothing a shell or a URL reads. */
export const JudgeModel = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, 'a model id holds letters, digits and . _ : / - only')

export const Sample = z.number().int().min(0).max(100)

/** The most of the passes a person failed a judge may pass and still be trusted, a share from 0 to 1 (#1235). */
export const FalsePassMax = z.number().min(0).max(1)

const ScorerChoice = z
  .object({
    enabled: z.boolean().optional(),
    sample: Sample.optional(),
    /** `null` goes back to the default model. */
    model: JudgeModel.nullable().optional(),
  })
  .strict()

/** What a save may hold: only the fields the owner changed. */
export const SettingsChange = z
  .object({
    mode: z.enum(['off', 'trial', 'auto']).optional(),
    scorers: z.partialRecord(z.enum(SCORER_KEYS), ScorerChoice).optional(),
    falsePassMax: FalsePassMax.optional(),
  })
  .strict()
export type SettingsChange = z.infer<typeof SettingsChange>

export type SavedScorer = { enabled?: boolean; sample?: number; model?: string }
/** What is stored: only what was chosen, so a default that changes later still reaches the rest. */
export type SavedSettings = {
  mode?: CoordinatorMode
  scorers?: Partial<Record<ScorerKey, SavedScorer>>
  falsePassMax?: number
}

const Saved = z.object({
  mode: z.enum(['off', 'trial', 'auto']).optional().catch(undefined),
  scorers: z
    .partialRecord(
      z.enum(SCORER_KEYS),
      z.object({
        enabled: z.boolean().optional().catch(undefined),
        sample: Sample.optional().catch(undefined),
        model: JudgeModel.optional().catch(undefined),
      }),
    )
    .optional()
    .catch(undefined),
  falsePassMax: FalsePassMax.optional().catch(undefined),
})

/**
 * A stored value with only the scorers the list still holds: one saved for a retired scorer (`verbosity`, #1947)
 * is dropped, so it never makes the others unreadable.
 */
function knownScorers(json: unknown): unknown {
  if (typeof json !== 'object' || json === null) return json
  const scorers = (json as { scorers?: unknown }).scorers
  if (typeof scorers !== 'object' || scorers === null || Array.isArray(scorers)) return json
  const kept = Object.fromEntries(
    Object.entries(scorers).filter(([key]) => (SCORER_KEYS as readonly string[]).includes(key)),
  )
  return { ...json, scorers: kept }
}

/** What a stored value says. A value that does not read is nothing saved, never an error that stops the cron. */
export function parseSaved(raw: string | undefined): SavedSettings {
  if (raw === undefined) return {}
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return {}
  }
  const read = Saved.safeParse(knownScorers(json))
  return read.success ? read.data : {}
}

/** The stored settings after a change: a field the change does not name keeps what it had. */
export function withChange(saved: SavedSettings, change: SettingsChange): SavedSettings {
  const scorers: Partial<Record<ScorerKey, SavedScorer>> = { ...saved.scorers }
  for (const key of SCORER_KEYS) {
    const choice = change.scorers?.[key]
    if (!choice) continue
    const next: SavedScorer = { ...scorers[key] }
    if (choice.enabled !== undefined) next.enabled = choice.enabled
    if (choice.sample !== undefined) next.sample = choice.sample
    if (choice.model === null) delete next.model
    else if (choice.model !== undefined) next.model = choice.model
    scorers[key] = next
  }
  const falsePassMax = change.falsePassMax ?? saved.falsePassMax
  return {
    ...((change.mode ?? saved.mode) ? { mode: change.mode ?? saved.mode } : {}),
    scorers,
    ...(falsePassMax === undefined ? {} : { falsePassMax }),
  }
}

export type ScorerSetting = {
  scorer: ScorerKey
  enabled: boolean
  /** The share of finished passes it judges, a whole percentage. */
  sample: number
  model: string
  /** Whether the owner chose the model, or it is the default. */
  modelChosen: boolean
  /** The model it runs on when the owner chose none. */
  defaultModel: string
}

export type Settings = {
  mode: CoordinatorMode
  scorers: ScorerSetting[]
  /** A judge that passed a larger share of the passes a person failed is not calibrated. */
  falsePassMax: number
}

/** The settings in force: what was saved over what the environment says. */
export function resolve(saved: SavedSettings, env: NodeJS.ProcessEnv): Settings {
  const sample = sampleRate(env)
  return {
    mode: saved.mode ?? modeFromEnv(env, 'FACTORY_SELF_IMPROVEMENT_MODE'),
    scorers: SCORERS.map((scorer) => {
      const own = saved.scorers?.[scorer.key]
      const defaultModel = defaultJudgeModel(scorer.key, env)
      return {
        scorer: scorer.key,
        enabled: own?.enabled ?? true,
        sample: own?.sample ?? sample,
        model: own?.model ?? defaultModel,
        modelChosen: own?.model !== undefined,
        defaultModel,
      }
    }),
    falsePassMax: saved.falsePassMax ?? DEFAULT_FALSE_PASS_MAX,
  }
}

const of = (settings: Settings, scorer: ScorerKey) =>
  settings.scorers.find((s) => s.scorer === scorer)

/** The share of passes a scorer judges on the hourly pass: nothing while it is turned off. */
export const rateOf =
  (settings: Settings) =>
  (scorer: ScorerKey): number => {
    const own = of(settings, scorer)
    return own?.enabled ? own.sample : 0
  }

/** The model a scorer's judge runs on. */
export const modelOf =
  (settings: Settings, env: NodeJS.ProcessEnv) =>
  (scorer: ScorerKey): string =>
    of(settings, scorer)?.model ?? defaultJudgeModel(scorer, env)
