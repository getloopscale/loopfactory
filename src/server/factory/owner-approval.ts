import type { Issue } from '../github/issues'

type Request = Pick<Issue, 'title' | 'body'>

// Match positive command forms. A description such as "explain how to ..." or
// a negation such as "no need to ..." cannot introduce an imperative.
const start = /(?:^|[.!?;] +|\bbut )/
const coordinated =
  /(?:(?:(?:after|once|when) (?:the )?(?:checks|tests|commit)|(?:draft|write|add|run|update|revise|create|fix|push|implement|prepare|change|do not change) |(?:document|describe|explain) the (?:setup|changes)\b)[^.!?;]*?(?:, | and | then ))?/
const explicit = /(?:, |\b(?:and|then) )(?=you must |(?:do not|don't|never) merge )/
const command = `(?:${start.source}(?:please )?${coordinated.source}|${explicit.source})(?:please )?(?:you must (?!not )|you (?=must not ))?`
const gate =
  /(?:(?:do not|don't|never|must not|mustn't|should not|shouldn't) merge (?:until|without|unless|before)|(?:only merge|merge only) (?:after|once|when|with|if)) (?:the )?(?:owner approval\b|owner (?:explicitly )?(?:approves|has (?:explicitly )?(?:approved|given (?:explicit )?approval))\b)/
const request =
  /(?:(?:wait for|ask for|request|require|get|obtain) owner approval|(?:wait for|ask) (?:the )?owner to (?:explicitly )?approve|hand\b[^.!?;]*? over (?:to (?:the )?owner for approval|for owner approval)|(?:the )?owner must (?:explicitly )?approve|owner approval (?:(?:is )?required|must be obtained))\b/
const beforeMerge = /\bbefore (?:merging|merge|integration)\b/
// Keep the merge condition local to the request, in either word order.
const required = [
  gate.source,
  `${request.source}[^.!?;]*?${beforeMerge.source}`,
  `${beforeMerge.source},? (?:run checks and )?(?:please )?${request.source}`,
].map((form) => new RegExp(`${command}${form}(?![^.!?;]*\\?)`))

// Mask the waiver itself so it cannot cancel another requirement on the line.
const waiver =
  /\b(?:(?:the )?owner has approved a waiver of owner approval|owner approval(?: (?:for|of|on) [^,.;!?]*?)? (?:is |has been |to be |will be )?(?:waived|bypassed|optional|unnecessary|(?:not|no longer) (?:required|needed)))\b/g

function mandatory(line: string): boolean {
  const text = line
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^(?:[-*+] |\d+[.)] )/, '')
    .replace(/\b(?:explicit )?approval (?:from|by) (?:the )?owner\b/g, 'owner approval')
    .replace(/\b(?:the )?(?:explicit )?owner(?:'s)? (?:explicit )?approval\b/g, 'owner approval')
    .replace(/\bmerge (?:it|(?:the |this )?(?:pr|pull request)|this)\b/g, 'merge')
    .replace(/\b(until|once|when|after) (?:the )?(?:checks|tests) pass and /g, '$1 ')
    .replace(waiver, '…')

  return required.some((form) => form.test(text))
}

export function ownerApprovalDirectives(issue: Request): string[] {
  const directives: string[] = []
  const prose = [issue.title, issue.body]
    .join('\n')
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
  for (const line of prose.split(/\r?\n/)) {
    const clause = line.trim()
    if (clause.startsWith('>')) continue
    if (mandatory(clause.replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, '…'))) directives.push(clause)
  }
  return directives
}

export function requiresOwnerApproval(issue: Request): boolean {
  return ownerApprovalDirectives(issue).length > 0
}
