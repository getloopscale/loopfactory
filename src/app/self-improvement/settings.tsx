import { NativeSelect } from 'loopzero-ui/native-select'
import { Checkbox } from 'loopzero-ui/checkbox'
import { Button, Input, Table } from '@getloopscale/ui'
import { useState } from 'react'

import type {
  ScorerBackfillPreview,
  ScorerRuleView,
  SelfImprovementBoard,
} from '../../shared/panel'
import { Quiet, Row, Rows } from '../components/ui/Surface'
import { post, put } from '../lib/api'
import { useCopy } from '../lib/copy'
import { ago } from '../lib/format'
import { smallMoney } from '../lib/self-improvement'

import { Dot } from './parts'

const HEAD = 'font-mono text-[11px] uppercase tracking-wider text-muted-foreground'
const MODES = ['off', 'trial', 'auto'] as const

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A date as a date field holds it, in UTC like every period of the page. */
const dayOf = (at: Date) => at.toISOString().slice(0, 10)

/** One scorer's row: it keeps what the owner typed until it is saved, and saves only what changed. */
function ScorerRow({
  rule,
  defaultModel,
  onSaved,
}: {
  rule: ScorerRuleView
  defaultModel: string
  onSaved: () => Promise<void>
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const s = c.settings
  const name = c.scorers[rule.scorer] ?? rule.title
  const [enabled, setEnabled] = useState(rule.enabled)
  const [sample, setSample] = useState(String(rule.sample))
  const [model, setModel] = useState(rule.modelChosen ? rule.model : '')
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [error, setError] = useState<string>()
  const percent = Number(sample)
  const valid = sample.trim() !== '' && Number.isInteger(percent) && percent >= 0 && percent <= 100
  const typed = model.trim()
  const dirty =
    enabled !== rule.enabled ||
    (valid && percent !== rule.sample) ||
    typed !== (rule.modelChosen ? rule.model : '')

  async function save() {
    setState('saving')
    setError(undefined)
    try {
      await put('/api/panel/self-improvement/settings', {
        scorers: {
          [rule.scorer]: { enabled, sample: percent, model: typed === '' ? null : typed },
        },
      })
      await onSaved()
      setState('saved')
    } catch (caught) {
      setError(message(caught))
      setState('idle')
    }
  }

  const changed =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setState('idle')
      set(value)
    }

  return (
    <Table.Row>
      <Table.Cell className="whitespace-nowrap font-medium text-foreground">{name}</Table.Cell>
      <Table.Cell>
        <Checkbox
          aria-label={s.enabledOf(name)}
          checked={enabled}
          onCheckedChange={(on) => changed(setEnabled)(on === true)}
        />
      </Table.Cell>
      <Table.Cell>
        <Input
          type="number"
          min={0}
          max={100}
          step={1}
          aria-label={s.sampleOf(name)}
          aria-invalid={!valid}
          value={sample}
          onChange={(e) => changed(setSample)(e.target.value)}
          className="h-8 w-20 font-mono tabular-nums"
        />
      </Table.Cell>
      <Table.Cell>
        <Input
          aria-label={s.modelOf(name)}
          value={model}
          placeholder={s.modelDefault(defaultModel)}
          onChange={(e) => changed(setModel)(e.target.value)}
          className="h-8 min-w-48 font-mono text-xs"
        />
        {error ? <p className="mt-1 text-xs text-destructive">{error}</p> : null}
      </Table.Cell>
      <Table.Cell align="right" className="whitespace-nowrap">
        <Button
          size="sm"
          disabled={!dirty || !valid || state === 'saving'}
          onClick={() => void save()}
        >
          {state === 'saving' ? s.saving : state === 'saved' && !dirty ? s.saved : s.save}
        </Button>
      </Table.Cell>
    </Table.Row>
  )
}

type Request = { scorer: string; from: string; to: string; sample: string }

const bodyOf = (request: Request) => ({
  scorer: request.scorer,
  from: `${request.from}T00:00:00.000Z`,
  // The day the owner picked is included to its end.
  to: `${request.to}T23:59:59.999Z`,
  sample: Number(request.sample),
})

/** Judging the passes of a period again: the numbers first, and only then the button that queues it. */
function Backfill({
  board,
  onQueued,
}: {
  board: SelfImprovementBoard
  onQueued: () => Promise<void>
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const s = c.settings
  const today = new Date()
  const [request, setRequest] = useState<Request>({
    scorer: board.rules[0]?.scorer ?? '',
    from: dayOf(new Date(today.getTime() - 30 * 86_400_000)),
    to: dayOf(today),
    sample: '100',
  })
  // The preview is kept with the request it was read for: one read for other numbers confirms nothing.
  const [preview, setPreview] = useState<{ of: string; data: ScorerBackfillPreview }>()
  const [busy, setBusy] = useState<'preview' | 'confirm'>()
  const [queued, setQueued] = useState(false)
  const [error, setError] = useState<string>()
  const key = JSON.stringify(request)
  const current = preview?.of === key ? preview.data : undefined
  const percent = Number(request.sample)
  const valid =
    request.scorer !== '' &&
    request.from !== '' &&
    request.to !== '' &&
    request.from <= request.to &&
    Number.isInteger(percent) &&
    percent >= 1 &&
    percent <= 100

  const set = (field: keyof Request) => (value: string) => {
    setQueued(false)
    setRequest((before) => ({ ...before, [field]: value }))
  }

  async function run(what: 'preview' | 'confirm') {
    setBusy(what)
    setError(undefined)
    try {
      const path = '/api/panel/self-improvement/backfill'
      if (what === 'preview') {
        setPreview({
          of: key,
          data: await post<ScorerBackfillPreview>(`${path}/preview`, bodyOf(request)),
        })
      } else {
        await post(path, bodyOf(request))
        setPreview(undefined)
        setQueued(true)
        await onQueued()
      }
    } catch (caught) {
      setError(message(caught))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <section className="space-y-3">
      <div>
        <h3 className={HEAD}>{s.backfillTitle}</h3>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{s.backfillAbout}</p>
      </div>
      {board.mode === 'off' ? (
        <p className="flex items-center gap-2 text-sm">
          <Dot tone="warning" />
          {s.offWarning}
        </p>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="block">{s.scorer}</span>
          <NativeSelect
            value={request.scorer}
            onChange={(e) => set('scorer')(e.target.value)}
            className="w-auto"
          >
            {board.rules.map((rule) => (
              <option key={rule.scorer} value={rule.scorer}>
                {c.scorers[rule.scorer] ?? rule.title}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="block">{s.from}</span>
          <Input
            type="date"
            value={request.from}
            onChange={(e) => set('from')(e.target.value)}
            className="h-8"
          />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="block">{s.to}</span>
          <Input
            type="date"
            value={request.to}
            onChange={(e) => set('to')(e.target.value)}
            className="h-8"
          />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="block">{s.backfillSample}</span>
          <Input
            type="number"
            min={1}
            max={100}
            step={1}
            value={request.sample}
            onChange={(e) => set('sample')(e.target.value)}
            className="h-8 w-24 font-mono tabular-nums"
          />
        </label>
        <Button
          size="sm"
          variant="secondary"
          disabled={!valid || busy !== undefined}
          onClick={() => void run('preview')}
        >
          {busy === 'preview' ? s.previewing : s.preview}
        </Button>
        <Button
          size="sm"
          disabled={!current || current.adds === 0 || busy !== undefined}
          onClick={() => void run('confirm')}
        >
          {s.confirm}
        </Button>
      </div>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {queued ? (
        <p role="status" className="flex items-center gap-2 text-sm">
          <Dot tone="success" />
          {s.queued}
        </p>
      ) : null}
      {current ? (
        <dl
          aria-label={s.preview}
          className="grid max-w-3xl grid-cols-2 overflow-hidden rounded-lg border border-border sm:grid-cols-4"
        >
          {[
            [s.already, String(current.already)],
            [s.adds, String(current.adds)],
            [s.remaining, String(current.remaining)],
            [
              s.estimated,
              current.estimatedUsd === null ? s.noEstimate : smallMoney(current.estimatedUsd),
            ],
          ].map(([label, value]) => (
            <div key={label} className="border-r border-border px-4 py-3 last:border-r-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 font-mono text-lg font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div>
        <h4 className={`mb-1 ${HEAD}`}>{s.requests}</h4>
        {board.backfills.length === 0 ? (
          <Quiet>{s.noRequests}</Quiet>
        ) : (
          <div className="rounded-lg border border-border">
            <Rows label={s.requests}>
              {board.backfills.map((b) => (
                <Row
                  key={b.id}
                  lead={<Dot tone={b.doneAt ? 'success' : 'info'} />}
                  title={b.doneAt ? s.done(ago(b.doneAt, Date.now(), t.time)) : s.running}
                  meta={s.requestLine({
                    scorer: c.scorers[b.scorer] ?? b.title,
                    from: b.from.slice(0, 10),
                    to: b.to.slice(0, 10),
                    sample: b.sample,
                  })}
                />
              ))}
            </Rows>
          </div>
        )}
      </div>
    </section>
  )
}

/** The most of the passes a person failed a judge may pass and still file issues (#1235), as a percentage. */
function Threshold({
  board,
  onSaved,
}: {
  board: SelfImprovementBoard
  onSaved: () => Promise<void>
}) {
  const { t } = useCopy()
  const s = t.selfImprovement.settings
  const saved = Math.round(board.calibration.falsePassMax * 100)
  const [value, setValue] = useState(String(saved))
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [error, setError] = useState<string>()
  const typed = Number(value)
  const valid = value.trim() !== '' && Number.isInteger(typed) && typed >= 0 && typed <= 100

  async function save() {
    setState('saving')
    setError(undefined)
    try {
      await put('/api/panel/self-improvement/settings', { falsePassMax: typed / 100 })
      await onSaved()
      setState('saved')
    } catch (caught) {
      setError(message(caught))
      setState('idle')
    }
  }

  return (
    <section className="space-y-2">
      <div>
        <h3 className={HEAD}>{s.falsePassTitle}</h3>
        <p className="mt-1 max-w-3xl text-muted-foreground">{s.falsePassAbout}</p>
      </div>
      <div className="flex items-end gap-3">
        <Input
          type="number"
          min={0}
          max={100}
          step={1}
          aria-label={s.falsePassLabel}
          aria-invalid={!valid}
          value={value}
          onChange={(e) => {
            setState('idle')
            setValue(e.target.value)
          }}
          className="h-8 w-24 font-mono tabular-nums"
        />
        <Button
          size="sm"
          disabled={!valid || typed === saved || state === 'saving'}
          onClick={() => void save()}
        >
          {state === 'saving' ? s.saving : state === 'saved' && typed === saved ? s.saved : s.save}
        </Button>
      </div>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
    </section>
  )
}

/** What the owner sets: the mode, each scorer's sample and judge, and the judging of past passes (#1101). */
export function Settings({
  board,
  reload,
}: {
  board: SelfImprovementBoard
  reload: () => Promise<void>
}) {
  const { t } = useCopy()
  const c = t.selfImprovement
  const s = c.settings
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()

  async function setMode(mode: SelfImprovementBoard['mode']) {
    setSaving(true)
    setError(undefined)
    try {
      await put('/api/panel/self-improvement/settings', { mode })
      await reload()
    } catch (caught) {
      setError(message(caught))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6 px-4 py-4 text-sm">
      <section className="space-y-2">
        <h3 className={HEAD}>{s.modeTitle}</h3>
        <div
          role="group"
          aria-label={s.modeTitle}
          className="inline-flex overflow-hidden rounded-md border border-border"
        >
          {MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={board.mode === mode}
              disabled={saving}
              onClick={() => (board.mode === mode ? undefined : void setMode(mode))}
              className={`h-8 px-3 text-sm ${board.mode === mode ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {c.modes[mode]}
            </button>
          ))}
        </div>
        <p className="text-muted-foreground">{c.modeAbout[board.mode]}</p>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
      </section>
      <section className="space-y-2">
        <div>
          <h3 className={HEAD}>{s.scorersTitle}</h3>
          <p className="mt-1 max-w-3xl text-muted-foreground">{s.scorersAbout}</p>
        </div>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.HeaderCell>{s.scorer}</Table.HeaderCell>
                <Table.HeaderCell>{s.enabled}</Table.HeaderCell>
                <Table.HeaderCell>{s.sample}</Table.HeaderCell>
                <Table.HeaderCell>{s.model}</Table.HeaderCell>
                <Table.HeaderCell />
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {board.rules.map((rule) => (
                <ScorerRow
                  key={rule.scorer}
                  rule={rule}
                  defaultModel={board.defaultModel}
                  onSaved={reload}
                />
              ))}
            </Table.Body>
          </Table>
        </div>
      </section>
      <Threshold board={board} onSaved={reload} />
      <Backfill board={board} onQueued={reload} />
    </div>
  )
}
