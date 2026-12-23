import type { AgentRole } from './panel'

export const roles = [
  'builder',
  'planner',
  'reviewer',
  'merger',
  'security',
  'lens',
] as const satisfies readonly AgentRole[]
export const triggers = [
  'issue_labeled',
  'issue_unlabeled',
  'issue_closed',
  'issue_reopened',
  'issue_comment_created',
  'answer',
  'pull_request_comment_created',
  'pull_request_review_submitted',
  'pull_request_review_comment_created',
  'pull_request_to_review',
  'check_suite_completed',
  'check_run_completed',
] as const
export type Trigger = (typeof triggers)[number]
export const associations = [
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'MANNEQUIN',
  'NONE',
] as const
export function hasAuthor(trigger: Trigger) {
  return trigger !== 'check_run_completed' && trigger !== 'check_suite_completed'
}
export type Rule = { enabled: boolean; label?: string; associations?: string[] }
export type Rules = Partial<Record<Trigger, Rule>>
export type Instructions = Partial<Record<AgentRole, string>>
export type Section = 'instructions' | 'triggers'
export type Revision = {
  id: number
  at: string
  state: 'active' | 'previous' | 'pending' | 'failed' | 'superseded'
  value: Instructions | Rules
}
export type ConfigurationView = {
  repositories: string[]
  repository: string
  repositoryEnabled: boolean
  reviewExternalPulls: boolean
  gated: boolean
  history: Revision[]
  skills: Partial<Record<AgentRole, string>>
}

/** An explicit answer filter opts out of permission lookups for hidden memberships. */
export function acceptsVerifiedWriters(rule?: Rule) {
  return !rule?.associations?.length
}

/** Associations eligible on their own. Unfiltered answers also accept verified writers. */
export function eligibleAssociations(key: Trigger): readonly string[] {
  switch (key) {
    case 'answer':
    case 'pull_request_comment_created':
    case 'pull_request_review_submitted':
    case 'pull_request_review_comment_created':
      return ['OWNER', 'MEMBER', 'COLLABORATOR']
    case 'pull_request_to_review':
      return ['OWNER', 'COLLABORATOR']
    default:
      return hasAuthor(key) ? associations : []
  }
}
export function effectiveAssociations(key: Trigger, rule: Rule) {
  const eligible = eligibleAssociations(key)
  return rule.associations?.length
    ? eligible.filter((a) => rule.associations?.includes(a))
    : eligible
}
