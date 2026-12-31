import type { GuideId } from '../../../shared/guides'
import type { Copy } from '../../lib/copy/en'
import { guideIdFor } from '../../lib/guides'

/** The group of the menu each place of the factory is listed under. */
export const GROUP_OF: Record<GuideId, 'operation' | 'factory'> = {
  board: 'operation',
  inbox: 'operation',
  plans: 'operation',
  repositories: 'factory',
  agents: 'factory',
  health: 'factory',
  setup: 'factory',
  code: 'operation',
}

const COCKPIT_VIEWS = ['attention', 'decisions', 'projects'] as const

/** The path from the menu to the page the owner is on, as the names the menu uses. */
export function crumbs(pathname: string, t: Copy): string[] {
  if (pathname === '/' || pathname.startsWith('/chat/')) return [t.topBar.chat]
  if (pathname.startsWith('/cockpit')) {
    const view = COCKPIT_VIEWS.find((name) => pathname.startsWith(`/cockpit/${name}`))
    return [t.menu.groups.operation, t.cockpit.name, t.cockpit.views[view ?? 'line']]
  }
  if (pathname.startsWith('/code')) return [t.menu.groups.operation, t.places.code]
  if (pathname.startsWith('/release-check')) return [t.menu.groups.operation, t.places.releaseCheck]
  if (pathname.startsWith('/self-improvement'))
    return [t.menu.groups.operation, t.places.selfImprovement]
  if (pathname.startsWith('/automations')) return [t.menu.groups.operation, t.places.automations]
  if (pathname.startsWith('/trust')) return [t.menu.groups.operation, t.places.trust]
  if (pathname.startsWith('/requests')) return [t.menu.groups.operation, t.places.requests]
  if (pathname.startsWith('/history')) return [t.menu.groups.factory, t.places.history]
  if (pathname.startsWith('/onboarding')) return [t.onboarding.title]
  const place = guideIdFor(pathname)
  if (!place) return []
  const item = /^\/(?:tasks|plans)\/(\d+)$/.exec(pathname)
  return [t.menu.groups[GROUP_OF[place]], t.places[place], ...(item ? [`#${item[1]}`] : [])]
}
