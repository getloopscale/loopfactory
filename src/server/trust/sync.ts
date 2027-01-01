/**
 * Syncs the factory's own validators (`validators.ts`) to the tenant's trust layer (#1958). It lists the tenant's
 * validators by name, creates each declared one that is missing once `POST validators:test` matched its sample, and
 * deletes, by the `id` the list gave, each the factory created (by `FACTORY_VALIDATOR_PREFIX`) that the file no longer
 * declares. A validator without the
 * prefix is never touched. A delete goes with `FACTORY_TRUST_DELETE_TOKEN`; without it the sync creates and never
 * deletes, and says so. Each change is one log line; a second run with nothing to change sends nothing but the list.
 */

import {
  createTrustValidator,
  deleteTrustValidator,
  readTrustValidators,
  testTrustValidator,
  TrustUnreached,
  type TrustCallOptions,
} from './client'
import { TRUST_DELETE_TOKEN_VARIABLE, trustBase, trustCanDelete, type TrustEnv } from './contract'
import {
  FACTORY_VALIDATOR_PREFIX,
  FACTORY_VALIDATORS,
  specOf,
  type FactoryValidator,
} from './validators'

/** The trust layer refused a validator with a code of its own (`INVALID_SPEC`): the sync stops there. */
export class TrustValidatorRefused extends Error {
  constructor(
    readonly validator: string,
    readonly code: string,
  ) {
    super(`the trust layer refused the validator ${validator}: ${code}`)
    this.name = 'TrustValidatorRefused'
  }
}

/** The service's run of a validator did not match the validator's own sample: it is not created. */
export class TrustValidatorMissesSample extends Error {
  constructor(readonly validator: string) {
    super(`the validator ${validator} did not match its sample in POST validators:test`)
    this.name = 'TrustValidatorMissesSample'
  }
}

export type TrustSyncResult = {
  created: string[]
  deleted: string[]
  /** The factory's validators the file no longer declares, left in place for want of the delete key. */
  notDeleted: string[]
}

export type TrustSyncOptions = {
  env?: TrustEnv
  send?: typeof fetch
  declared?: readonly FactoryValidator[]
  log?: (line: string) => void
}

/** Runs a call for one validator, turning a refusal that carries a code into `TrustValidatorRefused`. */
async function forValidator<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (error instanceof TrustUnreached && error.code) {
      throw new TrustValidatorRefused(name, error.code)
    }
    throw error
  }
}

/** One sync. Undefined when the trust layer is off; throws on the first failure, naming the validator. */
export async function syncTrustValidators(
  options: TrustSyncOptions = {},
): Promise<TrustSyncResult | undefined> {
  const env = options.env ?? process.env
  const declared = options.declared ?? FACTORY_VALIDATORS
  const log = options.log ?? ((line: string) => console.log(line))
  if (!trustBase(env)) return undefined
  const call: TrustCallOptions = { env, ...(options.send ? { send: options.send } : {}) }

  // The tenant's validators by name, each with the id a delete takes (#2018).
  const present = new Map(
    (await readTrustValidators(call)).validators.map((v) => [v.name, v.id] as const),
  )
  const result: TrustSyncResult = { created: [], deleted: [], notDeleted: [] }

  for (const validator of declared) {
    if (present.has(validator.name)) continue
    const created = specOf(validator)
    const matched = await forValidator(validator.name, () =>
      testTrustValidator(created.spec, validator.sample(), call),
    )
    if (!matched) throw new TrustValidatorMissesSample(validator.name)
    await forValidator(validator.name, () => createTrustValidator(created, call))
    result.created.push(validator.name)
    log(JSON.stringify({ event: 'trust_validator_created', name: validator.name }))
  }

  const names = new Set(declared.map((v) => v.name))
  const stale = [...present.keys()].filter(
    (n) => n.startsWith(FACTORY_VALIDATOR_PREFIX) && !names.has(n),
  )
  if (stale.length > 0 && !trustCanDelete(env)) {
    result.notDeleted = stale
    log(
      JSON.stringify({
        event: 'trust_validator_delete_skipped',
        names: stale,
        reason: `${TRUST_DELETE_TOKEN_VARIABLE} is not set: the sync creates and never deletes`,
      }),
    )
    return result
  }
  for (const name of stale) {
    await forValidator(name, () => deleteTrustValidator(present.get(name) ?? name, call))
    result.deleted.push(name)
    log(JSON.stringify({ event: 'trust_validator_deleted', name }))
  }
  return result
}

/**
 * Runs `sync` until one run succeeds, then never again in this process: the factory syncs at startup, and a deploy
 * restarts it. A failed run (a rate limit, a service that is down) is tried again on the next call.
 */
export function oncePerProcess(sync: () => Promise<unknown>): () => Promise<boolean> {
  let done = false
  return async () => {
    if (done) return false
    await sync()
    done = true
    return true
  }
}
