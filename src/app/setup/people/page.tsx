import { Button, Input } from '@getloopscale/ui'
import { useState } from 'react'

import type { PeopleView, PersonRole, PersonView } from '../../../shared/panel'
import { PERSON_ROLE_NAMES } from '../../../shared/panel'
import { Assist } from '../../components/Assist'
import { PageHeader, Pane, Quiet, Row, Rows, Surface, Workbench } from '../../components/ui/Surface'
import { del, patch, post } from '../../lib/api'
import { useCopy } from '../../lib/copy'
import { useResource } from '../../lib/live'

type Provider = PersonView['provider']

const SELECT =
  'h-9 rounded-lg border border-border bg-card px-2 text-sm text-foreground disabled:opacity-60'

function RoleSelect({
  value,
  onChange,
  label,
  disabled,
}: {
  value: PersonRole
  onChange: (role: PersonRole) => void
  label: string
  disabled?: boolean
}) {
  const { t } = useCopy()
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as PersonRole)}
      className={SELECT}
    >
      {PERSON_ROLE_NAMES.map((role) => (
        <option key={role} value={role}>
          {t.setup.people.roles[role]}
        </option>
      ))}
    </select>
  )
}

/**
 * The people the owner lets into the panel besides themselves (#1192), each with a role. A GitHub account is typed
 * as a login and the server stores the numeric id GitHub answers for it; the owner is never on this list.
 */
export default function PeoplePage() {
  const { t } = useCopy()
  const p = t.setup.people
  const list = useResource<PeopleView>('/api/panel/people', { stream: false })
  const [provider, setProvider] = useState<Provider>('github')
  const [account, setAccount] = useState('')
  const [role, setRole] = useState<PersonRole>('requester')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()

  async function act(run: () => Promise<unknown>) {
    setBusy(true)
    setProblem(undefined)
    try {
      await run()
      list.reload()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const add = () =>
    act(async () => {
      await post('/api/panel/people', { provider, account: account.trim(), role })
      setAccount('')
    })

  const accountLabel = provider === 'github' ? p.accountGithub : p.accountGoogle
  const people = list.data?.people

  return (
    <Workbench header={<PageHeader title={p.title} />}>
      <Pane label={p.title}>
        <Surface label={p.title}>
          <div className="space-y-3 p-3 text-sm">
            <p className="text-muted-foreground">{p.about}</p>
            <Assist
              kind="setup"
              text={account}
              context={p.context}
              onUse={(proposal) => setAccount(proposal.text.trim())}
            />
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (account.trim()) void add()
              }}
            >
              <label>
                <span className="block text-muted-foreground">{p.provider}</span>
                <select
                  aria-label={p.provider}
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as Provider)}
                  className={SELECT}
                >
                  <option value="github">{p.github}</option>
                  <option value="google">{p.google}</option>
                </select>
              </label>
              <label className="min-w-56 flex-1">
                <span className="block text-muted-foreground">{accountLabel}</span>
                <Input
                  aria-label={accountLabel}
                  value={account}
                  placeholder={provider === 'github' ? p.placeholderGithub : p.placeholderGoogle}
                  onChange={(e) => setAccount(e.target.value)}
                />
              </label>
              <label>
                <span className="block text-muted-foreground">{p.role}</span>
                <RoleSelect value={role} onChange={setRole} label={p.role} />
              </label>
              <Button type="submit" size="sm" disabled={busy || !account.trim()}>
                {p.add}
              </Button>
            </form>
            {problem ? <p className="text-destructive">{problem}</p> : null}
            {list.error ? <p className="text-destructive">{list.error}</p> : null}
          </div>
        </Surface>
        <Surface label={p.title}>
          {!people ? (
            <Quiet>{p.loading}</Quiet>
          ) : people.length === 0 ? (
            <Quiet>{p.none}</Quiet>
          ) : (
            <Rows>
              {people.map((person) => (
                <Row
                  key={person.id}
                  title={person.label}
                  detail={
                    <span className="text-muted-foreground">
                      {person.provider === 'github' ? p.githubId(person.account) : p.google}
                    </span>
                  }
                  trail={
                    <span className="flex items-center gap-2">
                      <RoleSelect
                        value={person.role}
                        label={`${p.role} ${person.label}`}
                        disabled={busy}
                        onChange={(next) =>
                          act(() => patch(`/api/panel/people/${person.id}`, { role: next }))
                        }
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={`${p.remove} ${person.label}`}
                        onClick={() => act(() => del(`/api/panel/people/${person.id}`))}
                      >
                        {p.remove}
                      </Button>
                    </span>
                  }
                />
              ))}
            </Rows>
          )}
        </Surface>
      </Pane>
    </Workbench>
  )
}
