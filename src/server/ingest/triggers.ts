import type { Rule } from '../../shared/repository-configuration'

export function matches(rule?: Rule, association?: string) {
  return (
    rule?.enabled !== false &&
    (!rule?.associations?.length || (!!association && rule.associations.includes(association)))
  )
}
