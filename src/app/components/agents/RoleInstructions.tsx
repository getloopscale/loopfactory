import { Button } from '@getloopscale/ui'
import { useState } from 'react'
import type { AgentRole } from '../../../shared/panel'
import type { Instructions } from '../../../shared/repository-configuration'
import { useCopy } from '../../lib/copy'
import { Assist } from '../Assist'
import { ConfigurationPanel, type EditorProps } from '../ConfigurationHistory'

export function RoleInstructions({ role }: { role: AgentRole }) {
  return (
    <ConfigurationPanel key={role} section="instructions">
      {(props) => <Editor {...props} role={role} />}
    </ConfigurationPanel>
  )
}
function Editor({ view, save, busy, edit, role }: EditorProps & { role: AgentRole }) {
  const c = useCopy().t.configuration
  const active = view.history.find((r) => r.state === 'active')?.value as Instructions | undefined
  const initial = (view.history[0]?.value ?? {}) as Instructions
  const [text, setText] = useState(initial[role] ?? '')
  function update(value: string) {
    edit()
    setText(value)
  }
  const skill = view.skills[role]
  return (
    <div className="space-y-3">
      {skill && (
        <details>
          <summary className="cursor-pointer">{c.skill}</summary>
          <p className="whitespace-pre-wrap py-2">{skill}</p>
        </details>
      )}
      <p className="text-muted-foreground">{c.append}</p>
      {view.history[0] && view.history[0].state !== 'active' && (
        <p className="whitespace-pre-wrap">
          {c.current} · {active?.[role] || c.none}
        </p>
      )}
      <label className="block">
        {c.addition} · {role}
        <textarea
          className="mt-2 block min-h-32 w-full rounded-lg border border-border bg-card p-3"
          maxLength={8000}
          value={text}
          onChange={(e) => update(e.target.value)}
        />
      </label>
      <Assist
        kind="changes"
        context={c.addition + ' ' + role}
        repository={view.repository}
        text={text}
        onUse={(p) => update(p.text.slice(0, 8000))}
      />
      <Button
        disabled={busy}
        onClick={() =>
          save({ ...(view.history[0]?.state === 'failed' ? active : initial), [role]: text })
        }
      >
        {view.gated ? c.evaluate : c.save}
      </Button>
    </div>
  )
}
