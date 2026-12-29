import { NativeSelect } from 'loopzero-ui/native-select'
import { Button, Input } from '@getloopscale/ui'
import { useState } from 'react'

import {
  MACHINE_KEY_MAX_DAYS,
  MACHINE_KEY_SCOPES,
  type MachineKeyCreated,
  type MachineKeyScope,
  type MachineKeysView,
} from '../../../shared/panel'
import { Assist } from '../../components/Assist'
import { PageHeader, Pane, Quiet, Row, Rows, Surface, Workbench } from '../../components/ui/Surface'
import { del, post } from '../../lib/api'
import { useCopy } from '../../lib/copy'
import { useResource } from '../../lib/live'

/** The expiries the owner picks from: never past 90 days. */
const EXPIRIES = [7, 30, MACHINE_KEY_MAX_DAYS] as const

const day = (iso: string) => iso.slice(0, 10)

/**
 * The machine keys of the panel (#1756): what the release check, the self-deploy gate and the owner's own automation
 * send as a bearer instead of the shared token. A new key is shown once, here, and never again: the server keeps only
 * its hash, and the list shows names, scopes and dates.
 */
export default function MachineKeysPage() {
  const { t } = useCopy()
  const m = t.setup.machineKeys
  const list = useResource<MachineKeysView>('/api/panel/machine-keys', { stream: false })
  const [name, setName] = useState('')
  const [scope, setScope] = useState<MachineKeyScope>('release_check')
  const [days, setDays] = useState<number>(30)
  const [shown, setShown] = useState<MachineKeyCreated>()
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

  const create = () =>
    act(async () => {
      const created = await post<MachineKeyCreated>('/api/panel/machine-keys', {
        name: name.trim(),
        scope,
        days,
      })
      setShown(created)
      setName('')
    })

  const keys = list.data?.keys

  return (
    <Workbench header={<PageHeader title={m.title} />}>
      <Pane label={m.title}>
        <Surface label={m.title}>
          <div className="space-y-3 p-3 text-sm">
            <p className="text-muted-foreground">{m.about}</p>
            <Assist
              kind="setup"
              text={name}
              context={m.context}
              onUse={(proposal) => setName(proposal.text.trim())}
            />
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (name.trim()) void create()
              }}
            >
              <label className="min-w-56 flex-1">
                <span className="block text-muted-foreground">{m.name}</span>
                <Input
                  aria-label={m.name}
                  value={name}
                  maxLength={80}
                  placeholder={m.placeholder}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                <span className="block text-muted-foreground">{m.scope}</span>
                <NativeSelect
                  aria-label={m.scope}
                  value={scope}
                  onChange={(e) => setScope(e.target.value as MachineKeyScope)}
                  className="w-auto"
                >
                  {MACHINE_KEY_SCOPES.map((s) => (
                    <option key={s} value={s}>
                      {m.scopes[s]}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label>
                <span className="block text-muted-foreground">{m.expires}</span>
                <NativeSelect
                  aria-label={m.expires}
                  value={String(days)}
                  onChange={(e) => setDays(Number(e.target.value))}
                  className="w-auto"
                >
                  {EXPIRIES.map((n) => (
                    <option key={n} value={String(n)}>
                      {m.days(n)}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <Button type="submit" size="sm" disabled={busy || !name.trim()}>
                {m.create}
              </Button>
            </form>
            <p className="text-muted-foreground">{m.scopeAbout[scope]}</p>
            {shown ? (
              <div role="status" className="space-y-2 rounded-md border border-border p-2">
                <p>{m.created(shown.machineKey.name)}</p>
                <code className="block break-all select-all">{shown.key}</code>
                <Button size="sm" variant="secondary" onClick={() => setShown(undefined)}>
                  {m.copied}
                </Button>
              </div>
            ) : null}
            {problem ? <p className="text-destructive">{problem}</p> : null}
            {list.error ? <p className="text-destructive">{list.error}</p> : null}
          </div>
        </Surface>
        <Surface label={m.title}>
          {!keys ? (
            <Quiet>{m.loading}</Quiet>
          ) : keys.length === 0 ? (
            <Quiet>{m.none}</Quiet>
          ) : (
            <Rows>
              {keys.map((key) => (
                <Row
                  key={key.id}
                  title={key.name}
                  detail={
                    <span className="text-muted-foreground">
                      {[
                        m.scopes[key.scope],
                        m.states[key.state],
                        m.expiresAt(day(key.expiresAt)),
                        key.lastUsedAt ? m.lastUsed(day(key.lastUsedAt)) : m.neverUsed,
                      ].join(' · ')}
                    </span>
                  }
                  trail={
                    key.state === 'active' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={`${m.revoke} ${key.name}`}
                        onClick={() => act(() => del(`/api/panel/machine-keys/${key.id}`))}
                      >
                        {m.revoke}
                      </Button>
                    ) : null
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
