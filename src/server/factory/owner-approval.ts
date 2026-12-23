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
    // A new task line can start a directive. Keep a wrapped verb with the words governing it.
    .replace(
      /\b(to|no|not|never|don't|ever|needn't|must|should|and|then|says|reads|for|please|why|whether|how|when|before merging|pull|only)[ \t]*\r?\n[ \t]*/g,
      '$1 ',
    )
    .replace(
      /([^:,\s])[ \t]*\r?\n[ \t]*(?=(?:do not|don't|never|only merge|merge|wait for|ask|hand|request|require|get|obtain|please|you must|(?:the )?owner must|owner approval (?:is )?required)\b)/g,
      '$1;',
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
  const actions = instruction
    .replace(/\b(after|until|once|when) (?:the )?(?:checks|tests) pass and /g, '$1 ')
    .split(/,? (?:and then|and|then) |, /)

  // “Explain how to” and “no need to” govern the following coordinated verbs, including
  // “and then”. An explicit prohibition on merging is a new instruction in its own right.
  let indirect = false
  for (const action of actions) {
    const directive = action
      .replace(/^before (?:merging|merge|integration)\b,? /, '')
      .replace(/^(?:please |you must )/, '')
      .replace(
        /^((?:only |do not |don't |never )?merge) (?:it|(?:the |this )?(?:pr|pull request)|this)\b/,
        '$1',
      )
    if (/^you must\b/.test(action) || /^(?:do not|don't|never) merge\b/.test(directive))
      indirect = false
    if (
      /\b(?:need not|not need|not required to|no need|should not|shouldn't|must not|(?:how|when|whether|why) to)\b/.test(
        directive,
      ) ||
      /^(?:document|explain|describe|illustrate)\b.*\b(?:steps|process|procedure|instructions|workflow|way) (?:to|for)\b/.test(
        directive,
      )
    )
      indirect = true
    if (indirect) continue
    if (
      /\b(?:owner approval\b.*\b(?:waived|bypassed|no longer required|not required)|waiver of owner approval)\b/.test(
        directive,
      )
    )
      continue
    if (mergeCondition(directive) || (beforeMerge && approvalRequest(directive))) return true
  }
  return false
}

function mergeCondition(directive: string): boolean {
  const condition = directive.match(
    /^(?:(?:do not|don't|never) merge (?:until|without)|(?:only merge|merge only) (?:after|once|when|with|if)) (.+)$/,
  )
  if (!condition) return false
  const requirement = condition[1]!
  // Match positive evidence of approval. A waiver or removal of the requirement is not approval.
  return (
    /^owner approval(?:$| (?:for|of|from|on|after|before|once|when) | (?:is|has been) (?:given|granted|received|obtained|recorded)\b)/.test(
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
