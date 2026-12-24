import { jsonObjects, verdictDocument } from '../factory/review'

import { SEVERITIES, SYMPTOMS, pageSurface, type Severity, type Symptom } from './decide'
import { DELIBERATE_FAILURES, PROOF_PREFIXES } from './journeys'

/** Reads what a release check agent ended with. Pure: an answer that is not the JSON asked for is no answer. */

const TITLE_MAX = 120
const TEXT_MAX = 3_000

/** Default limit per answer and fixed limit per finding. */
export const EVIDENCE_MAX = 12
/** A screenshot is named by its file in the pass's own directory, never by a path. */
export const SHOT_NAME = /^[\w-][\w.-]{0,79}\.png$/

/** One thing the agent did and what the screen showed, with the screenshot it kept of it. */
export type SeenEvidence = {
  /** What the agent did; empty when it only looked. */
  did: string
  saw: string
  /** The address of the page; empty when it gave none. */
  url: string
  /** The file name of the screenshot; empty when it kept none. */
  shot: string
}

export type SeenFinding = {
  title: string
  severity: Severity
  steps: string
  expected: string
  actual: string
  evidence: SeenEvidence[]
}

export type JourneyAnswer = {
  prepared?: boolean
  passed: boolean | undefined
  observed: string
  findings: SeenFinding[]
  evidence: SeenEvidence[]
}
export type ReproductionAnswer = {
  symptom: Symptom
  surface: string
  reproduced: boolean
  observed: string
  evidence: SeenEvidence[]
}

const text = (value: unknown, max = TEXT_MAX) =>
  typeof value === 'string' ? value.trim().slice(0, max) : ''

// Match the whole observation against the same closed list the journey gives the agent.
const proofStatements = new Set(
  ['', ...PROOF_PREFIXES].flatMap((prefix) =>
    DELIBERATE_FAILURES.map((phrase) => [prefix, phrase].filter(Boolean).join(' ').toLowerCase()),
  ),
)

const tapDescriptions = new Set(DELIBERATE_FAILURES.map((phrase) => phrase.toLowerCase()))

export function deliberateFailure(observation: string): boolean {
  const text = observation.trim().toLowerCase()
  if (proofStatements.has(text.replace(/[.!]$/, ''))) return true

  // One repository has one evidence entry, even when several TAP tests failed.
  const lines = text.split(/\r?\n/)
  const summary = /^# fail ([1-9]\d*)$/.exec(lines[lines.length - 1])
  if (summary) lines.pop()
  if (lines.length !== Number(summary?.[1] ?? 1)) return false
  const seen = new Set<string>()
  for (const line of lines) {
    const match = /^not ok ([1-9]\d*) - (.+)$/.exec(line)
    if (!match || seen.has(match[1]) || !tapDescriptions.has(match[2].replace(/[.!]$/, ''))) {
      return false
    }
    seen.add(match[1])
  }
  return true
}

/** The last JSON object of the answer that `read` accepts, as in a plan. */
function last<T>(answer: string, read: (parsed: Record<string, unknown>) => T | undefined) {
  for (const candidate of jsonObjects(answer).reverse()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const value = read(parsed as Record<string, unknown>)
    if (value !== undefined) return value
  }
  return undefined
}

/** One piece of evidence, or nothing when it does not say what was seen. */
function piece(value: unknown): SeenEvidence | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const saw = text(raw.saw)
  if (saw === '') return undefined
  const shot = text(raw.shot, 200)
  return {
    did: text(raw.did),
    saw,
    url: text(raw.url, 500),
    shot: SHOT_NAME.test(shot) ? shot : '',
  }
}

const evidence = (value: unknown, limit = EVIDENCE_MAX): SeenEvidence[] =>
  Array.isArray(value) ? value.flatMap((item) => piece(item) ?? []).slice(0, limit) : []

/** One finding, or nothing when it lacks a title, what was expected or what was seen. */
function finding(value: unknown): SeenFinding | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const title = text(raw.title, TITLE_MAX)
  const expected = text(raw.expected)
  const actual = text(raw.actual)
  if (title === '' || expected === '' || actual === '') return undefined
  const severity = SEVERITIES.find((s) => s === raw.severity) ?? 'medium'
  return {
    title,
    severity,
    steps: text(raw.steps),
    expected,
    actual,
    evidence: evidence(raw.evidence),
  }
}

const findings = (value: unknown): SeenFinding[] =>
  Array.isArray(value) ? value.flatMap((item) => finding(item) ?? []) : []

function unavailableReason(parsed: Record<string, unknown>) {
  if (parsed.environmentUnavailable === true) return 'Staging was unavailable.'
  if (parsed.githubUnavailable === true) return 'GitHub required sign-in to verify the result.'
  return undefined
}

/** `{"passed":bool,"observed":"...","evidence":[...],"findings":[...]}`: what an agent saw of a journey against its oracle. */
export function parseJourney(answer: string, repositoryCount = 0): JourneyAnswer | undefined {
  return last(answer, (parsed) => {
    const observed = text(parsed.observed)
    const unavailable = unavailableReason(parsed)
    if (unavailable) {
      return {
        passed: undefined,
        observed: observed || unavailable,
        findings: [],
        evidence: evidence(parsed.evidence),
      }
    }
    if (typeof parsed.passed !== 'boolean' || observed === '') return undefined
    // Keep one extra observation so truncation cannot make conflicting evidence look complete.
    const limit =
      parsed.prepared === false && !parsed.passed
        ? Math.max(EVIDENCE_MAX, repositoryCount + 1)
        : EVIDENCE_MAX
    return {
      ...(typeof parsed.prepared === 'boolean' && { prepared: parsed.prepared }),
      passed: parsed.passed,
      observed,
      findings: findings(parsed.findings),
      evidence: evidence(parsed.evidence, limit),
    }
  })
}

/** `{"findings":[...]}`: what an agent that explored on its own saw go wrong, which may be nothing. */
export function parseExploration(answer: string): SeenFinding[] | undefined {
  // An outage is a final answer, but cannot vouch for earlier findings being gone.
  const result = last(answer, (parsed) => {
    if (parsed.environmentUnavailable === true) return null
    return Array.isArray(parsed.findings) ? findings(parsed.findings) : undefined
  })
  return result ?? undefined
}

/** `{"reproduced":bool,"observed":"..."}`: the second agent's verdict over one finding. */
export function parseReproduction(answer: string): ReproductionAnswer | undefined {
  return last(answer, (parsed) => {
    const observed = text(parsed.observed)
    const unavailable = unavailableReason(parsed)
    if (unavailable) {
      return {
        reproduced: false,
        observed: observed || unavailable,
        symptom: 'other' as const,
        surface: 'unknown',
        evidence: evidence(parsed.evidence),
      }
    }
    if (typeof parsed.reproduced !== 'boolean' || observed === '') return undefined
    const pieces = evidence(parsed.evidence)
    const surface =
      pageSurface(text(parsed.surface, 500)) ??
      [...pieces]
        .reverse()
        .map((piece) => pageSurface(piece.url))
        .find(Boolean) ??
      'unknown'
    return {
      reproduced: parsed.reproduced,
      observed,
      symptom: SYMPTOMS.find((symptom) => symptom === parsed.symptom) ?? 'other',
      surface,
      evidence: pieces,
    }
  })
}

/** A negative reproduction alone also covers a blocked pass, so it cannot verify a fix. */
export function parseVerification(answer: string):
  | {
      result: 'expected' | 'reproduced'
      observed: string
      evidence: SeenEvidence[]
    }
  | undefined {
  const parsed = verdictDocument(answer)
  if (!parsed || unavailableReason(parsed)) return undefined
  const observed = text(parsed.observed)
  const pieces = evidence(parsed.evidence)
  const result = parsed.result
  if (!observed || !pieces.some((piece) => piece.did)) return undefined
  if (result !== 'reproduced' && !(result === 'expected' && parsed.completed === true))
    return undefined
  return { result, observed, evidence: pieces }
}
