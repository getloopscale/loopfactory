import { and, asc, eq } from 'drizzle-orm'

import type { PeopleView, PersonRole, PersonView } from '../../shared/panel'
import type { Database } from '../db'
import { panelPerson, panelPersonChange } from '../db/schema'
import type { FetchLike } from '../github/app'
import { gated } from '../github/rate-limit'

import { ownerAccounts } from './oauth'

/**
 * The people the owner lets into the panel (#1192), and every change to that list. The list never holds the owner:
 * the owner comes only from `FACTORY_OWNER_GITHUB_IDS` and `FACTORY_OWNER_GOOGLE_EMAILS`, so nothing stored here can
 * create or remove one.
 */

export type PersonProvider = 'github' | 'google'
export type Person = { id: number; provider: PersonProvider; account: string; role: PersonRole }

/** A refusal the owner reads on the People page. */
export class PeopleError extends Error {
  constructor(
    readonly code:
      | 'invalid_account'
      | 'github_unknown'
      | 'github_unreachable'
      | 'is_owner'
      | 'exists'
      | 'not_found',
    message: string,
  ) {
    super(message)
    this.name = 'PeopleError'
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

/** A Google address as it is stored and compared: trimmed and lower case, refused when it is not an address. */
export function googleAccount(value: string): string {
  const email = value.trim().toLowerCase()
  if (!EMAIL.test(email))
    throw new PeopleError('invalid_account', `"${value}" is not an e-mail address`)
  return email
}

/**
 * The numeric id of a GitHub login, asked of GitHub (`GET /users/<login>`), never stored as the login: a login freed
 * by a rename can be taken by someone else. The call needs no credential, and goes through `gated` like every
 * call to GitHub.
 */
export async function resolveGithubLogin(
  login: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<{ account: string; label: string }> {
  const name = login.trim().replace(/^@/, '')
  if (!GITHUB_LOGIN.test(name))
    throw new PeopleError('invalid_account', `"${login}" is not a GitHub login`)
  let response: Response
  try {
    response = await gated(fetchImpl)(`https://api.github.com/users/${encodeURIComponent(name)}`, {
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    })
  } catch (error) {
    throw new PeopleError(
      'github_unreachable',
      `GitHub could not be asked for ${name}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (response.status === 404)
    throw new PeopleError('github_unknown', `GitHub has no account named ${name}`)
  if (!response.ok)
    throw new PeopleError('github_unreachable', `GitHub answered ${response.status} for ${name}`)
  const user = (await response.json()) as { id?: unknown; login?: unknown }
  if (typeof user.id !== 'number' || !Number.isInteger(user.id) || user.id <= 0)
    throw new PeopleError('github_unreachable', `GitHub answered no id for ${name}`)
  return { account: String(user.id), label: typeof user.login === 'string' ? user.login : name }
}

/** Whether the account is already the owner's, which the list must never hold. */
export function isOwnerAccount(
  provider: PersonProvider,
  account: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const owners = ownerAccounts(env)
  return provider === 'github'
    ? owners.github.includes(Number(account))
    : owners.google.includes(account.toLowerCase())
}

const view = (row: typeof panelPerson.$inferSelect): PersonView => ({
  id: row.id,
  provider: row.provider,
  account: row.account,
  label: row.label,
  role: row.role,
  updatedAt: row.updatedAt.toISOString(),
})

export async function listPeople(db: Database): Promise<PeopleView> {
  const rows = await db
    .select()
    .from(panelPerson)
    .orderBy(asc(panelPerson.label), asc(panelPerson.id))
  return { people: rows.map(view) }
}

/** The person behind a session, read on every request, so a removal or a new role counts at the next one. */
export async function personById(db: Database, id: number): Promise<Person | null> {
  const [row] = await db.select().from(panelPerson).where(eq(panelPerson.id, id))
  return row ? { id: row.id, provider: row.provider, account: row.account, role: row.role } : null
}

/** The person an account that signs in is, or null. */
export async function personByAccount(
  db: Database,
  provider: PersonProvider,
  account: string,
): Promise<Person | null> {
  const [row] = await db
    .select()
    .from(panelPerson)
    .where(and(eq(panelPerson.provider, provider), eq(panelPerson.account, account)))
  return row ? { id: row.id, provider: row.provider, account: row.account, role: row.role } : null
}

/**
 * Adds a person with the change recorded in the same transaction. `account` is already normalized: the numeric
 * GitHub id `resolveGithubLogin` answered, or `googleAccount`'s address.
 */
export async function addPerson(
  db: Database,
  input: { provider: PersonProvider; account: string; label: string; role: PersonRole },
  actor: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PersonView> {
  if (input.provider === 'github' && !/^\d+$/.test(input.account))
    throw new PeopleError('invalid_account', 'a GitHub account is stored by its numeric id')
  if (isOwnerAccount(input.provider, input.account, env))
    throw new PeopleError('is_owner', 'this account is the owner, which the list never holds')
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(panelPerson)
      .values(input)
      .onConflictDoNothing({ target: [panelPerson.provider, panelPerson.account] })
      .returning()
    if (!row) throw new PeopleError('exists', `${input.label} is already on the list`)
    await tx.insert(panelPersonChange).values({
      personId: row.id,
      action: 'add',
      provider: row.provider,
      account: row.account,
      roleAfter: row.role,
      actor,
    })
    return view(row)
  })
}

/** Gives a person another role. The same role is no change and records nothing. */
export async function changeRole(
  db: Database,
  id: number,
  role: PersonRole,
  actor: string,
): Promise<PersonView> {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(panelPerson).where(eq(panelPerson.id, id)).for('update')
    if (!before) throw new PeopleError('not_found', `no person ${id}`)
    if (before.role === role) return view(before)
    const [row] = await tx
      .update(panelPerson)
      .set({ role, updatedAt: new Date() })
      .where(eq(panelPerson.id, id))
      .returning()
    await tx.insert(panelPersonChange).values({
      personId: id,
      action: 'change',
      provider: before.provider,
      account: before.account,
      roleBefore: before.role,
      roleAfter: role,
      actor,
    })
    return view(row as typeof panelPerson.$inferSelect)
  })
}

/** Removes a person; their session is refused at its next request, since every request reads the list. */
export async function removePerson(db: Database, id: number, actor: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(panelPerson).where(eq(panelPerson.id, id)).returning()
    if (!row) throw new PeopleError('not_found', `no person ${id}`)
    await tx.insert(panelPersonChange).values({
      personId: id,
      action: 'remove',
      provider: row.provider,
      account: row.account,
      roleBefore: row.role,
      actor,
    })
  })
}

/**
 * Who made a change, as `context.ts` named the session: `owner:token`, `owner:github:<id>`,
 * `owner:google:<address>`, or `owner:legacy` for a cookie written before sessions named their account. A context
 * with no actor is a bug, never an anonymous owner, so it throws instead of recording a guess.
 */
export function actorOf(ctx: unknown): string {
  const actor = (ctx as { subject?: { actor?: unknown } } | undefined)?.subject?.actor
  if (typeof actor !== 'string' || actor === '')
    throw new Error('a change to the list needs who made it')
  return actor
}

/** A refusal of the list as the page reads it: 404 for a person that is gone, 409 for a duplicate, else 400. */
export function refusal(error: unknown): Response {
  if (!(error instanceof PeopleError)) throw error
  const status = error.code === 'not_found' ? 404 : error.code === 'exists' ? 409 : 400
  return Response.json({ error: error.code, message: error.message }, { status })
}
