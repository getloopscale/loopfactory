import { useEffect, useState } from 'react'

import { get } from '../lib/api'
import { useCopy } from '../lib/copy'

/** What the server said about sign-in: not asked yet, configured or not, or a read that failed. */
type Status = 'loading' | 'configured' | 'unconfigured' | 'failed'

type Provider = 'github' | 'google'
type Copy = ReturnType<typeof useCopy>['t']

/**
 * The message for the `?error=<provider>_<code>` a refused or failed sign-in comes back with. The code is
 * never shown as it came: it is in the address bar, where anyone can type anything.
 */
function signInError(t: Copy, search: string): string | undefined {
  const code = new URLSearchParams(search).get('error')
  if (!code) return undefined
  if (code.endsWith('_not_allowed')) return t.login.refused
  if (code.endsWith('_email_not_verified')) return t.login.emailNotVerified
  return t.login.providerFailed
}

/**
 * The sign-in: one button for each account the server offers (#1192). The shared token login is gone (#1756), so
 * the page has no text box: a machine reaches the panel with a key of its scope, never through this page.
 */
export default function LoginPage() {
  const { t } = useCopy()
  const [status, setStatus] = useState<Status>('loading')
  const [providers, setProviders] = useState<Provider[]>([])
  const refused = signInError(t, window.location.search)

  useEffect(() => {
    let live = true
    get<{ configured: boolean; providers?: Provider[] }>('/api/panel/login').then(
      (answer) => {
        if (!live) return
        const offered = answer.providers ?? []
        setProviders(offered)
        setStatus(answer.configured || offered.length > 0 ? 'configured' : 'unconfigured')
      },
      () => live && setStatus('failed'),
    )
    return () => {
      live = false
    }
  }, [])

  if (status === 'unconfigured') {
    return (
      <div className="mx-auto mt-16 max-w-sm space-y-3">
        <h1 className="text-xl font-semibold">{t.login.title}</h1>
        <p role="status" className="text-sm text-foreground">
          {t.login.notConfigured}
        </p>
      </div>
    )
  }

  return (
    <div className="mx-auto mt-16 max-w-sm space-y-3">
      <h1 className="text-xl font-semibold">{t.login.title}</h1>
      {status === 'failed' ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t.login.statusFailed}
        </p>
      ) : null}
      {refused ? (
        <p role="alert" className="text-sm text-destructive">
          {refused}
        </p>
      ) : null}
      {providers.length > 0 ? (
        <div className="space-y-2">
          {providers.map((provider) => (
            <a
              key={provider}
              href={`/api/panel/auth/${provider}/start`}
              className="flex h-9 w-full items-center justify-center rounded-md border border-border text-sm font-medium hover:bg-muted"
            >
              {provider === 'github' ? t.login.withGithub : t.login.withGoogle}
            </a>
          ))}
        </div>
      ) : null}
    </div>
  )
}
