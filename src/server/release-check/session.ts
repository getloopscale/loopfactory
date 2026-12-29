import type { CodingHarness } from '../factory/harness'
import { quotaResumesAt } from '../factory/quota-reset'
import { mergeEgress } from '../factory/run-support'
import {
  createIsolatedSandbox,
  type EgressRule,
  type IsolatedSandbox,
  type IsolatedSandboxProvider,
} from '../factory/sandbox'

import { SHOT_NAME } from './answer'
import { SHOTS_MAX, type Shot } from './evidence'
import type { AgentRun } from './runner'

type SandboxBackend = IsolatedSandbox['backend']

/**
 * One agent pass of a release check round: a sandbox with a headless browser that can reach the staging
 * panel, GitHub and the agent's own provider, and nothing else. The agent is an end user: it gets no clone of
 * any repository and none of the owner's private notes, since what it writes becomes a public issue. The staging
 * machine key (scope `release_check`, #1756) is attached by the firewall as a bearer, so the agent is signed in and
 * never holds the key. No GitHub
 * credential is ever on the firewall: the agent reaches github.com as an anonymous reader.
 */

/** Where the agent works: an empty directory, so nothing of a repository is there to read. */
export const WORK_DIR = '/tmp/release-check'
/** The browser the agent starts: Chromium with the flags it needs behind the sandbox's firewall. */
export const BROWSER = `${WORK_DIR}/chromium`
/** Where the agent leaves the screenshots it keeps as evidence. */
export const SHOTS_DIR = `${WORK_DIR}/shots`
const PASS_MS = 45 * 60_000
const KEY_CHECK_MS = 15_000

export type StagingAccess = {
  /** The address of the staging panel, as the sandbox reaches it. */
  url: string
  /** A machine key of the staging panel (#1756). It never enters a sandbox, a prompt, an error or a log. */
  key: string
}

export type SessionDeps = {
  sandbox: IsolatedSandboxProvider
  /** The agent that uses the product. */
  harness: () => CodingHarness
  roundId: number
  passMs?: number
  fetch?: typeof fetch
}

/**
 * The headers every request to the staging panel carries: its machine key as a bearer, never a cookie or a query
 * parameter. There is no sign-in: a key that is revoked or expired answers 401 on the request itself.
 */
export function stagingHeaders(access: StagingAccess): { authorization: string } {
  return { authorization: `Bearer ${access.key}` }
}

/**
 * Writes the browser the agent starts, in the sandbox. The firewall signs the staging host by ending its TLS
 * with a certificate of its own, which Chromium meets with two refusals, both seen on a real sandbox: it asks
 * the DNS for the host's Encrypted Client Hello key, so the firewall cannot tell which host the handshake is
 * for and closes it, and it does not trust the firewall's authority. So the host is mapped to its address
 * (no DNS record is read, so no ECH), and certificate errors are ignored: the sandbox reaches only the domains
 * of its allowlist, each through that firewall, so there is nobody else to be fooled by.
 */
export async function prepareBrowser(backend: SandboxBackend, stagingUrl: string): Promise<void> {
  const host = new URL(stagingUrl).hostname
  if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error(`the staging host ${host} is not a plain name`)
  const script = [
    '#!/bin/sh',
    `ADDRESS=$(getent ahostsv4 ${host} | awk 'NR==1{print $1}')`,
    `[ -n "$ADDRESS" ] || { echo "${host} has no address in the sandbox" >&2; exit 1; }`,
    `exec chromium --no-sandbox --disable-dev-shm-usage --ignore-certificate-errors --host-resolver-rules="MAP ${host} $ADDRESS" "$@"`,
    '',
  ].join('\n')
  const encoded = Buffer.from(script).toString('base64')
  const made = await backend.execute(
    `mkdir -p ${SHOTS_DIR} && echo ${encoded} | base64 -d > ${BROWSER} && chmod +x ${BROWSER} && getent ahostsv4 ${host} > /dev/null`,
  )
  if (made.exitCode !== 0) {
    throw new Error(
      `the browser could not be prepared (exit ${made.exitCode}): ${host} may have no address in the sandbox`,
    )
  }
}

type Downloads = SandboxBackend & { downloadFile(path: string): Promise<Buffer> }

/**
 * The screenshots the agent left in `SHOTS_DIR`, read through the provider's file API. Evidence is worth
 * keeping but never worth a pass: a directory that cannot be listed or a file that cannot be read is logged and
 * left out, and the answer of the agent stands.
 */
export async function collectShots(backend: SandboxBackend): Promise<Shot[]> {
  const download = (backend as Partial<Downloads>).downloadFile
  if (typeof download !== 'function') return []
  const listed = await backend.execute(`ls -1 ${SHOTS_DIR} 2>/dev/null | head -n 100`)
  const names = (listed.stdout ?? '')
    .split('\n')
    .map((name) => name.trim())
    .filter((name) => SHOT_NAME.test(name))
    .sort()
    .slice(0, SHOTS_MAX)
  const shots: Shot[] = []
  for (const name of names) {
    try {
      shots.push({ name, png: await download.call(backend, `${SHOTS_DIR}/${name}`) })
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'release_check_shot_unread',
          name,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }
  return shots
}

/**
 * Reads the staging panel once with the key, so a pass whose key staging refuses (revoked, expired, of another
 * scope) starts no sandbox. Throws with what the panel answered, never with the key or the body of the answer.
 */
export async function stagingKeyCheck(
  access: StagingAccess,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchImpl(new URL('/api/panel/setup', access.url), {
    headers: stagingHeaders(access),
    redirect: 'error',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(KEY_CHECK_MS)])
      : AbortSignal.timeout(KEY_CHECK_MS),
  })
  await response.body?.cancel().catch(() => {})
  if (!response.ok)
    throw new Error(
      `the staging panel answered ${response.status} to FACTORY_RELEASE_CHECK_STAGING_KEY`,
    )
}

/** The only destinations a pass reaches: staging with its key, GitHub and npm unsigned, and the agent's provider. */
export function passEgress(access: StagingAccess, agent: EgressRule[]): EgressRule[] {
  return mergeEgress([
    [
      { domain: new URL(access.url).hostname, headers: stagingHeaders(access) },
      { domain: 'github.com' },
      { domain: 'registry.npmjs.org' },
    ],
    agent,
  ])
}

/** The agent of a round: every pass in a new sandbox, always stopped, with nothing kept from another pass. */
export function agentWith(deps: SessionDeps, access: StagingAccess) {
  return async (prompt: string, label: string): Promise<AgentRun> => {
    const timeoutMs = deps.passMs ?? PASS_MS
    let stop: (() => Promise<void>) | undefined
    try {
      await stagingKeyCheck(access, deps.fetch)
      const agent = deps.harness()
      const sandbox = await createIsolatedSandbox(deps.sandbox, {
        owner: { owner: 'release-check', roundId: deps.roundId, pass: label },
        timeoutMs: timeoutMs + 5 * 60_000,
        egress: passEgress(access, await agent.egress()),
        image: 'browser',
      })
      stop = () => sandbox.stop().catch(() => {})
      await prepareBrowser(sandbox.backend, access.url)
      await agent.prepare?.(sandbox.backend)
      const result = await agent.run(sandbox.backend, { cwd: WORK_DIR, timeoutMs, prompt })
      if (result.quota) {
        // A quota stop is a wait, not a result: the round reads it apart (#1558).
        const resumesAt = quotaResumesAt(result.quota.resetsAt, new Date())
        return {
          ok: false,
          reason: `the quota ran out: ${result.quota.message}`,
          quota: {
            message: result.quota.message,
            ...(resumesAt ? { resumesAt: resumesAt.toISOString() } : {}),
          },
        }
      }
      // Read before the sandbox stops: what the agent saw is evidence whether or not it ended with an answer.
      const shots = await collectShots(sandbox.backend)
      return result.ok
        ? { ok: true, answer: result.summary, shots }
        : { ok: false, reason: result.summary.slice(0, 600), shots }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    } finally {
      await stop?.()
    }
  }
}
