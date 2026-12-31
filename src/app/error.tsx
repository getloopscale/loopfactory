import { Button } from '@getloopscale/ui'
import { Link, useRouteError } from 'react-router'

import { PageHeader } from './components/ui/Surface'
import { useCopy } from './lib/copy'

/** The text of what failed, when the error carries one. */
function describe(error: unknown): string | undefined {
  if (error instanceof Error) return error.message || undefined
  if (typeof error === 'object' && error !== null && 'statusText' in error)
    return String((error as { statusText: unknown }).statusText) || undefined
  return undefined
}

/** A page that failed to draw: what failed, and the two ways on. */
export default function ErrorPage() {
  const { t } = useCopy()
  const c = t.errorPage
  const detail = describe(useRouteError())
  return (
    <div>
      <PageHeader title={c.title} lede={c.message} />
      {detail ? (
        <p className="mb-4 max-w-3xl rounded-md border border-border bg-card px-3 py-2 font-mono text-xs text-muted-foreground">
          {detail}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => window.location.reload()}>{c.reload}</Button>
        <Link to="/health" className="text-sm underline underline-offset-2">
          {c.health}
        </Link>
        <Link to="/" className="text-sm text-muted-foreground underline underline-offset-2">
          {c.home}
        </Link>
      </div>
    </div>
  )
}
