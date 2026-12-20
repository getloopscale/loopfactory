import { describe, expect, it } from 'vitest'

import { SAMPLE_RUN, sampleAt, sampleLength, type SampleRun } from '../../shared/sample-run'
import { TASK_STAGES } from '../db/schema'

import { redactSecrets } from './transcript'

/** Every string in the recording, wherever it sits. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings)
  return []
}

const stages = (run: SampleRun) => run.steps.map((s) => s.stage)

describe('the recorded sample run (#1107)', () => {
  it('holds only stages transitions.ts still has', () => {
    // transitions.ts declares its table over TASK_STAGES: a stage dropped there fails here.
    const known: readonly string[] = TASK_STAGES
    expect(stages(SAMPLE_RUN).filter((stage) => !known.includes(stage))).toEqual([])
  })

  it('goes from intake to released through the plan, the checks, the review and the pull request', () => {
    const recorded = stages(SAMPLE_RUN)
    expect(recorded[0]).toBe('intake')
    expect(recorded.at(-1)).toBe('released')
    for (const stage of [
      'sandbox',
      'plan',
      'build',
      'push',
      'verify',
      'review',
      'merge',
      'pr',
      'done',
    ])
      expect(recorded).toContain(stage)
    // The stages of a successful run come in the order TASK_STAGES lists them, apart from a rework going back.
    const firstSeen = [...new Set(recorded)]
    const order = firstSeen.map((stage) => TASK_STAGES.indexOf(stage))
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('dates a step only from the public record, in time order, and says where each step is read from', () => {
    for (const step of SAMPLE_RUN.steps) expect(step.source.trim()).not.toBe('')
    const times = SAMPLE_RUN.steps.flatMap((s) => (s.at === null ? [] : [Date.parse(s.at)]))
    expect(times.every((t) => Number.isFinite(t))).toBe(true)
    expect(times).toEqual([...times].sort((a, b) => a - b))
    // Nothing is filled in for the replay: no part carries a time of its own beside the deliveries' tags.
    expect(Object.keys(SAMPLE_RUN.plan)).not.toContain('at')
    for (const review of SAMPLE_RUN.reviews) expect(Object.keys(review)).not.toContain('at')
    expect(Object.keys(SAMPLE_RUN.provenance)).not.toContain('reconstructed')
  })

  it('ties the plan, the checks, the reviews and the deliveries to the stage that made them', () => {
    const stageAt = (step: number) => SAMPLE_RUN.steps[step]?.stage
    expect(stageAt(SAMPLE_RUN.plan.step)).toBe('plan')
    expect(stageAt(SAMPLE_RUN.checks.step)).toBe('verify')
    expect(SAMPLE_RUN.steps[SAMPLE_RUN.checks.step]!.detail?.sha).toBe(SAMPLE_RUN.checks.sha)
    for (const review of SAMPLE_RUN.reviews) {
      expect(stageAt(review.step)).toBe('review')
      expect(SAMPLE_RUN.steps[review.step]!.detail).toMatchObject({
        reviewer: review.reviewer,
        sha: review.sha,
      })
    }
    for (const delivery of SAMPLE_RUN.deliveries)
      expect(stageAt(delivery.step)).toBe(delivery.kind === 'release' ? 'released' : 'done')
    const released = SAMPLE_RUN.steps.at(-1)!.detail
    expect(released?.tag).toBe(SAMPLE_RUN.deliveries.find((d) => d.kind === 'release')?.tag)
  })

  it('keeps the plan, the checks, an approving review, the pull request and the release', () => {
    expect(SAMPLE_RUN.plan.files.length).toBeGreaterThan(0)
    expect(SAMPLE_RUN.checks.runs.length).toBeGreaterThan(0)
    expect(SAMPLE_RUN.reviews.at(-1)?.verdict).toBe('approve')
    expect(SAMPLE_RUN.pullRequestUrl).toBe(SAMPLE_RUN.provenance.pullRequest)
    expect(SAMPLE_RUN.deliveries.map((d) => d.kind)).toContain('release')
  })

  it('is redacted like every stored step', () => {
    for (const text of strings(SAMPLE_RUN)) expect(redactSecrets(text)).toBe(text)
  })

  it('quotes no code and links only to the public repository it comes from', () => {
    const texts = strings(SAMPLE_RUN)
    expect(texts.filter((text) => /```|\bimport\s|=>|\bfunction\b|[{};]\s*$/m.test(text))).toEqual(
      [],
    )
    const links = texts.filter((text) => text.startsWith('http'))
    expect(links.length).toBeGreaterThan(0)
    for (const link of links)
      expect(link.startsWith(`https://github.com/${SAMPLE_RUN.provenance.repository}/`)).toBe(true)
  })

  it('says where it comes from', () => {
    expect(SAMPLE_RUN.provenance.repository).toBe(SAMPLE_RUN.task.repository)
    expect(SAMPLE_RUN.provenance.issue).toBe(
      `https://github.com/${SAMPLE_RUN.task.repository}/issues/${SAMPLE_RUN.task.issueNumber}`,
    )
    expect(SAMPLE_RUN.provenance.source).not.toBe('')
  })
})

describe('sampleAt', () => {
  it('shows one more stage at each step, in the recorded order', () => {
    for (let step = 0; step < sampleLength(); step++) {
      const view = sampleAt(step)
      expect(view.steps.map((e) => e.stage)).toEqual(stages(SAMPLE_RUN).slice(0, step + 1))
      expect(view.stage).toBe(SAMPLE_RUN.steps[step]!.stage)
      expect(view.last).toBe(step === sampleLength() - 1)
    }
  })

  it('reveals the plan, the checks, the reviews and the pull request only once the run had them', () => {
    const at = (stage: string) => stages(SAMPLE_RUN).indexOf(stage as never)
    expect(sampleAt(at('sandbox')).plans).toEqual([])
    expect(sampleAt(at('plan')).plans).toHaveLength(1)
    expect(sampleAt(at('push')).evidence).toEqual([])
    expect(sampleAt(at('verify')).evidence).toHaveLength(SAMPLE_RUN.checks.runs.length)
    expect(sampleAt(at('verify')).reviews).toEqual([])
    expect(sampleAt(at('review')).reviews.map((r) => r.verdict)).toEqual(['approve'])
    expect(sampleAt(at('merge')).pullRequestUrl).toBeNull()
    expect(sampleAt(at('pr')).pullRequestUrl).toBe(SAMPLE_RUN.pullRequestUrl)
    expect(sampleAt(at('done')).release).toBeNull()
    expect(sampleAt(at('done')).deliveries.map((d) => d.kind)).toEqual(['prerelease'])
    const end = sampleAt(sampleLength() - 1)
    expect(end.release?.tag).toBe(SAMPLE_RUN.deliveries.find((d) => d.kind === 'release')?.tag)
    expect(end.deliveries).toHaveLength(SAMPLE_RUN.deliveries.length)
  })

  it('gives no time to a part the public record does not date', () => {
    const end = sampleAt(sampleLength() - 1)
    expect(end.plans.map((p) => p.at)).toEqual([''])
    expect(end.reviews.every((r) => r.at === '')).toBe(true)
    expect(end.evidence.every((e) => e.at === '')).toBe(true)
    expect(end.steps.filter((s) => s.at === null).length).toBeGreaterThan(0)
  })

  it('stays within the recording', () => {
    expect(sampleAt(-3).step).toBe(0)
    expect(sampleAt(999).step).toBe(sampleLength() - 1)
  })
})
