import { Button, Input } from '@getloopscale/ui'
import { useState } from 'react'
import { SKILL_ROLES, type SkillsView, type SkillSource } from '../../../shared/panel'
import { post, put } from '../../lib/api'
import { useCopy } from '../../lib/copy'
import { useResource } from '../../lib/live'
import { Assist } from '../Assist'
import { PageHeader, Surface, TABLE } from '../ui/Surface'

const endpoint = '/api/panel/agents/skills'
const empty: SkillSource = { repository: '', ref: 'main', path: '', allowHooks: false }

export function SkillSettings({ back }: { back: () => void }) {
  const {
    t: { skills: t, engine },
  } = useCopy()
  const [scope, setScope] = useState('')
  const [source, setSource] = useState(empty)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const { data, error, reload } = useResource<SkillsView>(
    endpoint + (scope ? '?repository=' + encodeURIComponent(scope) : ''),
    { stream: false, everyMs: 0 },
  )
  async function save(action: () => Promise<unknown>) {
    setSaving(true)
    setFailure('')
    try {
      await action()
      await reload()
    } catch (e) {
      setFailure(String(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="h-full space-y-4 overflow-auto p-5">
      <PageHeader
        title={t.title}
        lede={t.intro}
        actions={<Button onClick={back}>{t.back}</Button>}
      />
      {(failure || error) && <p role="alert">{failure || error}</p>}
      <Surface title={t.sources}>
        <form
          className="space-y-3 p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void save(async () => {
              await put(endpoint, source)
              setSource(empty)
            })
          }}
        >
          <div className="grid gap-3 md:grid-cols-3">
            {(['repository', 'ref', 'path'] as const).map((key) => {
              const update = (value: string) =>
                setSource((old) => ({ ...old, [key]: value, allowHooks: false }))
              return (
                <div key={key}>
                  <label>
                    {t[key]}
                    <Input
                      required={key !== 'path'}
                      value={source[key]}
                      onChange={(e) => update(e.target.value)}
                    />
                  </label>
                  <Assist
                    kind="setup"
                    text={source[key]}
                    context={t[key]}
                    onUse={(p) => update(p.text)}
                  />
                </div>
              )
            })}
          </div>
          <label className="flex gap-2">
            <input
              type="checkbox"
              checked={source.allowHooks}
              onChange={(e) => setSource({ ...source, allowHooks: e.target.checked })}
            />
            {t.hooks}
          </label>
          <Button type="submit" disabled={saving}>
            {t.save}
          </Button>
        </form>
        {data?.sources.map(({ commit, latest, ...saved }) => (
          <div
            key={saved.repository + '/' + saved.path}
            className="flex flex-wrap items-center gap-3 border-t p-4"
          >
            <strong>
              {saved.repository}/{saved.path}
            </strong>
            <span>{saved.ref}</span>
            <code className="break-all">{commit}</code>
            <span>{latest === null ? t.unknown : latest !== commit ? t.update : t.current}</span>
            {latest && latest !== commit && <code className="break-all">{latest}</code>}
            {saved.allowHooks && <span>{t.allowed}</span>}
            <Button disabled={saving} onClick={() => setSource(saved)}>
              {t.edit}
            </Button>
          </div>
        ))}
      </Surface>
      <Surface title={t.catalog}>
        <div className="flex flex-wrap gap-4 p-4">
          <label>
            {t.scope}{' '}
            <select
              className="border rounded p-1"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
            >
              <option value="">{t.global}</option>
              {(data?.repositories ?? (scope ? [scope] : [])).map((repo) => (
                <option key={repo}>{repo}</option>
              ))}
            </select>
          </label>
          <Button disabled={saving} onClick={() => void reload()}>
            {t.refresh}
          </Button>
          {data?.checkoutUnavailable && <p role="alert">{t.unavailable}</p>}
        </div>
        <div className="overflow-x-auto">
          <table className={TABLE.table}>
            <thead className={TABLE.head}>
              <tr>
                <th className={TABLE.th}>{t.title}</th>
                {SKILL_ROLES.map((role) => (
                  <th className={TABLE.th} key={role}>
                    {engine.roleName[role]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data?.skills.map((skill) => (
                <tr key={skill.id} className={TABLE.row}>
                  <td className={TABLE.td}>
                    <strong>{skill.name}</strong>
                    {skill.blocked && <div>{skill.invalid ? t.invalid : t.blocked}</div>}
                    <div>
                      {t[skill.origin]} · {skill.source}
                    </div>
                    <code title={skill.commit ?? undefined}>
                      {skill.commit?.slice(0, 12) ?? t.unknown}
                    </code>
                  </td>
                  {SKILL_ROLES.map((role) => {
                    const choice = skill.overrides.find((c) => c.role === role)
                    const active = skill.enabled.includes(role)
                    return (
                      <td key={role} className={TABLE.td}>
                        {skill.roles.includes(role) ? (
                          <select
                            aria-label={
                              skill.name + ' ' + engine.roleName[role] + ' ' + skill.source
                            }
                            disabled={saving}
                            value={choice ? String(choice.enabled) : ''}
                            onChange={(event) => {
                              const value = event.target.value
                              void save(() =>
                                post(endpoint, {
                                  id: skill.id,
                                  repository: scope || null,
                                  role,
                                  enabled: value === '' ? null : value === 'true',
                                }),
                              )
                            }}
                          >
                            <option value="">
                              {choice
                                ? t.inherit
                                : t.inherit + ' (' + (active ? t.on : t.off) + ')'}
                            </option>
                            <option value="true" disabled={skill.blocked}>
                              {skill.invalid ? t.off : skill.blocked ? t.blockedChoice : t.on}
                            </option>
                            <option value="false">{t.off}</option>
                          </select>
                        ) : (
                          '—'
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Surface>
    </div>
  )
}
