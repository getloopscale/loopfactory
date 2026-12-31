import { useCopy } from './lib/copy'

/**
 * What a page shows while its code arrives: the shape of a page (a title, a line under it, one block), quiet, so
 * nothing jumps when the page replaces it. The bars pulse only while loading, and stay still under reduced motion.
 */
export default function Loading() {
  const { t } = useCopy()
  const bar = 'rounded bg-muted motion-safe:animate-pulse'
  return (
    <div role="status" aria-live="polite">
      <span className="sr-only">{t.layout.loading}</span>
      <div aria-hidden className="mb-4 space-y-2">
        <div className={`h-6 w-48 ${bar}`} />
        <div className={`h-4 w-96 max-w-full ${bar}`} />
      </div>
      <div aria-hidden className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className={`h-4 w-40 ${bar}`} />
        <div className={`h-4 w-full ${bar}`} />
        <div className={`h-4 w-5/6 ${bar}`} />
        <div className={`h-4 w-2/3 ${bar}`} />
      </div>
    </div>
  )
}
