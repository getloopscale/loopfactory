import { describe, expect, it } from 'vitest'

import {
  deliberateFailure,
  parseExploration,
  parseJourney,
  parseReproduction,
  parseVerification,
} from './answer'
import { DELIBERATE_FAILURES, PROOF_PREFIXES } from './journeys'

describe('deliberate failure evidence', () => {
  const tap = 'not ok 20 - release check intentionally fails'

  it('accepts complete numbered TAP failures with listed descriptions', () => {
    expect(deliberateFailure(tap)).toBe(true)
    expect(deliberateFailure(`${tap}\n# fail 1`)).toBe(true)
    expect(deliberateFailure(`${tap}\nnot ok 31 - This test deliberately fails.\n# fail 2`)).toBe(
      true,
    )
  })

  it.each([
    '# Subtest: release check intentionally fails',
    'ok 20 - release check intentionally fails',
    'not ok - release check intentionally fails',
    'not ok 20 - Error: release check intentionally fails',
    'not ok 20 - release check intentionally fails if setup broke',
    'not ok 20 - release check intentionally fails # TODO',
    `${tap}\n# fail 2`,
    `${tap}\n${tap}\n# fail 2`,
    `${tap}\nnot ok 31 - unexpected timeout\n# fail 2`,
  ])('rejects ambiguous or incomplete TAP evidence “%s”', (line) => {
    expect(deliberateFailure(line)).toBe(false)
  })

  it.each(DELIBERATE_FAILURES)('accepts only the complete statement “%s”', (phrase) => {
    expect(deliberateFailure(phrase)).toBe(true)
    for (const prefix of PROOF_PREFIXES) {
      expect(deliberateFailure(`${prefix} ${phrase}.`)).toBe(true)
    }
    expect(deliberateFailure(`Not true: ${phrase}`)).toBe(false)
    expect(deliberateFailure(`Expected “${phrase}”`)).toBe(false)
    expect(deliberateFailure(`${phrase} if setup failed`)).toBe(false)
    expect(deliberateFailure(`${phrase}.\nActual error: timeout`)).toBe(false)
  })

  it.each([
    'This test is not intended to fail.',
    'This test is meant to fail?',
    'Error: Error: This test is meant to fail.',
    'This test is meant\nto fail.',
    'This is intentionally fail',
    'The script was built to fail.',
    'Intentionally failing',
  ])('rejects an unlisted observation “%s”', (line) => {
    expect(deliberateFailure(line)).toBe(false)
  })
})

const seen = {
  title: 'The tag is missing',
  severity: 'high',
  steps: '1. Ask for a release.',
  expected: 'A tag appears.',
  actual: 'No tag appears.',
  evidence: [],
}

describe("reading a journey's answer", () => {
  it('keeps an inaccessible GitHub check unknown even with a verdict and findings', () => {
    const observed = 'Released v0.1.5 in the panel. GitHub required sign-in.'
    const evidence = [{ saw: 'Sign in' }]
    const barrier = { githubUnavailable: true, observed, evidence }
    const answer = JSON.stringify({
      ...barrier,
      prepared: true,
      passed: false,
      findings: [seen],
    })
    for (const response of [JSON.stringify(barrier), answer]) {
      expect(parseJourney(response)).toMatchObject({
        passed: undefined,
        observed,
        evidence,
        findings: [],
      })
    }
    for (const response of [barrier, { ...barrier, reproduced: true }]) {
      expect(parseReproduction(JSON.stringify(response))).toMatchObject({
        reproduced: false,
        observed,
        evidence,
      })
    }
  })

  it('does not infer an access barrier from a sign-in link on a readable page', () => {
    const answer = JSON.stringify({
      githubUnavailable: false,
      observed: 'Sign in link visible. The full tag list is missing the release tag.',
      passed: false,
      findings: [seen],
      reproduced: true,
    })
    expect(parseJourney(answer)).toMatchObject({ passed: false, findings: [seen] })
    expect(parseReproduction(answer)?.reproduced).toBe(true)
  })

  it('reads the verdict, what was seen and the findings', () => {
    const answer = `I went through it.\n${JSON.stringify({ passed: false, observed: 'No tag.', findings: [seen] })}`
    expect(parseJourney(answer)).toEqual({
      passed: false,
      observed: 'No tag.',
      findings: [seen],
      evidence: [],
    })
  })

  it('takes the last object that is an answer', () => {
    const answer = `{"passed":false,"observed":"draft"}\nthen\n{"passed":true,"observed":"final"}\n{"note":1}`
    expect(parseJourney(answer)).toEqual({
      passed: true,
      observed: 'final',
      findings: [],
      evidence: [],
    })
  })

  it.each([
    ['prose', 'It all worked.'],
    ['no verdict', '{"observed":"fine"}'],
    ['a verdict that is not a boolean', '{"passed":"yes","observed":"fine"}'],
    ['nothing seen', '{"passed":true,"observed":"  "}'],
  ])('is no answer for %s', (_name, answer) => {
    expect(parseJourney(answer)).toBeUndefined()
  })

  it('drops a finding without a title, an expectation or what was seen, and keeps the rest', () => {
    const findings = [
      { ...seen, title: '' },
      { ...seen, expected: 3 },
      { ...seen, actual: '' },
      seen,
    ]
    const answer = JSON.stringify({ passed: false, observed: 'x', findings })
    expect(parseJourney(answer)?.findings).toEqual([seen])
  })

  it('reads an unknown severity as medium and cuts a long title', () => {
    const findings = [{ ...seen, severity: 'catastrophic', title: 'a'.repeat(300) }]
    const [finding] = parseJourney(
      JSON.stringify({ passed: false, observed: 'x', findings }),
    )!.findings
    expect(finding.severity).toBe('medium')
    expect(finding.title).toHaveLength(120)
  })
})

describe("reading an explorer's answer", () => {
  it('reads its findings, which may be none', () => {
    expect(parseExploration(JSON.stringify({ findings: [seen] }))).toEqual([seen])
    expect(parseExploration('{"findings":[]}')).toEqual([])
  })

  it('is no answer without a list of findings', () => {
    expect(parseExploration('{"findings":"none"}')).toBeUndefined()
    expect(parseExploration('nothing')).toBeUndefined()
  })
})

describe("reading the second agent's verdict", () => {
  it('reads whether it reproduced the finding and what it saw', () => {
    expect(parseReproduction('{"reproduced":true,"observed":"Same: no tag."}')).toEqual({
      reproduced: true,
      observed: 'Same: no tag.',
      symptom: 'other',
      surface: 'unknown',
      evidence: [],
    })
  })

  it('reads the symptom and the affected route from the second pass', () => {
    const answer = JSON.stringify({
      reproduced: true,
      observed: 'queued',
      symptom: 'task_never_starts',
      surface: '/tasks/42?tab=work',
    })
    expect(parseReproduction(answer)).toMatchObject({
      symptom: 'task_never_starts',
      surface: '/tasks/[id]',
    })
  })

  it('keeps an unknown symptom as other and falls back to the evidence page', () => {
    const answer = JSON.stringify({
      reproduced: true,
      observed: 'blank',
      symptom: 'blank_screen',
      surface: 'a journey',
      evidence: [{ saw: 'blank', url: 'https://staging.example/inbox/?token=x#here' }],
    })
    expect(parseReproduction(answer)).toMatchObject({
      reproduced: true,
      symptom: 'other',
      surface: '/inbox',
    })
  })

  it.each(['{"reproduced":"yes","observed":"x"}', '{"reproduced":true}', 'I could not tell.'])(
    'is no answer for %s',
    (answer) => {
      expect(parseReproduction(answer)).toBeUndefined()
    },
  )
})

describe('reading the evidence of an answer', () => {
  const piece = {
    did: 'Opened Repositories.',
    saw: 'Internal server error',
    url: 'https://staging.example/repositories',
    shot: '01-repositories.png',
  }

  it('reads what was done and seen, the page and the screenshot, of the journey and of each finding', () => {
    const answer = JSON.stringify({
      passed: false,
      observed: 'x',
      evidence: [piece],
      findings: [{ ...seen, evidence: [piece] }],
    })

    const read = parseJourney(answer)!

    expect(read.evidence).toEqual([piece])
    expect(read.findings[0].evidence).toEqual([piece])
  })

  it('allows one proof per repository plus one overflow entry only for unavailable setup', () => {
    const evidence = Array(20).fill(piece)
    const answer = JSON.stringify({
      prepared: false,
      passed: false,
      observed: 'No eligible repository',
      evidence,
      findings: [{ ...seen, evidence }],
    })
    expect(parseJourney(answer)?.evidence).toHaveLength(12)
    expect(parseJourney(answer, 13)?.evidence).toHaveLength(14)
    expect(parseJourney(answer, 13)?.findings[0].evidence).toHaveLength(12)
    const prepared = JSON.stringify({ prepared: true, passed: false, observed: 'Failed', evidence })
    expect(parseJourney(prepared, 13)?.evidence).toHaveLength(12)
  })

  it('drops a piece that does not say what was seen', () => {
    const answer = JSON.stringify({ reproduced: true, observed: 'x', evidence: [{ did: 'y' }, 3] })

    expect(parseReproduction(answer)!.evidence).toEqual([])
  })

  it.each([
    ['a path', '../../etc/passwd.png'],
    ['a directory', 'shots/01.png'],
    ['another kind of file', '01.html'],
    ['a hidden file', '.png'],
  ])('keeps the piece and drops a screenshot named by %s', (_name, shot) => {
    const answer = JSON.stringify({
      reproduced: true,
      observed: 'x',
      evidence: [{ ...piece, shot }],
    })

    expect(parseReproduction(answer)!.evidence).toEqual([{ ...piece, shot: '' }])
  })

  it('keeps at most twelve pieces', () => {
    const many = Array.from({ length: 20 }, () => piece)
    const answer = JSON.stringify({ reproduced: true, observed: 'x', evidence: many })

    expect(parseReproduction(answer)!.evidence).toHaveLength(12)
  })
})

it('accepts only boolean preparation results', () => {
  for (const prepared of [false, true, 'true', null]) {
    const answer = parseJourney(JSON.stringify({ prepared, passed: false, observed: 'Last state' }))
    expect(answer?.prepared).toBe(typeof prepared === 'boolean' ? prepared : undefined)
  }
})

it('does not use an unavailable environment to confirm or clear product findings', () => {
  const outage = JSON.stringify({
    environmentUnavailable: true,
    observed: 'Staging stopped answering.',
    findings: [seen],
    reproduced: true,
  })
  expect(parseExploration(`{"findings":[]}\n${outage}`)).toBeUndefined()
  expect(parseReproduction(outage)).toMatchObject({
    reproduced: false,
    observed: 'Staging stopped answering.',
  })
})

it('gives an outage verdict the symptom and surface every reproduction carries', () => {
  const outage = JSON.stringify({
    environmentUnavailable: true,
    observed: 'Staging stopped answering.',
  })
  expect(parseReproduction(outage)).toMatchObject({ symptom: 'other', surface: 'unknown' })
})

describe('verification of a filed finding', () => {
  const pass = {
    completed: true,
    result: 'expected',
    observed: 'Suggestions appeared.',
    evidence: [{ did: 'Requested suggestions.', saw: 'Suggested checks' }],
  }

  it('distinguishes a confirmed fix from the same failure', () => {
    expect(parseVerification(JSON.stringify(pass))?.result).toBe('expected')
    expect(
      parseVerification(JSON.stringify({ ...pass, result: 'reproduced', completed: false }))
        ?.result,
    ).toBe('reproduced')
  })

  it.each([
    { completed: false },
    { completed: undefined },
    { result: 'inconclusive' },
    { result: undefined, reproduced: false },
    { environmentUnavailable: true },
    { githubUnavailable: true },
    { observed: '' },
    { evidence: [] },
    { evidence: [{ saw: 'Opened the page.' }] },
  ])('does not confirm a fix with %j', (change) => {
    expect(parseVerification(JSON.stringify({ ...pass, ...change }))).toBeUndefined()
  })

  it('rejects malformed or conflicting answers', () => {
    expect(parseVerification('unfinished')).toBeUndefined()
    expect(
      parseVerification(JSON.stringify(pass) + '\n{"environmentUnavailable":true}'),
    ).toBeUndefined()
  })
})
