import { refreshModelKeys } from './factory/provider-keys'
import { machineSubject, type KeyLookup } from './panel/machine-key-auth'
import { sessionFromNodeRequest, subjectOfSession } from './panel/session'

/** The stored machine keys, read on every request that carries one, so a revocation counts at the next. */
const storedKeys: KeyLookup = {
  find: async (value) => {
    const [{ getDb }, { keyByValue }] = await Promise.all([
      import('./db'),
      import('./panel/machine-key-store'),
    ])
    return keyByValue(getDb(), value)
  },
  touch: async (id) => {
    const [{ getDb }, { touchKey }] = await Promise.all([
      import('./db'),
      import('./panel/machine-key-store'),
    ])
    await touchKey(getDb(), id)
  },
}

/**
 * Who is asking, for every route: a machine key sent as a bearer (#1756), the owner, or a person on the owner's
 * list with the role the list gives them now (#1192); everyone else is anonymous, and the routes that matter refuse
 * an anonymous caller (`panel/policy.ts`). A key that is not live throws a 401 here; one outside its scope is a
 * subject every policy refuses with 403. A person's row is read on every request, and a list that cannot be read
 * lets no person in.
 */
export async function createContext({
  request,
  keys = storedKeys,
}: {
  request: never
  /** Where keys are looked up; the stored keys unless a test gives others. */
  keys?: KeyLookup
}) {
  const machine = await machineSubject(request, keys)
  const subject =
    machine ??
    (await subjectOfSession(await sessionFromNodeRequest(request), async (id) => {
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
    }))
  // LoopZero's mountAgent resolves the subject here on each turn, then reads process.env before
  // the provider fetch hook can run. Refresh here so even the first key saved by another process
  // works with an already-loaded agent. One-shot judges have their own resolver in assistant.ts.
  if (subject && (request as { url?: string }).url?.startsWith('/api/agents/')) refreshModelKeys()
  return subject ? { subject } : {}
}
