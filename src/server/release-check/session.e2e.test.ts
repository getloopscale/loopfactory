import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { e2bSandboxProvider } from '../factory/e2b-sandbox'
import { createIsolatedSandbox, type IsolatedSandbox } from '../factory/sandbox'

import { stagingFromEnv } from './deps'
import { isPng } from './evidence'
import {
  BROWSER,
  SHOTS_DIR,
  WORK_DIR,
  collectShots,
  passEgress,
  prepareBrowser,
  stagingCookie,
} from './session'

// Runs a real E2B sandbox against the real staging panel: needs E2B_API_KEY, the browser template, and
// FACTORY_RELEASE_CHECK_STAGING_URL with FACTORY_RELEASE_CHECK_STAGING_TOKEN. It proves what the unit tests cannot: that
// the firewall signs the staging host, so a browser inside the sandbox is the owner without holding the cookie.
const staging = stagingFromEnv(process.env)

describe.skipIf(!staging)('a release check pass on the real staging', () => {
  let sandbox: IsolatedSandbox
  let cookie: string
  const url = (path: string) => new URL(path, staging!.url).toString()
  const sh = (command: string, timeoutMs = 90_000) =>
    sandbox.backend.execute(command, { timeoutMs })

  beforeAll(async () => {
    cookie = await stagingCookie(staging!)
    sandbox = await createIsolatedSandbox(e2bSandboxProvider(), {
      timeoutMs: 10 * 60_000,
      egress: passEgress(staging!.url, cookie, []),
      image: 'browser',
    })
    await prepareBrowser(sandbox.backend, staging!.url)
  }, 180_000)

  afterAll(async () => {
    await sandbox?.stop()
  })

  it('is the owner for a request that carries no cookie of its own', async () => {
    const me = await sh(`curl -sS ${url('/api/panel/me')}`)

    expect(me.stdout).toContain('"owner":true')
  })

  it('never has the cookie inside the sandbox', async () => {
    const value = cookie.split('=')[1]!
    const env = await sh('env; cat ~/.netrc 2>/dev/null; true')

    expect(env.stdout).not.toContain(value)
  })

  it('reads an owner-only page of the panel from a browser the agent drives', async () => {
    // What a pass does: the driver comes from the registry, the browser is the one the session prepared.
    const script = [
      "const puppeteer = require('puppeteer-core')",
      ';(async () => {',
      `  const browser = await puppeteer.launch({ executablePath: '${BROWSER}', headless: true })`,
      '  const page = await browser.newPage()',
      `  await page.goto('${url('/engineering')}', { waitUntil: 'domcontentloaded' })`,
      // The login page asks for the access token; a signed-in panel shows its menu.
      `  await page.waitForSelector('a[href="/inbox"]', { timeout: 45000 })`,
      "  console.log('signed-in')",
      '  await browser.close()',
      '})().catch((error) => { console.error(String(error)); process.exit(1) })',
    ].join('\n')
    const encoded = Buffer.from(script).toString('base64')

    const ran = await sh(
      `cd ${WORK_DIR} && npm install --no-audit --no-fund --silent puppeteer-core >/dev/null 2>&1; echo ${encoded} | base64 -d > drive.cjs && node drive.cjs 2>&1 | tail -c 600`,
      170_000,
    )

    expect(ran.stdout).toContain('signed-in')
  }, 180_000)

  it('reaches nothing it was not given', async () => {
    const out = await sh('curl -sS -m 15 -o /dev/null -w "%{http_code}" https://example.com; true')

    expect(out.stdout.trim()).not.toBe('200')
  })

  it('hands back the screenshot the browser saved of a staging page', async () => {
    const saved = await sh(
      `${BROWSER} --headless --hide-scrollbars --window-size=1280,800 --screenshot=${SHOTS_DIR}/01-work.png ${url('/engineering')}`,
      120_000,
    )
    expect(saved.exitCode).toBe(0)

    const shots = await collectShots(sandbox.backend)

    expect(shots.map((shot) => shot.name)).toEqual(['01-work.png'])
    expect(isPng(shots[0].png)).toBe(true)
  }, 180_000)
})
