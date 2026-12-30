/**
 * What the chat may do for whoever is asking (#1815). The owner signed in may make every change it proposes. A
 * machine key of scope `release_check` may make only the acts a user's journey needs, and only on the test
 * repositories named in `FACTORY_RELEASE_CHECK_REPOSITORIES`: opening an issue, labelling it `factory`, and answering a
 * question on a task. Every acting tool asks here before it acts, with the subject of the turn, never the route's.
 */

/** Who a chat turn is made as: the subject `context.ts` built, as LoopZero hands it to the agent. */
export type ChatSubject =
  { id: string; actor?: string; machine?: { name: string; scope: string } } | null | undefined

/** The acts a `release_check` key may make through the chat, each on a repository of the list. */
export const RELEASE_CHECK_CHAT_ACTS: readonly string[] = [
  'create_issue',
  'start_job',
  'start_issue',
  'answer_question',
]

/** The test repositories a release check round works in: `owner/name`, comma separated. */
export function releaseCheckRepositories(env: NodeJS.ProcessEnv): string[] {
  return (env.FACTORY_RELEASE_CHECK_REPOSITORIES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => /^[\w.-]+\/[\w.-]+$/.test(name))
}

function repositoryOf(input: unknown): string | undefined {
  const value = (input as { repository?: unknown } | null | undefined)?.repository
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Why the subject may not make this call of an acting tool, or `null` when it may. A refusal of a key names its
 * scope and the repository.
 */
export function chatActRefusal(
  subject: ChatSubject,
  tool: string,
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!subject) return 'only the owner may make changes through the chat'
  const machine = subject.machine
  if (!machine) {
    return subject.id === 'owner' ? null : 'only the owner may make changes through the chat'
  }
  const repository = repositoryOf(input)
  const where = repository ? `the repository ${repository}` : 'a repository it does not name'
  const key = `the key ${machine.name} has the scope ${machine.scope}`
  if (machine.scope !== 'release_check')
    return `${key}, which may not use ${tool} on ${where} through the chat`
  if (!RELEASE_CHECK_CHAT_ACTS.includes(tool))
    return `${key}, which may not use ${tool} on ${where}: it may only open an issue, label it factory and answer a question`
  const allowed = releaseCheckRepositories(env)
  if (!repository || !allowed.some((name) => name.toLowerCase() === repository.toLowerCase()))
    return `${key}, which may act only on ${allowed.length ? allowed.join(', ') : 'no repository'} (FACTORY_RELEASE_CHECK_REPOSITORIES), not on ${where}`
  return null
}
