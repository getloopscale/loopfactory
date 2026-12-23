import { describe, expect, it, vi } from 'vitest'

import { assistantTools } from '../factory/assistant'
import { OUTSIDE_THE_PLAN, type Finding } from '../factory/review'

import type { TaskException } from './exceptions'
import {
  judgeSameDefect,
  lastRounds,
  parseSameDefect,
  SAME_DEFECT_SPEC,
  sameDefectMessage,
  type SameDefectDeps,
} from './review-same-defect'
import type { ReviewRound } from './scope'

const finding = (issue: string, severity: Finding['severity'] = 'major'): Finding => ({
  severity,
  issue,
})
const round = (n: number, findings: Finding[], verdict: ReviewRound['verdict'] = 'changes') => ({
  round: n,
  sha: `sha${n}000000`,
  verdict,
  summary: `summary ${n}`,
  findings,
})

/** #1302: every round found the verdict parser misreading prose in another way. */
const parserRounds = [
  round(1, [finding('the parser reads `[0, limit)` as an array'), finding('style', 'minor')]),
  round(2, [finding('the parser reads `{owner}` as an object')]),
  round(3, [finding('a malformed array prefix is read as a verdict')]),
  round(4, [finding('prose with a bracket is read as findings')]),
]

describe('the same-defect judge', () => {
  it('answers in one round, with no tool and no knowledge (#910)', () => {
    expect(SAME_DEFECT_SPEC.knowledge).toBe(false)
    expect(Object.keys(assistantTools(SAME_DEFECT_SPEC))).toEqual([])
    expect(SAME_DEFECT_SPEC.asks).toEqual({})
  })
})

describe('the rounds it reads', () => {
  it('are the last three, with only their blocking findings', () => {
    const rounds = lastRounds([
      ...parserRounds.slice(0, 3),
      round(4, [finding('one more'), finding(OUTSIDE_THE_PLAN)]),
    ])!
    expect(rounds.map((r) => r.round)).toEqual([2, 3, 4])
    expect(rounds[2].findings).toEqual([finding('one more')])
  })

  it('are none when fewer than three rounds asked for changes in a row', () => {
    expect(lastRounds(parserRounds.slice(0, 2))).toBeUndefined()
    expect(lastRounds([...parserRounds.slice(0, 3), round(4, [], 'approve')])).toBeUndefined()
    expect(lastRounds([...parserRounds.slice(0, 3), round(4, [], 'invalid')])).toBeUndefined()
    expect(
      lastRounds([...parserRounds.slice(0, 3), round(4, [finding('nit', 'minor')])]),
    ).toBeUndefined()
  })

  it('are given whole: a finding of another class past any length is not cut away', () => {
    const long = (n: number) =>
      Array.from({ length: 12 }, (_, i) =>
        finding(`the parser misreads prose ${n}.${i} `.repeat(20)),
      )
    const rounds = [1, 2, 3].map((n) => round(n, [...long(n), finding(`a race in the cache ${n}`)]))
    const message = sameDefectMessage(lastRounds(rounds)!)
    expect(message).toBeDefined()
    for (const n of [1, 2, 3]) expect(message).toContain(`a race in the cache ${n}`)
  })

  it('are not classified at all when they are too long to give whole', () => {
    const huge = [1, 2, 3].map((n) => round(n, [finding('x'.repeat(40_000))]))
    expect(sameDefectMessage(lastRounds(huge)!)).toBeUndefined()
  })

  it("keep the reviewer's class of each finding when it has one", () => {
    const classed = [1, 2, 3].map((n) =>
      round(n, [{ severity: 'major', class: 'checkpoint contradicted', issue: `tag ${n}` }]),
    )
    const message = sameDefectMessage(lastRounds(classed)!)!
    expect(message.match(/\[class: checkpoint contradicted\]/g)).toHaveLength(3)
  })

  it('are given as findings alone, fenced as data, with no summary or minor finding', () => {
    const message = sameDefectMessage(lastRounds(parserRounds)!)!
    expect(message.startsWith('<review-rounds>')).toBe(true)
    expect(message).toContain('`{owner}`')
    expect(message).not.toContain('summary')
    expect(message).not.toContain('style')
  })
})

describe("the judge's answer", () => {
  it('names the defect only for a plain yes with a name', () => {
    expect(parseSameDefect('{"same":true,"defect":"the parser misreads prose"}')).toBe(
      'the parser misreads prose',
    )
    expect(parseSameDefect('{"same":false,"defect":""}')).toBeUndefined()
    expect(parseSameDefect('{"same":true,"defect":"  "}')).toBeUndefined()
    expect(parseSameDefect('{"same":"yes","defect":"x"}')).toBeUndefined()
    expect(parseSameDefect('they are the same defect')).toBeUndefined()
    expect(parseSameDefect('{"same":true,')).toBeUndefined()
  })

  it('reads only the whole answer, never an object nested in it or beside it', () => {
    const nested = '{"same":false,"example":{"same":true,"defect":"x"}}'
    expect(parseSameDefect(nested)).toBeUndefined()
    expect(
      parseSameDefect('{"same":false,"defect":""}\n{"same":true,"defect":"x"}'),
    ).toBeUndefined()
    expect(
      parseSameDefect('{"same":true,"defect":"x"}\n{"same":false,"defect":""}'),
    ).toBeUndefined()
    expect(parseSameDefect('I think so: {"same":true,"defect":"x"}')).toBeUndefined()
    expect(parseSameDefect('{"same":true,"defect":"x"} is my answer')).toBeUndefined()
    expect(parseSameDefect('{"same": tru, "e": {"same":true,"defect":"x"}}')).toBeUndefined()
    expect(parseSameDefect('{"same":true,"defect":"x","extra":1}')).toBeUndefined()
  })

  it('accepts the whole answer in one fenced json block', () => {
    expect(parseSameDefect('```json\n{"same":true,"defect":"x"}\n```')).toBe('x')
  })
})

describe('judging a plateau', () => {
  const plateau = { kind: 'review_plateau', taskId: 3, head: 'h@1', evidence: 'e' } as TaskException
  const deps = (rounds: ReviewRound[], judge?: SameDefectDeps['sameDefectJudge']) => {
    const chain = (): unknown =>
      new Proxy(
        {},
        {
          get: (_, key) =>
            key === 'then' ? (done: (v: unknown) => void) => done(rounds) : () => chain(),
        },
      )
    return { db: { select: () => chain() }, sameDefectJudge: judge } as unknown as SameDefectDeps
  }
  const answering = (response: string) => vi.fn(async () => ({ response, cost: 0.01 }))

  it('makes it a review_same_defect when the judge names one defect', async () => {
    const judge = answering('{"same":true,"defect":"the parser misreads prose"}')
    const judged = await judgeSameDefect(deps(parserRounds, judge), plateau)
    expect(judged).toMatchObject({
      kind: 'review_same_defect',
      defect: 'the parser misreads prose',
    })
    expect(judge).toHaveBeenCalledTimes(1)
  })

  it('leaves it a plateau for a no, an answer that does not parse, a judge that throws or none', async () => {
    for (const response of ['{"same":false,"defect":""}', 'not json']) {
      expect(await judgeSameDefect(deps(parserRounds, answering(response)), plateau)).toBe(plateau)
    }
    const throws = vi.fn(async () => {
      throw new Error('model down')
    })
    expect(await judgeSameDefect(deps(parserRounds, throws), plateau)).toBe(plateau)
    expect(await judgeSameDefect(deps(parserRounds), plateau)).toBe(plateau)
  })

  it('asks nothing when the findings are too long to give whole', async () => {
    const judge = answering('{"same":true,"defect":"x"}')
    const huge = [1, 2, 3].map((n) => round(n, [finding('x'.repeat(40_000))]))
    expect(await judgeSameDefect(deps(huge, judge), plateau)).toBe(plateau)
    expect(judge).not.toHaveBeenCalled()
  })

  it('asks nothing for fewer than three rounds, or for another exception', async () => {
    const judge = answering('{"same":true,"defect":"x"}')
    expect(await judgeSameDefect(deps(parserRounds.slice(0, 2), judge), plateau)).toBe(plateau)
    const other = { ...plateau, kind: 'review_unusable' } as TaskException
    expect(await judgeSameDefect(deps(parserRounds, judge), other)).toBe(other)
    expect(judge).not.toHaveBeenCalled()
  })
})
