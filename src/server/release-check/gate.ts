import { setTimeout as pause } from 'node:timers/promises'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { createIsolatedSandbox } from '../factory/sandbox'
import { sandboxChoice, sandboxProviderFromEnv } from '../factory/sandbox-provider'
import type { Release } from '../self-deploy/decide'
import { gateTarget } from './deps'
import { BROWSER, prepareBrowser, stagingCookie } from './session'
import {
  StagingTagError,
  deployStaging,
  gateCommand,
  readServed,
  servedReason,
  HEALTH_WAIT_MS,
} from './staging'

export const GATE_MS = 15 * 60_000
type Progress = (reason: string) => Promise<void>
export type Gate = {
  (
    release: Release,
    progress: Progress,
  ): Promise<{ ok: boolean; reason: string; blocked?: boolean }>
  browserReady?: () => Promise<boolean>
}

type Element = DefaultTreeAdapterMap['element']
type Parent = DefaultTreeAdapterMap['parentNode']
const attr = (node: Element, key: string) => node.attrs.find((a) => a.name === key)?.value
const children = (node: Parent) => node.childNodes.filter((n): n is Element => 'tagName' in n)
function find(node: Parent, match: (e: Element) => boolean): Element | undefined {
  for (const child of children(node)) {
    if (match(child)) return child
    const inner = find(child, match)
    if (inner) return inner
  }
}
function lanes(html: string) {
  const board = find(parse(html), (e) => attr(e, 'data-engineering-board') !== undefined)
  return board ? children(board).filter((e) => e.tagName === 'section') : []
}
function cardId(lane: Element) {
  const [heading, list] = children(lane)
  if (heading?.tagName !== 'h2' || list?.tagName !== 'ul') return
  for (const item of children(list)) {
    if (item.tagName !== 'li') continue
    for (const link of children(item)) {
      if (link.tagName !== 'a') continue
      const id = attr(link, 'href')?.match(/^\/engineering\?task=([1-9]\d*)$/)?.[1]
      if (id) return id
    }
  }
}
const taskOnBoard = (html: string) => lanes(html).map(cardId).find(Boolean)
const text = (e: Element) =>
  e.childNodes
    .map((n) => ('value' in n ? n.value : ''))
    .join('')
    .trim()
export const GATE_JOURNEYS = [
  {
    key: 'board',
    oracle: 'the board lists a task',
    pass: (html: string) => !!taskOnBoard(html),
  },
  {
    key: 'queue',
    oracle: 'the queue shows its list or empty state',
    pass: (html: string) =>
      lanes(html).some((lane) => {
        if (!['To do', 'A fazer'].includes(attr(lane, 'aria-label') ?? '')) return false
        const [heading, empty] = children(lane)
        return (
          !!cardId(lane) ||
          (heading?.tagName === 'h2' &&
            empty?.tagName === 'p' &&
            ['Nothing here.', 'Nada aqui.'].includes(text(empty)))
        )
      }),
  },
  {
    key: 'task',
    oracle: 'the selected task opens with its title and detail layout',
    pass: (html: string, id?: string) => {
      if (!id) return false
      const detail = find(
        parse(html),
        (e) => attr(e, 'data-task-detail') === id && !!attr(e, 'data-layout'),
      )
      return !!detail && !!find(detail, (e) => e.tagName === 'h1' && !!text(e))
    },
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
    let selected: string | undefined
    await deps.browse(cookie, signal, async (key, html) => {
      signal.throwIfAborted()
      const journey = GATE_JOURNEYS.find((j) => j.key === key)
      if (!journey) throw new Error()
      step = journey.oracle
      if (key === 'board') selected = taskOnBoard(html)
      if (!journey.pass(html, selected)) throw new Error()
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
  } catch (error) {
    if (!signal.aborted && error instanceof StagingTagError)
      return { ok: false, blocked: true, reason: error.message }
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
    const choice = sandboxChoice(env)
    if (choice === 'vercel' || (choice === 'e2b' && !env.E2B_API_KEY?.trim())) return undefined
    target = gateTarget(env)
  } catch {
    return undefined
  }
  const provider = sandboxProviderFromEnv(env)
  const gate: Gate = async (release, progress) => {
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
            env.FACTORY_RELEASE_CHECK_STAGING_DIR?.trim(),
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
            provider,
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
            const id = taskOnBoard(board)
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
  // Docker builds on demand. E2B needs a published browser template.
  if (provider.imageAvailable) gate.browserReady = () => provider.imageAvailable!('browser')
  return gate
}
