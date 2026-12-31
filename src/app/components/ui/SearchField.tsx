import { Input } from '@getloopscale/ui'
import { Search } from 'lucide-react'

/** The search box of every filter bar: the same size, icon and width on every page. */
export function SearchField({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <div className="relative min-w-40 max-w-xs flex-1">
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 pl-8"
      />
    </div>
  )
}

/** The row a filter bar lays its controls in. */
export const FILTER_BAR = 'mb-3 flex shrink-0 flex-wrap items-center gap-2'
