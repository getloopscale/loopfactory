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
    .replace(
      /\n\s*(?:[-*] |\n|(?=(?:do not|don't|never|only merge|merge only|wait for|hand|request|please)\b))/g,
      ';',
    )
    .replace(/\s+/g, ' ')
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
    .split(/, | (?:and then|and|then) /)
  for (const clause of clauses) {
    const directive = clause
      .replace(/^(?:and |then )/, '')
      .replace(/^before (?:merging|merge|integration)\b,? /, '')
      .replace(/^(?:please |you must )/, '')
      .replace(
        /^((?:only |do not |don't |never )?merge) (?:it|(?:the |this )?(?:pr|pull request)|this)\b/,
        '$1',
      )
    if (mergeCondition(directive)) return true
    if (
      /^(?:explain|document|describe|illustrate|do not|don't|never)\b|\b(?:need not|not need|no need|how to)\b/.test(
        directive,
      )
    )
      return false
    if (beforeMerge && approvalRequest(directive)) return true
  }
  return false
}

function mergeCondition(directive: string): boolean {
  const condition = directive.match(
    /^(?:(?:do not|don't|never) merge (?:until|without)|(?:only merge|merge only) (?:after|once|when|with|if)) (.+)$/,
  )
  if (!condition) return false
  return /^(?:owner approval(?! is (?:no longer|not)\b)|(?:the )?owner (?:explicitly )?approves)\b/.test(
    condition[1]!,
  )
}

function approvalRequest(directive: string): boolean {
  return (
    /^(?:wait for|ask for|request|require|get|obtain) owner approval\b/.test(directive) ||
    /^(?:wait for|ask) (?:the )?owner to (?:explicitly )?approve\b/.test(directive) ||
    /^hand\b.*\bover (?:to (?:the )?owner for approval|for owner approval)\b/.test(directive) ||
    /^owner approval (?:is )?required\b/.test(directive)
  )
}
