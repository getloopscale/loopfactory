import { route, type RouteSubject } from 'loopzero/server/define'

import { recipientOf } from '../../../shared/push'
import { getDb } from '../../db'
import { githubAppFromEnv } from '../../factory/deps'
import { personOf } from '../../panel/business-board'
import { readLanguage } from '../../panel/language'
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

/**
 * Whether this browser is signed in, so the interface knows whether to show the login, and who the owner is. A
 * person on the owner's list (#1192) is signed in but not the owner: the answer names only their role, so the
 * interface shows them a page of their own and asks nothing the owner's pages need. `pushAs` is whom this browser's
 * notifications may show the content of (#1196): the service worker shows a push's content only when it names them.
 */
export const GET = route()
  .policy('public')
  .handler(async ({ ctx }) => {
    const role = roleOf((ctx as { subject?: RouteSubject }).subject)
    if (role === 'owner')
      return {
        owner: true,
        name: await ownerName(),
        language: await savedLanguage(),
        pushAs: recipientOf(null),
      }
    const person = personOf((ctx as { subject?: RouteSubject }).subject)
    return role && person !== null
      ? { owner: false, role, pushAs: recipientOf(person) }
      : { owner: false }
  })
  .build()
