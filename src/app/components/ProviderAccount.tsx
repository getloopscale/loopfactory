import { Button, Input } from '@getloopscale/ui'
import { useEffect, useState } from 'react'
import { MetaLine } from 'loopzero-ui/meta-line'

import type { AccountResult, ProviderAccount, TemplateProgress } from '../../shared/panel'
import { get, post } from '../lib/api'
import { useCopy } from '../lib/copy'

const url = '/api/panel/provider-account'
const names = {
  e2b: 'E2B',
  vercel: 'Vercel',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic',
}

export function ProviderAccountForm({
  account,
  onChanged,
}: {
  account: ProviderAccount
  onChanged: () => void
}) {
  const { t, language } = useCopy()
  const c = t.setup.providerAccount
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [progress, setProgress] = useState(account.progress)
  const building = progress && progress !== 'failed'
  useEffect(() => {
    setProgress(account.progress)
    if (account.progress) setMessage('')
  }, [account.progress])
  useEffect(() => {
    if (!building) return
    let alive = true
    let pending = false
    const timer = setInterval(() => {
      if (pending) return
      pending = true
      get<{ progress?: TemplateProgress }>(url)
        .then((result) => {
          if (!alive) return
          setProgress(result.progress)
          if (!result.progress) {
            setMessage(c.saved)
            onChanged()
          }
        })
        .catch(() => {})
        .finally(() => {
          pending = false
        })
    }, 3000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [building, c.saved, onChanged])

  async function submit(input: HTMLInputElement) {
    setBusy(true)
    setMessage('')
    try {
      const response = post<AccountResult>(url, { provider: account.provider, key: input.value })
      input.value = ''
      const result = await response
      if (result.state === 'refused') {
        setMessage([c.refused, `(HTTP ${result.status})`, result.said].filter(Boolean).join(' '))
      } else if (result.state === 'queued') {
        setOpen(false)
        setProgress('queued')
      } else {
        setMessage(c[result.state])
        if (result.state === 'saved') {
          setOpen(false)
          onChanged()
        }
      }
    } catch {
      setMessage(c.failed)
    } finally {
      setBusy(false)
    }
  }

  const name = names[account.provider]
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
      <span>
        <MetaLine
          items={[
            account.lastFour ? `${name} ••••${account.lastFour}` : name,
            account.lastFour &&
              (account.setAt ? new Date(account.setAt).toLocaleString(language) : c.environment),
          ]}
        />
      </span>
      {!open && !building && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setMessage('')
            setOpen(true)
          }}
        >
          {c.change}
        </Button>
      )}
      {/* Keep the secret out of React state, text assistance and any URL. */}
      {open && (
        <form
          method="post"
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const field = event.currentTarget.elements.namedItem('key')
            if (!busy && field instanceof HTMLInputElement) void submit(field)
          }}
        >
          <Input
            required
            name="key"
            type="password"
            autoComplete="new-password"
            minLength={5}
            maxLength={4096}
            aria-label={name + ' ' + c.key}
            placeholder={c.key}
            disabled={busy}
          />
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? c.checking : c.save}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setOpen(false)
              setMessage('')
            }}
          >
            {c.cancel}
          </Button>
        </form>
      )}
      <span role="status">
        {message || (progress === 'failed' ? c.buildFailed : progress ? c[progress] : '')}
      </span>
    </div>
  )
}
