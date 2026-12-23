import { setTimeout as pause } from 'node:timers/promises'
import { createIsolatedSandbox } from '../factory/sandbox'
import { sandboxProviderFromEnv } from '../factory/sandbox-provider'
import type { Release } from '../self-deploy/decide'
import { gateTarget } from './deps'
import { BROWSER, prepareBrowser, stagingCookie } from './session'
import { deployStaging, gateCommand, readServed, servedReason, HEALTH_WAIT_MS } from './staging'

export const GATE_MS = 15 * 60_000
type Progress = (reason: string) => Promise<void>
export type Gate = (
  release: Release,
  progress: Progress,
) => Promise<{ ok: boolean; reason: string }>

export const GATE_JOURNEYS = [
  {
    key: 'board',
    oracle: 'the board lists a task',
    pass: (html: string) => /href="\/engineering\?task=\d+"/.test(html),
  },
  {
    key: 'queue',
    oracle: 'the queue shows its list or empty state',
    pass: (html: string) =>
      /<section aria-label="(?:To do|A fazer)"[^>]*>[\s\S]*?<\/h2>\s*<(?:ul|p)\b/.test(html),
  },
  {
    key: 'task',
    oracle: 'the task opens with its title and detail layout',
    pass: (html: string) => /<h1[^>]*>[^<]+<\/h1>/.test(html) && html.includes('data-layout='),
  },
] as const

type Checks = {
  deploy: (signal: AbortSignal) => Promise<void>
  health: (signal: AbortSignal) => Promise<void>
  login: (signal: AbortSignal) => Promise<string>
  browse: (
    cookie: string,
    signal: AbortSignal,
    check: (key: string, html: string) => Promise<void>,
  ) => Promise<void>
}

export async function runGate(deps: Checks, progress: Progress, limit = GATE_MS) {
  const controller = new AbortController()
  const { signal } = controller
  let step = 'deploy and verify migrations'
  const work = async () => {
    await deps.deploy(signal)
    signal.throwIfAborted()
    await progress('staging deployed and migrations verified')
    signal.throwIfAborted()
    step = 'health and commit'
    await deps.health(signal)
    signal.throwIfAborted()
    await progress('staging serves the gated commit')
    signal.throwIfAborted()
    step = 'owner sign-in'
    const cookie = await deps.login(signal)
    signal.throwIfAborted()
    await progress('owner signed in')
    signal.throwIfAborted()
    step = 'browser journeys'
    const passed = new Set<string>()
    await deps.browse(cookie, signal, async (key, html) => {
      signal.throwIfAborted()
      const journey = GATE_JOURNEYS.find((j) => j.key === key)
      if (!journey) throw new Error()
      step = journey.oracle
      if (!journey.pass(html)) throw new Error()
      await progress(journey.oracle)
      passed.add(key)
    })
    if (passed.size !== GATE_JOURNEYS.length) throw new Error()
    signal.throwIfAborted()
    step = 'final health and commit'
    await deps.health(signal)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error())
        }, limit)
      }),
    ])
    return { ok: true, reason: 'staging migrations, health, sign-in, board, queue and task passed' }
  } catch {
    return {
      ok: false,
      reason: `staging gate ${signal.aborted ? 'timed out' : 'failed'} at ${step}`,
    }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export function stagingGate(env: NodeJS.ProcessEnv): Gate | undefined {
  let target: ReturnType<typeof gateTarget>
  try {
    target = gateTarget(env)
  } catch {
    return undefined
  }
  return async (release, progress) => {
    const { access } = target
    return runGate(
      {
        deploy: async (signal) => {
          await deployStaging(
            release.tag,
            target.env,
            process.cwd(),
            gateCommand(signal),
            release.commit,
          )
        },
        health: async (signal) => {
          const until = Date.now() + HEALTH_WAIT_MS
          for (;;) {
            signal.throwIfAborted()
            const served = await readServed(access.url, fetch, undefined, signal)
            if (!servedReason(served, { tag: release.tag, sha: release.commit })) return
            if (Date.now() >= until) throw new Error()
            await pause(2000, undefined, { signal })
          }
        },
        login: (signal) => stagingCookie(access, fetch, signal),
        browse: async (cookie, signal, check) => {
          signal.throwIfAborted()
          const sandbox = await createIsolatedSandbox(
            sandboxProviderFromEnv(env),
            {
              image: 'browser',
              timeoutMs: GATE_MS,
              egress: [{ domain: new URL(access.url).hostname, headers: { cookie } }],
            },
            { signal },
          )
          let stopped: Promise<void> | undefined
          const stop = () => (stopped ??= sandbox.stop().catch(() => {}))
          signal.addEventListener('abort', stop, { once: true })
          try {
            signal.throwIfAborted()
            await prepareBrowser(sandbox.backend, access.url)
            const page = async (query: string) => {
              signal.throwIfAborted()
              const result = await sandbox.backend.execute(
                `${BROWSER} --headless --window-size=1600,1000 --virtual-time-budget=10000 --dump-dom '${access.url}/engineering${query}'`,
              )
              if (result.exitCode !== 0) throw new Error()
              return result.stdout ?? ''
            }
            const board = await page('')
            await check('board', board)
            await check('queue', board)
            const id = board.match(/href="\/engineering\?task=(\d+)"/)?.[1]
            if (!id) throw new Error()
            await check('task', await page(`?task=${id}&full=1`))
          } finally {
            signal.removeEventListener('abort', stop)
            await stop()
          }
        },
      },
      progress,
    )
  }
}
