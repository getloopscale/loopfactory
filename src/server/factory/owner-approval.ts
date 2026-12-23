import type { Issue } from '../github/issues'

/** Read instructions from the issue, never from the builder's summary or quoted examples. */
export function requiresOwnerApproval(issue: Pick<Issue, 'title' | 'body'>): boolean {
  const text = [issue.title, issue.body]
    .join(';\n')
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\n[ \t]*(?:[-*] |\n)/g, ';')
    // Treat a single newline as whitespace unless it follows a standalone task like “Update README”.
    .replace(
      /^(\s*(?:update|add|draft|write|create|fix|change|edit) [^\n.!?;:]+)\n/gm,
      (line, task: string) =>
        /\b(?:to|not|how|when|whether|why|says|and|then)\b/.test(task) ? line : task + ';',
    )
    .replace(/\s+/g, ' ')
    .replace(/\b(?:you )?(?:must not|should not|mustn't|shouldn't) merge\b/g, 'do not merge')
    .replace(/\b(?:explicit )?approval (?:from|by) (?:the )?owner\b/g, 'owner approval')
    .replace(/\b(?:the )?(?:explicit )?owner(?:'s)? (?:explicit )?approval\b/g, 'owner approval')

  return text.split(/[.!;]|(?<=\?)|,? but /).some(approvalInstruction)
}

/** Keep a description or negation together with the actions it describes. */
function approvalInstruction(sentence: string): boolean {
  const instruction = sentence.trim().replace(/^(?:[-*] |please )/, '')
  if (instruction.endsWith('?')) return false
  const beforeMerge = /\bbefore (?:merging|merge|integration)\b/.test(instruction)
  const clauses = instruction
    .replace(/\b(after|until|once|when) (?:the )?(?:checks|tests) pass and /g, '$1 ')
    .split(/, | (?:and then|then) | and (?=(?:please )?(?:do not|don't|never|only) merge\b)/)
  return clauses.some((clause) => {
    // An indirect request such as “explain how to build and request approval” governs both verbs.
    // A separate instruction after “then” or a comma still gets its own decision.
    if (
      /\b(?:need not|not need|no need|should not|shouldn't|must not|(?:how|when|whether|why) to)\b/.test(
        clause,
      )
    )
      return false
    return clause.split(' and ').some((action) => {
      const directive = action
        .replace(/^(?:and |then )/, '')
        .replace(/^before (?:merging|merge|integration)\b,? /, '')
        .replace(/^(?:please |you must )/, '')
        .replace(
          /^((?:only |do not |don't |never )?merge) (?:it|(?:the |this )?(?:pr|pull request)|this)\b/,
          '$1',
        )
      if (
        /\b(?:owner approval\b.*\b(?:waived|bypassed|no longer required|not required)|waiver of owner approval)\b/.test(
          directive,
        )
      )
        return false
      return mergeCondition(directive) || (beforeMerge && approvalRequest(directive))
    })
  })
}

function mergeCondition(directive: string): boolean {
  const condition = directive.match(
    /^(?:(?:do not|don't|never) merge (?:until|without)|(?:only merge|merge only) (?:after|once|when|with|if)) (.+)$/,
  )
  if (!condition) return false
  const requirement = condition[1]!
  // Match positive evidence of approval. A waiver or removal of the requirement is not approval.
  return (
    /^owner approval(?:$| (?:for|of|from|on) | (?:is|has been) (?:given|granted|received|obtained|recorded)\b)/.test(
      requirement,
    ) ||
    /^(?:the )?owner (?:explicitly )?(?:approves|has (?:explicitly )?(?:approved|given (?:explicit )?approval))\b/.test(
      requirement,
    )
  )
}

function approvalRequest(directive: string): boolean {
  return (
    /^(?:wait for|ask for|request|require|get|obtain) owner approval\b/.test(directive) ||
    /^(?:wait for|ask) (?:the )?owner to (?:explicitly )?approve\b/.test(directive) ||
    /^hand\b.*\bover (?:to (?:the )?owner for approval|for owner approval)\b/.test(directive) ||
    /^(?:the )?owner must (?:explicitly )?approve\b/.test(directive) ||
    /^owner approval (?:is )?required\b/.test(directive)
  )
}
