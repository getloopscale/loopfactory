import { NativeSelect } from 'loopzero-ui/native-select'
import { Checkbox } from 'loopzero-ui/checkbox'
import { Button, Input, Table } from '@getloopscale/ui'
import { useState } from 'react'
import { MetaLine } from 'loopzero-ui/meta-line'
import { skillIdPrefix, skillRoles, type SkillsView, type SourceSpec } from '../../../shared/skills'
import { post } from '../../lib/api'
import { useCopy } from '../../lib/copy'
import { useResource } from '../../lib/live'
import { Assist } from '../Assist'
import { PageHeader, Surface } from '../ui/Surface'

const endpoint = '/api/panel/skills'
const initial: SourceSpec = { repository: '', ref: 'main', path: '', allowHooks: false }

export function Skills({ back }: { back: () => void }) {
  const { t } = useCopy()
  const c = t.skills
  const [repo, select] = useState('')
  const [global, setGlobal] = useState(true)
  const [source, edit] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [message, report] = useState('')
  const { data, error, reload } = useResource<SkillsView>(
    endpoint + (repo ? '?repository=' + encodeURIComponent(repo) : ''),
    { stream: false, everyMs: 0 },
  )
  async function save(change: object) {
    if (busy || !data) return
    setBusy(true)
    report('')
    try {
      await post(endpoint, { version: data.version, ...change })
      await reload()
      report(t.configuration.saved)
    } catch (e) {
      report(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-4 overflow-auto p-4 text-sm">
      <PageHeader
        title={c.title}
        lede={c.intro}
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={back}>
              {t.agents.heading}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void reload()}>
              {c.refresh}
            </Button>
          </>
        }
      />
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {!data && !error && <p>{t.layout.loading}</p>}
      {data && (
        <>
          <Surface title={c.sources} padded>
            <div className="space-y-3">
              {data.sources.map(({ repository, ref, path, allowHooks, commit, latest }) => (
                <div
                  key={repository + ':' + path}
                  className="flex flex-wrap items-center gap-3 border-b border-border pb-2"
                >
                  <span>
                    <MetaLine
                      items={[
                        repository,
                        ref,
                        path || '/',
                        `${c.hooks} ${allowHooks ? t.configuration.enabled : t.configuration.disabled}`,
                      ]}
                    />
                  </span>
                  <code className="break-all">{commit}</code>
                  {latest !== commit && <span>{latest ? c.update + ' ' + latest : c.unknown}</span>}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => edit({ repository, ref, path, allowHooks })}
                  >
                    {c.edit}
                  </Button>
                </div>
              ))}
              <div className="grid gap-3 md:grid-cols-3">
                {(['repository', 'ref', 'path'] as const).map((key) => {
                  const update = (value: string) =>
                    edit({ ...source, [key]: value, allowHooks: false })
                  return (
                    <div key={key}>
                      <label>
                        {c[key]}
                        <Input value={source[key]} onChange={(e) => update(e.target.value)} />
                      </label>
                      <Assist
                        kind="changes"
                        context={c[key]}
                        repository={data.repository}
                        text={source[key]}
                        onUse={(p) => update(p.text.trim())}
                      />
                    </div>
                  )
                })}
              </div>
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={source.allowHooks}
                  onCheckedChange={(on) => edit({ ...source, allowHooks: on === true })}
                />
                {c.hooks}
              </label>
              <Button
                size="sm"
                disabled={busy || !source.repository || !source.ref}
                onClick={() => void save({ source })}
              >
                {c.pin}
              </Button>
            </div>
          </Surface>
          <Surface title={c.catalog} count={data.entries.length} padded>
            <div className="flex flex-wrap items-center gap-3">
              <label>
                {t.configuration.repository}{' '}
                <NativeSelect
                  value={data.repository}
                  disabled={busy}
                  onChange={(e) => select(e.target.value)}
                  className="w-auto"
                >
                  {data.repositories.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </NativeSelect>
              </label>
              <label>
                {c.scope}{' '}
                <NativeSelect
                  value={global ? '*' : 'repo'}
                  onChange={(e) => setGlobal(e.target.value === '*')}
                  className="w-auto"
                >
                  <option value="*">{c.global}</option>
                  {data.repository && <option value="repo">{data.repository}</option>}
                </NativeSelect>
              </label>
              {data.evaluation && <span>{t.configuration.states[data.evaluation]}</span>}
            </div>
            {data.checkoutUnavailable && <p role="alert">{c.unavailable}</p>}
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.HeaderCell>{c.title}</Table.HeaderCell>
                    {skillRoles.map((role) => (
                      <Table.HeaderCell key={role}>{t.engine.roleName[role]}</Table.HeaderCell>
                    ))}
                    <Table.HeaderCell>{t.configuration.effective}</Table.HeaderCell>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data.entries.map((entry) => {
                    const roles = global ? entry.global : (entry.override ?? entry.global)
                    const scope = global ? '*' : data.repository
                    const prefix = skillIdPrefix(entry.source)
                    const path =
                      entry.source !== 'factory' && entry.id.startsWith(prefix)
                        ? entry.id.slice(prefix.length)
                        : ''
                    const label = [
                      entry.name,
                      path && !entry.source.startsWith('checkout:') && entry.source,
                      path,
                    ]
                      .filter(Boolean)
                      .join(', ')
                    return (
                      <Table.Row key={entry.id}>
                        <Table.Cell>
                          <strong>{entry.name}</strong>
                          {entry.refused && <div>{c.refused}</div>}
                          <div>{entry.source}</div>
                          {path && <code className="block break-all">{path}</code>}
                          <code className="break-all">{entry.commit ?? c.unknown}</code>
                          {!global && !entry.previousOnly && (
                            <div>
                              {entry.override ? (
                                <button
                                  className="underline"
                                  disabled={busy}
                                  onClick={() => void save({ scope, id: entry.id, roles: null })}
                                >
                                  {c.inherit}
                                </button>
                              ) : (
                                c.global
                              )}
                            </div>
                          )}
                        </Table.Cell>
                        {skillRoles.map((role) => (
                          <Table.Cell key={role}>
                            <Checkbox
                              aria-label={label + ', ' + t.engine.roleName[role]}
                              disabled={
                                busy ||
                                entry.previousOnly ||
                                (entry.refused && !roles.includes(role))
                              }
                              checked={!entry.previousOnly && roles.includes(role)}
                              onCheckedChange={(on) =>
                                void save({
                                  scope,
                                  id: entry.id,
                                  roles:
                                    on === true
                                      ? [...roles, role]
                                      : roles.filter((r) => r !== role),
                                })
                              }
                            />
                          </Table.Cell>
                        ))}
                        <Table.Cell>
                          {entry.activeName && entry.activeName !== entry.name && (
                            <strong className="block">{entry.activeName}</strong>
                          )}
                          {entry.active.map((role) => t.engine.roleName[role]).join(', ') ||
                            t.configuration.disabled}
                          {!!entry.conflicts?.length && (
                            <div>
                              {c.duplicate}:{' '}
                              {entry.conflicts.map((role) => t.engine.roleName[role]).join(', ')}
                            </div>
                          )}
                          {entry.activeCommit && entry.activeCommit !== entry.commit && (
                            <code className="block break-all">{entry.activeCommit}</code>
                          )}
                        </Table.Cell>
                      </Table.Row>
                    )
                  })}
                </Table.Body>
              </Table>
            </div>
          </Surface>
        </>
      )}
    </div>
  )
}
