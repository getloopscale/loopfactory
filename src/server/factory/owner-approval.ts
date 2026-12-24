import type { Issue } from '../github/issues'

type Request = Pick<Issue, 'title' | 'body'>

// Match positive command forms. A description such as "explain how to ..." or
// a negation such as "no need to ..." cannot introduce an imperative.
const start = /(?:^|[.!?;] +|\bbut )/
// Lists may contain several objects, including quoted names. Stop at an
// embedded instruction so a description of someone else's work stays inert.
const objectWord =
  /(?!(?:that|how|when|whether|then|must|should|not|never|says|saying|explaining|before|after|but)\b)[\w'/-]+/
const objects = `(?:,? (?!to(?! the )\\b)${objectWord.source})+`
const action =
  /(?:draft|write|add|run|update|revise|create|fix|push|implement|prepare|change|do not change|(?:document|describe|explain)(?= the (?:setup|changes)\b))/
const task = `${action.source}${objects}`
// The same prerequisites can introduce a request, qualify it, or precede
// approval in a merge condition ("only merge after CI passes and ...").
const checks =
  /(?:all )?(?:the )?(?:required )?(?:ci|build|verification|checks?|tests?)(?: checks?)?/
const passed =
  /(?:pass(?:es)?|succeeds?|completes?|finish(?:es)?|(?:is|are) green|(?:has|have) (?:passed|succeeded|completed|finished))/
const verified = `(?:${checks.source}(?: and ${checks.source})? ${passed.source}|running ${checks.source})`
const work = /(?:the )?(?:commit|code|work|changes?|branch)/
const pushed = `(?:${work.source} (?:is|are|has been|have been) pushed|(?:you push|pushing)(?: ${work.source})?)`
const prerequisite = `(?:${verified}(?: and ${pushed})?|${pushed}(?: and ${verified})?)`
const milestone = `(?:after|once|when) ${prerequisite}`
const connector = /(?:, (?:and )?| and | then )(?:then )?/
const explicit = /(?:you do not need to|(?:document|explain) how to)/
const independent = /(?=you must |(?:do not|don't|never) merge )/
const lead = `(?:${task}|${milestone})${connector.source}`
const renewed = `${explicit.source}${objects}${connector.source}${independent.source}`
const prefix = /(?:please )?(?:you must (?!not )|you (?=must not ))?/
const instruction = `${prefix.source}(?:(?:${lead}|${renewed})${prefix.source})?`
const command = `${start.source}${instruction}`
const merge =
  /(?:(?:do not|don't|never|must not|mustn't|should not|shouldn't) merge (?:until|without|unless|before)|(?:only merge|merge only) (?:after|once|when|with|if))/
const approval =
  /(?:the )?(?:owner approval\b|owner (?:explicitly )?(?:approves|has (?:explicitly )?approved)\b)/
// A bare waiver refers to the approval gate. A named subject such as
// "the waiver of liability" is work the owner can still be asked to approve.
const waiverObject =
  /(?:an? |the )?(?:approval waiver|waiver (?:of|for|to (?:bypass|waive|remove|skip)) (?:the )?(?:owner )?approval(?: requirement)?|waiver)(?=$|[,.!?;]| (?:is|has|before|after|and)\b)/
// A passive subject can contain an infinitive ("request to extend …").
// Unlike the task lead, it must end at the verb "is/has been approved".
const subject = `(?! ${waiverObject.source})(?:,? ${objectWord.source})+`
const passive = /(?:explicitly )?approved by (?:the )?owner\b/
const gate = `${merge.source}(?: ${prerequisite} and)?(?: ${approval.source}|(?:${subject} (?:is|are|has been|have been))? ${passive.source})`
const request =
  /(?:(?:wait for|ask for|request|require|get|obtain) owner approval|(?:wait for|ask) (?:the )?owner to (?:explicitly )?approve|hand\b[^.!?;]*? over (?:to (?:the )?owner for approval|for owner approval)|(?:the )?owner must (?:explicitly )?approve|owner approval (?:(?:is )?required|must be obtained))\b/
// A bare word after "and" may name another object ("design and review").
// Only a separate instruction with its own object ends the request here.
const qualifier =
  /(?:,? (?!before\b|after\b|then\b|but\b|owner approval\b|and (?:(?:run|verify|check) (?:lint|checks|tests|ci|formatting)\b|[\w-]+ (?:the|a|an|this|all|your) ))[\w'/-]+)*?/
const timing = `(?:,? ${milestone})?,?(?: and)?`
const beforeMerge = /\bbefore (?:merging|(?:you )?merge|integration)\b/
// Keep the merge condition local to the request, in either word order.
const required = [
  gate,
  `${request.source}${qualifier.source}${timing} ${beforeMerge.source}`,
  `${beforeMerge.source},? ${instruction}${request.source}(?! (?:for|on) (?:the )?(?:publishing|publication|release|deployment) only\\b)`,
].map((form) => new RegExp(`${command}${form}(?![^.!?;]*\\?)`))

// Waivers describe a list of subjects, never actions. A comma before "and"
// starts an independent clause unless it closes a list of three or more.
const item =
  /(?: (?!and\b|but\b|then\b|before\b|after\b|(?:even )?if\b|owner approval\b|make sure\b|ensure\b)[\w'/-]+)+/
const scope = `(?:for|of|on)${item.source}(?:(?:,${item.source})+(?:,? and${item.source})?|(?: and${item.source})*)`
// Modifiers can appear on either side of an auxiliary ("has formally
// been waived", "has been formally waived"). Keep them local to the waiver.
const modifiers = /(?:[a-z-]+ly )*/
const auxiliary = `(?:is|(?:has|to have) ${modifiers.source}been|(?:to|will) ${modifiers.source}be)`
// Read the predicate through reported states and alternatives, stopping
// before another subject can supply a waiver for an unrelated requirement.
const alternative = /or(?: (?:it|owner approval))?/
const state = `(?:(?:[a-z-]+ly|either|made|[a-z-]+ed,?|as|${alternative.source}|${auxiliary}) )*`
const waived = /(?:waived|removed|bypassed|optional|unnecessary|revoked|lifted|dispensed with)/
const obligation =
  /(?:required|needed|necessary|mandatory|compulsory|(?:a )?(?:requirement|prerequisite))/
const waiver = new RegExp(
  `\\bowner approval(?:(?: ${scope})? ${auxiliary})? ${state}(?:${waived.source}|(?:not|no longer) ${modifiers.source}${obligation.source})\\b`,
  'g',
)
const approveWaiver = new RegExp(`\\bapprove(?:s|d)? ${waiverObject.source}`, 'g')

function mandatory(line: string): boolean {
  const text = line
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/(\w)\.(?=\w)/g, '$1_') // A filename within a directive does not end it.
    .replace(/’/g, "'")
    .replace(/\bisn't\b/g, 'is not')
    .replace(
      /\b(?:won't|will (not|no longer)) be\b/g,
      (_, negative) => `will be ${negative ?? 'not'}`,
    )
    .replace(/^(?:[-*+] |\d+[.)] )/, '')
    .replace(/\b(?:repository|repo) owner\b/g, 'owner')
    .replace(/\b(?:the )?(?:explicit )?approval (?:from|by) (?:the )?owner\b/g, 'owner approval')
    .replace(
      /\b(?:the )?(?:explicit )?approval of (?:the )?owner(?=$|[,.!?;]| (?:before|after|for|on|of|to|is|has|will|must|required|and|or|when|once)\b)/g,
      'owner approval',
    )
    .replace(/\b(?:the )?(?:explicit )?owner(?:'s)? (?:explicit )?approval\b/g, 'owner approval')
    .replace(/\b(merge|merging) (?:it|(?:the |this )?(?:pr|pull request)|this)\b/g, '$1')
    .replace(
      /\bowner (?:explicitly )?(?:gives|grants|has (?:explicitly )?(?:given|granted)) (?:explicit )?approval\b/g,
      'owner approval',
    )
    .replace(/\b(?:give|grant) (?:explicit )?approval\b/g, 'approve')
    .replace(
      /\bowner approval or (?:has )?(?:explicitly )?waive[sd] (?:it|(?:owner )?approval)\b/g,
      '…',
    )
    .replace(approveWaiver, '…')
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
    if (mandatory(clause.replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, '_'))) directives.push(clause)
  }
  return directives
}

export function requiresOwnerApproval(issue: Request): boolean {
  return ownerApprovalDirectives(issue).length > 0
}
