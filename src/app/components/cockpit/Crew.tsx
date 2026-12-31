import { Users } from 'lucide-react'
import { Link } from 'react-router'

import type { AgentRole, AgentsView, RoleModels } from '../../../shared/panel'
import { useCopy } from '../../lib/copy'
import { useResource } from '../../lib/live'
import { Row, RowIcon, Rows, Surface } from '../ui/Surface'

import { AgentIcon } from './AgentIcon'
import { ROLE_ICON } from './icons'

const ROLES: AgentRole[] = ['planner', 'builder', 'reviewer', 'security', 'merger']

/** Which tool does each job right now, and with which model, as the agent settings say. */
export function Crew() {
  const { t } = useCopy()
  const settings = useResource<AgentsView>('/api/panel/agents', {
    everyMs: 120_000,
    stream: false,
  })
  const ran = useResource<{ models: RoleModels }>('/api/panel/agents/models', {
    everyMs: 120_000,
    stream: false,
  })
  /** The model the owner chose for the role, else the one its agent last reported running with. */
  const modelOf = (role: AgentRole, agent: string) => {
    return (
      settings.data?.settings.chosenModel[role] ??
      ran.data?.models[role]?.[agent] ??
      t.cockpit.modelUnknown
    )
  }
  /** The model the role's last passes ran on, when it is not the one the owner chose (#1964). */
  const disagreement = (role: AgentRole, agent: string) => {
    const chosen = settings.data?.settings.chosenModel[role]
    const last = ran.data?.models[role]?.[agent]
    return chosen && last && !sameModel(chosen, last) ? last : undefined
  }
  return (
    <Surface
      title={t.cockpit.crew.heading}
      icon={Users}
      action={
        <Link to="/agents" className="text-muted-foreground underline underline-offset-2">
          {t.cockpit.crew.change}
        </Link>
      }
    >
      {settings.error ? (
        <p className="px-4 py-3 text-sm text-destructive">{settings.error}</p>
      ) : null}
      {settings.data ? (
        <Rows>
          {ROLES.map((role) => {
            const agent = settings.data!.settings.effective[role]
            return (
              <Row key={role} lead={<RowIcon icon={ROLE_ICON[role]} />}>
                <span className="flex items-center gap-2.5">
                  <span className="w-16 shrink-0 text-xs text-foreground/80">
                    {t.cockpit.crew.roles[role]}
                  </span>
                  <AgentIcon agent={agent} size="sm" />
                  <span className="min-w-0 truncate font-mono text-[12px] font-medium">
                    {modelOf(role, agent)}
                  </span>
                  {disagreement(role, agent) ? (
                    <span className="min-w-0 truncate text-xs text-destructive">
                      {t.cockpit.crew.ranWith(disagreement(role, agent)!)}
                    </span>
                  ) : null}
                </span>
              </Row>
            )
          })}
        </Rows>
      ) : null}
    </Surface>
  )
}

/** Whether a reported model is the one chosen: the same name, or the full id of a chosen alias (`sonnet`, `claude-sonnet-5-5`). */
export function sameModel(chosen: string, reported: string): boolean {
  const a = chosen.toLowerCase()
  const b = reported.toLowerCase()
  return a === b || b.split(/[^a-z0-9.]+/).includes(a)
}
