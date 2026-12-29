/**
 * The credentials the panel no longer reads (#1756). `FACTORY_PANEL_TOKEN` signed in as the owner whoever sent it;
 * it is ignored, and a server that still has it set says so once. The release check and the self-deploy gate
 * reached staging with that token; they now send a machine key of their scope, and a server that has only the old
 * variable set refuses to start, naming the new one, so neither stops in silence.
 */

export const RETIRED_STAGING = [
  {
    old: 'FACTORY_RELEASE_CHECK_STAGING_TOKEN',
    key: 'FACTORY_RELEASE_CHECK_STAGING_KEY',
    scope: 'release_check',
  },
  {
    old: 'FACTORY_SELF_DEPLOY_STAGING_TOKEN',
    key: 'FACTORY_SELF_DEPLOY_STAGING_KEY',
    scope: 'self_deploy_gate',
  },
] as const

let warned = false

const set = (value: string | undefined) => value !== undefined && value.trim() !== ''

/** Throws naming the new variable when only a retired one is set; logs once that the panel token is ignored. */
export function retiredCredentials(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = console.warn,
): void {
  if (set(env.FACTORY_PANEL_TOKEN) && !warned) {
    warned = true
    log(
      'FACTORY_PANEL_TOKEN is set and ignored: the panel token login was removed (#1756). Sign in with the owner account; give a machine a key from Setup > Machine keys.',
    )
  }
  for (const { old, key, scope } of RETIRED_STAGING) {
    if (set(env[old]) && !set(env[key]))
      throw new Error(
        `${old} is no longer read: set ${key} to a machine key of scope ${scope}, created on the staging panel under Setup > Machine keys`,
      )
  }
}

/** For tests: lets the next call log again. */
export function resetRetiredWarning(): void {
  warned = false
}
