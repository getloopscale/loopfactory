import type { Issue } from '../github/issues'

/** Read instructions from the issue, never from the builder's summary or quoted examples. */
export function requiresOwnerApproval(issue: Pick<Issue, 'title' | 'body'>): boolean {
  const text = [issue.title, issue.body]
    .join('.\n')
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\s+/g, ' ')

  return text.split(/[.!?;:]/).some(approvalInstruction)
}

function approvalInstruction(sentence: string): boolean {
  if (/\b(?:how to|no need to|no owner approval)\b/.test(sentence)) return false
  if (/\b(?:do not|don't|never) merge\b/.test(sentence)) {
    return /\b(?:until|without) (?:the )?owner(?: (?:explicitly )?approves|(?:'s)? approval)\b/.test(
      sentence,
    )
  }
  if (!/\bbefore (?:merging|merge|integration)\b/.test(sentence)) return false
  if (/\b(?:do not|don't|never) (?:wait|ask|request|require|get|obtain|hand)\b/.test(sentence))
    return false
  return (
    /\b(?:wait for|ask for|request|require|get|obtain) (?:the )?(?:explicit )?owner(?:'s)? approval\b/.test(
      sentence,
    ) ||
    /\b(?:wait for|ask) (?:the )?owner to (?:explicitly )?approve\b/.test(sentence) ||
    /\bhand\b.*\bover to (?:the )?owner for approval\b/.test(sentence) ||
    /\bowner approval (?:is )?required\b/.test(sentence)
  )
}
