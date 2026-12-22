import { sessionFromNodeRequest, subjectOfSession } from './panel/session'

/**
 * Who is asking, for every route: the owner, or a person on the owner's list with the role the list gives them now
 * (#1192); everyone else is anonymous, and the routes that matter refuse an anonymous caller (`panel/policy.ts`).
 * A person's row is read on every request, and a list that cannot be read lets no person in.
 */
export async function createContext({ request }: { request: never }) {
  const subject = await subjectOfSession(await sessionFromNodeRequest(request), async (id) => {
    const [{ getDb }, { personById }] = await Promise.all([
      import('./db'),
      import('./panel/people'),
    ])
    try {
      return await personById(getDb(), id)
    } catch (error) {
      console.warn(`panel: the list of people could not be read: ${String(error)}`)
      return null
    }
  })
  return subject ? { subject } : {}
}
