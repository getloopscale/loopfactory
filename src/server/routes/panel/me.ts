import { route, type RouteSubject } from 'loopzero/server/define'

import { getDb } from '../../db'
import { githubAppFromEnv } from '../../factory/deps'
import { readLanguage } from '../../panel/language'
import { personOf } from '../../panel/business-board'
import { sessionBindings } from '../../push/store'
import { roleOf } from '../../panel/policy'

let cached: { name: string | undefined; at: number } | undefined

/** The GitHub account that owns the App, which is the owner of the factory. Looked up rarely, never fatal. */
async function ownerName(): Promise<string | undefined> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.name
  let name: string | undefined
  try {
    name = await githubAppFromEnv().owner()
  } catch {
    name = undefined
  }
  cached = { name, at: Date.now() }
  return name
}

/** The language the owner saved, or none; a database that does not answer is no choice, never a failed page. */
async function savedLanguage() {
  try {
    return await readLanguage(getDb())
  } catch {
    return undefined
  }
}

// Include the current account's notification bindings in the authenticated session read.
// A failed lookup must neither authorize old notifications nor prevent sign-in.
async function pushBindings(subject: RouteSubject | undefined) {
  const role = roleOf(subject)
  if (role !== 'owner' && role !== 'pm' && role !== 'requester') return []
  try {
    return await sessionBindings(getDb(), personOf(subject), role === 'pm')
  } catch {
    console.warn('panel: could not verify notification bindings')
    return []
  }
}

/**
 * Whether this browser is signed in, so the interface knows whether to show the login, and who the owner is. A
 * person on the owner's list (#1192) is signed in but not the owner: the answer names their role, so the
 * interface shows them a page of their own and asks nothing the owner's pages need.
 */
export const GET = route()
  .policy('public')
  .handler(async ({ ctx }) => {
    const subject = (ctx as { subject?: RouteSubject }).subject
    const role = roleOf(subject)
    if (role === 'owner')
      return {
        owner: true,
        name: await ownerName(),
        language: await savedLanguage(),
        pushBindings: await pushBindings(subject),
      }
    return role
      ? { owner: false, role, pushBindings: await pushBindings(subject) }
      : { owner: false }
  })
  .build()
