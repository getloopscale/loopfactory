import { issueRef } from './item-ref'
import { personaPreamble, type PersonaRole } from '../agents/prompts/personas'
import { knowledgeRules, LEARNED_RULE } from '../knowledge/prompt'
import type { CheckSpec } from './evidence'
import {
  checksRule,
  forbiddenPathsRule,
  installFailureRule,
  OWNER_CHANGE_RULE,
  type Clarification,
  type FeedbackSource,
} from './harness'

/**
 * What the builder (and the planner, with its own persona) is told. No reviewing role reads this file, so a change
 * to it alone cannot turn off a review; the rules the review prompt shares stay in `harness.ts` (#1949).
 */
export function buildPrompt(
  input: {
    repo: string
    issueNumber: number
    title: string
    body: string
    branch: string
    /** The note that sent this task back for changes. */
    feedback?: string
    /** A person by default. Only a person can revise the requirements. */
    feedbackFrom?: FeedbackSource
    /** Only an explicit owner request can revise the task requirements. */
    ownerChange?: boolean
    /** True when the branch the feedback was about is gone: the work starts from the integration branch. */
    startsOver?: boolean
    /** False when nobody is there to answer: the agent decides, and says what it assumed. */
    askQuestions?: boolean
    /** Where the knowledge base is in the sandbox, when the factory delivered one. */
    knowledgeDir?: string
    /** What the owner answered before any run started, when the scheduler found the issue not ready. */
    clarifications?: Clarification[]
    /** What the factory runs on the commit. */
    checks?: CheckSpec[]
    /** The install the factory ran before the pass, when it failed. */
    installFailed?: Parameters<typeof installFailureRule>[0]
  },
  role: PersonaRole = 'builder',
): string {
  return `${personaPreamble(role)}
You are working on the repository ${input.repo}, on the branch ${input.branch}.

Implement this issue.

# ${input.title} (${issueRef(input.issueNumber)})

${input.body || '(the issue has no description)'}
${clarificationsOf(input.clarifications)}
Rules:
- Read AGENTS.md first and follow it.
- Add or update tests for the behavior you change, and run the project's tests until they pass.
- Keep the change small and limited to what the issue asks.
- Do not run git commit, git push or any other git command that writes. The factory commits and pushes.
${forbiddenPathsRule()}
- No answer can grant an exception to these path restrictions. Finish the permitted work where possible and name the changes you must leave to a person.
${checksRule(input.checks)}${installFailureRule(input.installFailed)}${
    input.askQuestions === false
      ? '- Nobody is there to answer a question, so do not ask one. When a decision is missing, choose the most reasonable option, say in your final message what you assumed, and go on.'
      : '- If you cannot go on without a decision only a person can make, do not guess. Leave the repository as it is and end your final message with a line that starts with `QUESTION:`. Only the text after that marker reaches the reader. In that text, state the relevant rule or fact in plain language, ask one specific question and explain the options and what each answer will change. If scope needs a decision, ask whether to proceed without those changes.'
  }
${input.knowledgeDir ? `${LEARNED_RULE}\n` : ''}- Finish with a short summary of what you changed.
${input.knowledgeDir ? `\n${knowledgeRules(input.knowledgeDir)}\n` : ''}${
    input.feedback
      ? `\n${sentBackBy(input)}\n\n${input.feedback}\n\n${input.ownerChange && (input.feedbackFrom ?? 'person') === 'person' ? OWNER_CHANGE_RULE + '\n\n' : ''}${input.startsOver ? 'The branch of that run no longer exists, so none of its work is here. Start from what the repository holds now.' : 'The branch already holds your earlier work. Build on it.'}\n`
      : ''
  }`
}

/** The owner's answers to the readiness questions, as part of the issue: they settle what it left open. */
function clarificationsOf(clarifications: Clarification[] | undefined): string {
  if (!clarifications?.length) return ''
  const each = clarifications.map(
    (c) => `Question: ${c.question}\n\nAnswer, from ${c.by}: ${c.answer}`,
  )
  return `\nBefore any work started, the factory asked about this issue, and the answers are part of it:\n\n${each.join('\n\n')}\n`
}

/** The line that says who sent the work back, above what they said. */
function sentBackBy(input: { feedbackFrom?: FeedbackSource; startsOver?: boolean }): string {
  if (input.feedbackFrom === 'coordinator') return 'The coordinator sent this review feedback:'
  if (input.feedbackFrom === 'checks')
    return input.startsOver
      ? "The repository's required checks failed on what an earlier run of this issue delivered:"
      : "The repository's required checks failed on your earlier pull request:"
  return input.startsOver
    ? 'A person read what an earlier run of this issue ended with and asked for these changes:'
    : 'A person reviewed your earlier pull request and asked for these changes:'
}
