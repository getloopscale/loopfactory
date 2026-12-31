import { describe, expect, it } from 'vitest'

import { GUIDE_IDS } from '../../shared/guides'
import { SCOPE_DRAFTER_SPEC } from '../coordinator/draft'
import { assistantSystem, assistantTools, oneShotAssistant } from '../factory/assistant'
import { CHAT_SPEC } from '../factory/chat-agent'
import { guideSpec } from '../factory/guides'
import { HISTORY_TOOLS } from '../agents/tools/history'
import { buildPrompt } from '../factory/builder-prompt'
import { improverPrompt } from '../agents/prompts/improver'
import { planPrompt } from '../factory/plan'
import { reviewPrompt } from '../factory/review'
import { UNBLOCKER_SPEC } from '../coordinator/unblocker'
import { CURATOR_SPEC } from './curator-agent'
import { ACCEPTANCE_DRAFTER_SPEC, READINESS_JUDGE_SPEC } from '../scheduler/judge'
import { SCORER_SPECS } from '../scoring/judge'
import { SECURITY_JUDGE_SPEC } from '../coordinator/security-judgement'

import { SANDBOX_KNOWLEDGE_DIR } from './format'
import { ASSISTANT_KNOWLEDGE_NOTE, knowledgeRules } from './prompt'
/** The assistants that answer in one round (`oneShotAssistant`), where the SDK turns tools off (#910). */
const ONE_ROUND_SPECS = [
  SCOPE_DRAFTER_SPEC,
  UNBLOCKER_SPEC,
  READINESS_JUDGE_SPEC,
  ACCEPTANCE_DRAFTER_SPEC,
  CURATOR_SPEC,
  SECURITY_JUDGE_SPEC,
  ...Object.values(SCORER_SPECS),
]

/**
 * Every tool the panel's assistants carry whose name cannot be a plain word: a prompt may say "propose", never
 * "history_read".
 */
function toolNames(): string[] {
  const specs = [CHAT_SPEC, ...GUIDE_IDS.map((id) => guideSpec(id))]
  const names = specs.flatMap((spec) => Object.keys(assistantTools(spec)))
  return [...new Set(names)].filter((name) => /^[a-z]+_[a-z_]+$/.test(name))
}

/** The tools a prompt names, as whole words. */
function namedTools(system: string, names: string[]): string[] {
  return names.filter((name) => new RegExp(`\\b${name}\\b`).test(system))
}

/**
 * The knowledge base is part of what an agent is, not something each one may opt into: whatever agent the
 * factory runs, in a sandbox or in the panel, reads the same base. These tests fail when an agent is added
 * that would not.
 */
describe('every agent of the factory reads the knowledge base', () => {
  it('in the panel: the chat and every guide have the two tools of the base, and are told of it', () => {
    for (const spec of [CHAT_SPEC, ...GUIDE_IDS.map((id) => guideSpec(id))]) {
      expect(Object.keys(assistantTools(spec))).toEqual(
        expect.arrayContaining(['knowledge_search', 'knowledge_read']),
      )
      expect(assistantSystem(spec)).toContain(ASSISTANT_KNOWLEDGE_NOTE)
    }
  })

  it('in the panel: an assistant that answers in one round states it has no tool of the base, and is told nothing of it (#843, #910)', () => {
    for (const spec of ONE_ROUND_SPECS) {
      expect(spec.knowledge).toBe(false)
      const tools = Object.keys(assistantTools(spec))
      expect(tools).not.toContain('knowledge_search')
      expect(tools).not.toContain('knowledge_read')
      expect(assistantSystem(spec)).toBe(spec.system)
      expect(spec.system).not.toMatch(/knowledge base|knowledge_search|knowledge_read/i)
    }
  })

  it('in the panel: an assistant that answers in one round declares no tool and its prompt names none (#1047)', () => {
    const names = toolNames()
    expect(names).toEqual(expect.arrayContaining(['knowledge_search', 'history_read']))
    for (const spec of ONE_ROUND_SPECS) {
      expect(spec.tools).toEqual({})
      expect(namedTools(spec.system, names)).toEqual([])
      expect(spec.system).not.toMatch(/\byour tools\b|\bwith (the|your) tools?\b/i)
    }
    expect(namedTools('Read more with history_read first.', names)).toEqual(['history_read'])
    expect(namedTools('You have no tools.', names)).toEqual([])
  })

  it('in the panel: a one-round assistant that would read the base is refused (#910)', () => {
    expect(() =>
      oneShotAssistant('probe', 'model', { system: 's', tools: {}, asks: {} }, 0.01),
    ).toThrow(/one round/)
  })

  it('in a sandbox: the builder, the reviewer and the planner are told the same about it', () => {
    const rules = knowledgeRules(SANDBOX_KNOWLEDGE_DIR)
    const issue = { repo: 'o/r', issueNumber: 1, title: 't', body: 'b', branch: 'factory/1' }
    const dir = SANDBOX_KNOWLEDGE_DIR
    expect(buildPrompt({ ...issue, knowledgeDir: dir })).toContain(rules)
    expect(reviewPrompt({ ...issue, baseSha: 'abc', knowledgeDir: dir })).toContain(rules)
    expect(planPrompt({ repo: 'o/r', goal: 'g', knowledgeDir: dir })).toContain(rules)
    expect(improverPrompt({ repo: 'o/r', kind: 'stale_doc', knowledgeDir: dir })).toContain(rules)
  })

  it('in a sandbox: an agent without a base delivered is told nothing about one', () => {
    const issue = { repo: 'o/r', issueNumber: 1, title: 't', body: 'b', branch: 'factory/1' }
    expect(buildPrompt(issue)).not.toContain(SANDBOX_KNOWLEDGE_DIR)
    expect(reviewPrompt({ ...issue, baseSha: 'abc' })).not.toContain(SANDBOX_KNOWLEDGE_DIR)
    expect(planPrompt({ repo: 'o/r', goal: 'g' })).not.toContain(SANDBOX_KNOWLEDGE_DIR)
    expect(improverPrompt({ repo: 'o/r', kind: 'stale_doc' })).not.toContain(SANDBOX_KNOWLEDGE_DIR)
  })
})

describe('only the assistants that answer the owner read the history', () => {
  const names = Object.keys(HISTORY_TOOLS)

  it('the chat and every guide declare both tools, and no other agent does', () => {
    for (const spec of [CHAT_SPEC, ...GUIDE_IDS.map((id) => guideSpec(id))]) {
      expect(Object.keys(spec.tools)).toEqual(expect.arrayContaining(names))
    }
    for (const spec of [SCOPE_DRAFTER_SPEC, UNBLOCKER_SPEC, READINESS_JUDGE_SPEC, CURATOR_SPEC]) {
      for (const name of names) expect(Object.keys(assistantTools(spec))).not.toContain(name)
    }
  })
})
